/*
 * RT10: runs one program as the build user, who owns the copied repositories and nothing else. The file belongs to that
 * user and carries its set-user-id bit, so this needs no privilege and gains none: it can only step down from the agent's
 * user. The build user cannot read the agent's processes, its notebook or its run token, and cannot signal the agent.
 *
 *   as-builder <program> [arguments]   run it
 *   as-builder --stop                  end every process of the build user
 *   as-builder --hold                  stay open until the input closes. A program that is running cannot be rewritten, so
 *                                      this file stays as shipped where the image's file system is writable.
 */
#define _GNU_SOURCE
#include <grp.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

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
  execvp(argv[1], argv + 1);
  perror("as-builder");
  return 127;
}
