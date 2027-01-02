/*
 * RT10, BR1: starts the agent and the workspace's commands as two users that cannot become root or each other. The agent's
 * user runs the agent; the build user owns the copied repositories and nothing else. The build user cannot read the
 * agent's processes, its notebook or its run token, and cannot signal the agent. No file here has a set-user-id bit, and
 * all of it runs with no_new_privs, so it works where a platform lets no program change its user.
 *
 *   as-builder --launch <program> [arguments]
 *                                      the container's first program, and the only one that is root. It keeps the right to
 *                                      change user and no other, starts the program as the agent's user, and answers the
 *                                      agent's user on a socket. It reads nothing that arrives there: for each request it
 *                                      starts a process that first becomes the build user for good, and that one reads it.
 *                                      Started as another user than root it only runs the program: there is no workspace.
 *   as-builder <program> [arguments]   asks for one program to be run as the build user, with this one's input, output and
 *                                      environment, and ends with its exit code; with 126 where nothing answers
 *   as-builder --own-network <port> <socket> <program> [arguments]
 *                                      the same on a network of its own, which holds nothing but itself. There, the port on
 *                                      127.0.0.1 leads to the socket, and nothing else leaves. Ends with 125 where the
 *                                      platform does not allow such a network; the program is then not run.
 *   as-builder --stop                  end every process of the build user. The launcher answers this itself, on a socket of its
 *                                      own, from a process those cannot signal, so none of them can outlive it or hold it up
 *   as-builder --step                  the process that reads a request; it has left root behind before this program starts
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/capability.h>
#include <net/if.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef SELF
#define SELF "/opt/factory/workspace/as-builder"
#endif
#define AGENT 1000
#define BUILDER 2000
#define STOPPER 2001 /* no program ever runs as this one */
#define MOST_AT_ONCE 32
#define MOST_TEXT (2 * 1024 * 1024)
#define REQUEST 3 /* where the step finds its request */

extern char **environ;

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
  /* A process may not write its own map while it is marked as holding something private. */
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

/* The socket has no file: its name lives in the container's network, where commands on a network of their own have no part. */
static socklen_t meeting_place(struct sockaddr_un *at, int stop) {
  const char *name = stop ? "factory-as-builder-stop" : "factory-as-builder";
  memset(at, 0, sizeof *at);
  at->sun_family = AF_UNIX;
  memcpy(at->sun_path + 1, name, strlen(name));
  return offsetof(struct sockaddr_un, sun_path) + 1 + strlen(name);
}

static int limit_to(unsigned int rights) {
  struct __user_cap_header_struct cap = {_LINUX_CAPABILITY_VERSION_3, 0};
  struct __user_cap_data_struct held[2];
  memset(held, 0, sizeof held);
  held[0].permitted = held[0].effective = rights;
  return syscall(SYS_capset, &cap, held);
}

/* For good: no group, no right left, and no way to gain one. `real` differs for the stopper only: it may signal the build
 * user as that user, and may not be signalled by it. */
static int become(uid_t real, uid_t id) {
  if (setgroups(0, NULL) || setresgid(id, id, id) || setresuid(real, id, real) || limit_to(0)) return -1;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) return -1;
  return getuid() == real && geteuid() == id && setuid(0) != 0 ? 0 : -1;
}

static int send_all(int fd, const char *from, size_t n) {
  ssize_t w;
  for (; n > 0; from += w, n -= w)
    if ((w = send(fd, from, n, MSG_NOSIGNAL)) <= 0) return -1;
  return 0;
}

static int nobody_there(void) {
  fprintf(stderr, "as-builder: not installed for a separate build user\n");
  return 126;
}

