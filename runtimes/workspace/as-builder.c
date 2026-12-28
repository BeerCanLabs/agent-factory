/*
 * RT10: runs one program as the build user, who owns the copied repositories and nothing else. The file belongs to that
 * user and carries its set-user-id bit, so this needs no privilege and gains none: it can only step down from the agent's
 * user. The build user cannot read the agent's processes, its notebook or its run token, and cannot signal the agent.
 *
 *   as-builder <program> [arguments]   run it
 *   as-builder --own-network <port> <socket> <program> [arguments]
 *                                      run it on a network of its own, which holds nothing but itself. There, the port on
 *                                      127.0.0.1 leads to the socket, and nothing else leaves. Ends with 125 where the
 *                                      platform does not allow such a network; the program is then not run.
 *   as-builder --stop                  end every process of the build user
 *   as-builder --hold                  stay open until the input closes. A program that is running cannot be rewritten, so
 *                                      this file stays as shipped where the image's file system is writable.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/capability.h>
#include <net/if.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static int put(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  ssize_t n = fd < 0 ? -1 : write(fd, text, strlen(text));
  if (fd >= 0) close(fd);
  return n == (ssize_t)strlen(text) ? 0 : -1;
}

/* Copies one direction until it ends, then says so to the other side. */
static void copy(int from, int to) {
  char buf[65536];
  ssize_t n, sent, w;
  while ((n = read(from, buf, sizeof buf)) > 0)
    for (sent = 0; sent < n; sent += w)
      if ((w = write(to, buf + sent, n - sent)) <= 0) goto end;
end:
  shutdown(to, SHUT_WR);
  shutdown(from, SHUT_RD);
}

/* Passes each connection on to the socket. Ends with every other process of the build user. */
static void relay(int door, const struct sockaddr_un *way_out) {
  int fd, client, up;
  for (fd = 0; fd < 3; fd++) close(fd);
  open("/dev/null", O_RDWR);
  signal(SIGCHLD, SIG_IGN);
  signal(SIGPIPE, SIG_IGN);
  for (;;) {
    if ((client = accept4(door, NULL, NULL, SOCK_CLOEXEC)) < 0) continue;
    if (fork() == 0) {
      close(door);
      up = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
      if (up < 0 || connect(up, (const struct sockaddr *)way_out, sizeof *way_out)) _exit(1);
      if (fork() == 0) copy(client, up);
      else copy(up, client);
      _exit(0);
    }
    close(client);
  }
}

/* Leaves the container's network for an empty one, and opens the one way out of it. */
static int own_network(const char *port, const char *socket_path) {
  struct __user_cap_header_struct cap = {_LINUX_CAPABILITY_VERSION_3, 0};
  struct __user_cap_data_struct none[2];
  struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons((unsigned short)atoi(port))};
  struct sockaddr_un way_out = {.sun_family = AF_UNIX};
  struct ifreq lo;
  char map[64];
  int ctl, door, on = 1;
  pid_t child;
  uid_t uid = getuid();
  gid_t gid = getgid();
  if (strlen(socket_path) >= sizeof way_out.sun_path) return -1;
  strcpy(way_out.sun_path, socket_path);
  if (unshare(CLONE_NEWUSER | CLONE_NEWNET)) return -1;
  /* A program started through a set-user-id file may not write its own map until it says it holds nothing private. */
  if (prctl(PR_SET_DUMPABLE, 1) || put("/proc/self/setgroups", "deny")) return -1;
  snprintf(map, sizeof map, "%u %u 1", uid, uid);
  if (put("/proc/self/uid_map", map)) return -1;
  snprintf(map, sizeof map, "%u %u 1", gid, gid);
  if (put("/proc/self/gid_map", map)) return -1;
  memset(&lo, 0, sizeof lo);
  strcpy(lo.ifr_name, "lo");
  if ((ctl = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0)) < 0 || ioctl(ctl, SIOCGIFFLAGS, &lo)) return -1;
  lo.ifr_flags |= IFF_UP;
  if (ioctl(ctl, SIOCSIFFLAGS, &lo)) return -1;
  close(ctl);
  at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if ((door = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)) < 0 || setsockopt(door, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on) ||
      bind(door, (struct sockaddr *)&at, sizeof at) || listen(door, 128)) return -1;
  memset(none, 0, sizeof none);
  if (syscall(SYS_capset, &cap, none)) return -1;
  /* Started twice removed, so the program does not find a child it did not start. */
  if ((child = fork()) < 0) return -1;
  if (child == 0) {
    if (fork() == 0) relay(door, &way_out);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  close(door);
  return 0;
}

int main(int argc, char **argv) {
  uid_t agent = getuid(), build = geteuid();
  gid_t agent_group = getgid(), build_group = getegid();
  char c;
  if (argc < 2) return 64;
  if (build == 0 || build == agent || build_group == agent_group) {
    fprintf(stderr, "as-builder: not installed for a separate build user\n");
    return 126;
  }
  if (strcmp(argv[1], "--hold") == 0) {
    if (setresgid(agent_group, agent_group, agent_group) || setresuid(agent, agent, agent)) return 126;
    if (write(1, "held\n", 5) != 5) return 126;
    while (read(0, &c, 1) > 0) {}
    return 0;
  }
  if (setresgid(build_group, build_group, build_group) || setresuid(build, build, build)) return 126;
  if (getuid() != build || geteuid() != build || setuid(agent) == 0) return 126;
  if (strcmp(argv[1], "--stop") == 0) {
    kill(-1, SIGKILL);
    return 0;
  }
  if (strcmp(argv[1], "--own-network") == 0) {
    if (argc < 5) return 64;
    if (own_network(argv[2], argv[3])) {
      perror("as-builder: no network of its own");
      return 125;
    }
    argv += 3;
  }
  execvp(argv[1], argv + 1);
  perror("as-builder");
  return 127;
}