/* Asks the launcher for one program. A request is the three open files, the number of arguments, then every text with its end. */
static int ask(int argc, char **argv) {
  struct sockaddr_un at;
  int stop = strcmp(argv[1], "--stop") == 0;
  socklen_t size = meeting_place(&at, stop);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0), files[3] = {0, 1, 2}, count = argc - 1, code, i;
  char room[CMSG_SPACE(sizeof files)];
  struct iovec first = {&count, sizeof count};
  struct msghdr m = {.msg_iov = &first, .msg_iovlen = 1, .msg_control = room, .msg_controllen = sizeof room};
  struct cmsghdr *c = CMSG_FIRSTHDR(&m);
  if (fd < 0 || connect(fd, (struct sockaddr *)&at, size)) return nobody_there();
  if (stop) return recv(fd, &code, sizeof code, MSG_WAITALL) == sizeof code ? code : nobody_there();
  c->cmsg_level = SOL_SOCKET;
  c->cmsg_type = SCM_RIGHTS;
  c->cmsg_len = CMSG_LEN(sizeof files);
  memcpy(CMSG_DATA(c), files, sizeof files);
  if (sendmsg(fd, &m, MSG_NOSIGNAL) != sizeof count) return nobody_there();
  for (i = 1; i < argc; i++) if (send_all(fd, argv[i], strlen(argv[i]) + 1)) return nobody_there();
  for (i = 0; environ[i]; i++) if (send_all(fd, environ[i], strlen(environ[i]) + 1)) return nobody_there();
  shutdown(fd, SHUT_WR);
  /* The program has its own copies. These would keep the pipes open after it has closed them. */
  for (i = 0; i < 2; i++) close(i);
  if (recv(fd, &code, sizeof code, MSG_WAITALL) != sizeof code) return nobody_there();
  return code;
}

/* Reads the request and becomes the program. It is the build user already, so whatever it is sent can do no more than a command. */
static int step(void) {
  static char *words[65536];
  int files[3], count, argc = 0, all = 0, i;
  char room[CMSG_SPACE(sizeof files)], **argv = words, *text, *p;
  size_t got = 0;
  ssize_t n;
  struct iovec first = {&count, sizeof count};
  struct msghdr m = {.msg_iov = &first, .msg_iovlen = 1, .msg_control = room, .msg_controllen = sizeof room};
  struct cmsghdr *c;
  if (getuid() == 0 || getuid() == AGENT) return 126;
  if (recvmsg(REQUEST, &m, MSG_WAITALL | MSG_CMSG_CLOEXEC) != sizeof count) return 126;
  c = CMSG_FIRSTHDR(&m);
  if (!c || c->cmsg_type != SCM_RIGHTS || c->cmsg_len != CMSG_LEN(sizeof files)) return 126;
  memcpy(files, CMSG_DATA(c), sizeof files);
  if (!(text = malloc(MOST_TEXT + 1))) return 126;
  while (got < MOST_TEXT && (n = read(REQUEST, text + got, MOST_TEXT - got)) > 0) got += n;
  if (got == MOST_TEXT || got == 0 || text[got - 1] != 0) return 126;
  close(REQUEST);
  for (i = 0; i < 3; i++) if (dup2(files[i], i) != i) return 126;
  for (i = 0; i < 3; i++) if (files[i] > 2) close(files[i]);
  for (p = text; p < text + got; p += strlen(p) + 1) {
    if (all >= 65534) return 126;
    words[all++] = p;
    /* The arguments end with an empty place, and what follows is the environment. */
    if (++argc == count) words[all++] = NULL;
  }
  if (count < 1 || argc < count) return 126;
  environ = words + count + 1;
  if (strcmp(argv[0], "--own-network") == 0) {
    if (count < 4) return 64;
    if (own_network(argv[1], argv[2])) {
      perror("as-builder: no network of its own");
      return 125;
    }
    argv += 3;
  }
  execvp(argv[0], argv);
  perror("as-builder");
  return 127;
}

/* A connection of the agent's user, or -1. */
static int answer(int door) {
  struct ucred who;
  socklen_t len = sizeof who;
  int fd = accept4(door, NULL, NULL, SOCK_CLOEXEC);
  if (fd < 0) return -1;
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &who, &len) == 0 && who.uid == AGENT) return fd;
  close(fd);
  return -1;
}

static int open_door(int stop) {
  struct sockaddr_un at;
  socklen_t size = meeting_place(&at, stop);
  int door = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  return door < 0 || bind(door, (struct sockaddr *)&at, size) || listen(door, 64) ? -1 : door;
}

static int launch(char **program) {
  static struct { pid_t pid; int fd; } asked[MOST_AT_ONCE];
  struct signalfd_siginfo note;
  char *step_argv[] = {SELF, "--step", NULL}, *nothing[] = {NULL};
  sigset_t ours, before;
  pid_t agent, pid;
  int door, stop_door, notes, fd, status, code, i;

  if (getuid() != 0) {
    execvp(program[0], program);
    perror("as-builder");
    return 127;
  }
  /* What it may still give away goes first, then every right but the two that change the user. */
  for (i = 0; i < 64; i++) prctl(PR_CAPBSET_DROP, i, 0, 0, 0);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_DUMPABLE, 0) || limit_to(1u << CAP_SETUID | 1u << CAP_SETGID)) goto refused;
  sigemptyset(&ours);
  sigaddset(&ours, SIGCHLD);
  sigaddset(&ours, SIGTERM);
  sigaddset(&ours, SIGINT);
  sigaddset(&ours, SIGHUP);
  sigprocmask(SIG_BLOCK, &ours, &before);
  if ((notes = signalfd(-1, &ours, SFD_CLOEXEC | SFD_NONBLOCK)) < 0) goto refused;
  if ((door = open_door(0)) < 0 || (stop_door = open_door(1)) < 0) goto refused;

  if ((agent = fork()) < 0) goto refused;
  if (agent == 0) {
    sigprocmask(SIG_SETMASK, &before, NULL);
    if (become(AGENT, AGENT) || setenv("HOME", "/home/node", 1)) _exit(nobody_there());
    execvp(program[0], program);
    perror("as-builder");
    _exit(127);
  }

  for (;;) {
    struct pollfd wait_for[3] = {{door, POLLIN, 0}, {notes, POLLIN, 0}, {stop_door, POLLIN, 0}};
    if (poll(wait_for, 3, -1) < 0 && errno != EINTR) return 126;
    while (read(notes, &note, sizeof note) == sizeof note) {
      if (note.ssi_signo == SIGCHLD) continue;
      /* It has no right to signal another user, so a process that becomes the agent's user passes the signal on. */
      if (fork() == 0) _exit(become(AGENT, AGENT) ? 1 : kill(agent, note.ssi_signo) != 0);
    }
    while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
      code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
      if (pid == agent) return code;
      for (i = 0; i < MOST_AT_ONCE; i++)
        if (asked[i].pid == pid) {
          send(asked[i].fd, &code, sizeof code, MSG_NOSIGNAL | MSG_DONTWAIT);
          close(asked[i].fd);
          asked[i].pid = 0;
        }
    }
    /* One stop at a time, and nothing else meanwhile: it takes a moment, and nobody can hold it up. */
    if ((fd = answer(stop_door)) >= 0) {
      code = 126;
      if ((pid = fork()) == 0) _exit(become(STOPPER, BUILDER) ? 126 : kill(-1, SIGKILL) && errno != ESRCH);
      if (pid > 0 && waitpid(pid, &status, 0) == pid && WIFEXITED(status)) code = WEXITSTATUS(status);
      send(fd, &code, sizeof code, MSG_NOSIGNAL | MSG_DONTWAIT);
      close(fd);
    }
    if ((fd = answer(door)) < 0) continue;
    for (i = 0; i < MOST_AT_ONCE && asked[i].pid; i++) {}
    if (i == MOST_AT_ONCE || (pid = fork()) < 0) {
      close(fd);
      continue;
    }
    if (pid == 0) {
      sigprocmask(SIG_SETMASK, &before, NULL);
      if (become(BUILDER, BUILDER) || dup2(fd, REQUEST) != REQUEST || fcntl(REQUEST, F_SETFD, 0)) _exit(126);
      /* The container's own input and output stay behind: another process of the build user could take them from this one. */
      if ((fd = open("/dev/null", O_RDWR | O_CLOEXEC)) < 0) _exit(126);
      for (i = 0; i < 3; i++) if (dup2(fd, i) != i) _exit(126);
      /* A new program with an empty environment: nothing of this one's memory goes with it. */
      execve(SELF, step_argv, nothing);
      _exit(126);
    }
    asked[i].pid = pid;
    asked[i].fd = fd;
  }

refused:
  perror("as-builder: the container does not let it start the agent as another user");
  return 126;
}

int main(int argc, char **argv) {
  if (argc < 2) return 64;
  if (strcmp(argv[1], "--launch") == 0) return argc < 3 ? 64 : launch(argv + 2);
  if (strcmp(argv[1], "--step") == 0) return step();
  return ask(argc, argv);
}
