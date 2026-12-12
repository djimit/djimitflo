/*
 * run-as-maker — MAKER_UID_SEPARATION follow-up step 1 (docs/design/maker-uid-separation.md).
 *
 * Usage: run-as-maker <command> [args...]
 * Installed root:djimitflo 4750 (setuid root, executable by the server's group only). Runs <command> as the maker
 * uid/gid, which is FIXED below and never taken from argv or the environment.
 *
 *   child : no supplementary groups, gid/uid = maker (verified), umask 007, own session, dies with the parent,
 *           every fd above stderr closed, then execvp.
 *   parent: drops to the caller's real uid/gid keeping only CAP_KILL, relays TERM/INT/HUP to the child's process group,
 *           SIGKILLs that group when the child exits, exits with the child's status (128+signal when signalled).
 *
 * Exit 125: the helper itself failed (nothing ran as the maker). 126/127: exec failed, as a shell reports it.
 * Needs NoNewPrivs 0 on the container (a no-new-privileges container ignores the setuid bit: the helper then exits 125).
 *
 * ponytail: a SIGKILL of this parent kills the direct child only (PDEATHSIG); the child's own descendants survive it.
 * Send TERM first (the server's cancel path does); add a cgroup kill if orphaned maker processes show up.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <grp.h>
#include <linux/capability.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#define MAKER_UID 1002
#define MAKER_GID 1002

static pid_t child = -1;

static void die(const char *what) {
  fprintf(stderr, "run-as-maker: %s: %s\n", what, strerror(errno));
  _exit(125);
}

static void relay(int sig) {
  int saved = errno;
  if (child > 0 && kill(-child, sig) != 0) kill(child, sig); /* before the child's setsid its group is still ours */
  errno = saved;
}

static void become_maker(pid_t parent, char **argv) {
  uid_t r, e, s;
  gid_t rg, eg, sg;
  if (setgroups(0, NULL) != 0) die("setgroups");
  if (setresgid(MAKER_GID, MAKER_GID, MAKER_GID) != 0) die("setresgid");
  if (setresuid(MAKER_UID, MAKER_UID, MAKER_UID) != 0) die("setresuid");
  if (getresuid(&r, &e, &s) != 0 || r != MAKER_UID || e != MAKER_UID || s != MAKER_UID) { errno = EPERM; die("uid did not stick"); }
  if (getresgid(&rg, &eg, &sg) != 0 || rg != MAKER_GID || eg != MAKER_GID || sg != MAKER_GID) { errno = EPERM; die("gid did not stick"); }
  if (getgroups(0, NULL) != 0) { errno = EPERM; die("supplementary groups left"); }
  if (setuid(0) == 0) { errno = EPERM; die("root is still reachable"); }
  umask(007);
  if (setsid() < 0) die("setsid");
  /* after the uid change: a credential change clears the parent-death signal */
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) die("prctl(PDEATHSIG)");
  if (getppid() != parent) _exit(125); /* the parent died before the line above */
  if (syscall(SYS_close_range, 3U, ~0U, 0U) != 0) die("close_range");
  execvp(argv[0], argv);
  fprintf(stderr, "run-as-maker: exec %s: %s\n", argv[0], strerror(errno));
  _exit(errno == ENOENT ? 127 : 126);
}

static void drop_parent(void) {
  struct __user_cap_header_struct hdr = { _LINUX_CAPABILITY_VERSION_3, 0 };
  struct __user_cap_data_struct data[2];
  uid_t uid = getuid();
  gid_t gid = getgid();
  if (prctl(PR_SET_KEEPCAPS, 1L) != 0) die("prctl(KEEPCAPS)");
  if (setgroups(1, &gid) != 0) die("setgroups(parent)");
  if (setresgid(gid, gid, gid) != 0) die("setresgid(parent)");
  if (setresuid(uid, uid, uid) != 0) die("setresuid(parent)");
  memset(data, 0, sizeof data);
  data[0].permitted = data[0].effective = 1U << CAP_KILL;
  if (syscall(SYS_capset, &hdr, data) != 0) die("capset");
}

int main(int argc, char **argv) {
  struct sigaction sa;
  pid_t self = getpid();
  int status;

  if (argc < 2) { fprintf(stderr, "usage: run-as-maker <command> [args...]\n"); return 125; }
  if (geteuid() != 0) { fprintf(stderr, "run-as-maker: not setuid root (or no-new-privileges is set): refusing to run the command unseparated\n"); return 125; }
  if (getuid() == MAKER_UID) { fprintf(stderr, "run-as-maker: already the maker uid\n"); return 125; }

  child = fork();
  if (child < 0) die("fork");
  if (child == 0) become_maker(self, argv + 1);

  memset(&sa, 0, sizeof sa);
  sa.sa_handler = relay;
  sa.sa_flags = SA_RESTART;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);
  drop_parent();

  while (waitpid(child, &status, 0) < 0)
    if (errno != EINTR) die("waitpid");
  kill(-child, SIGKILL); /* whatever the command left behind in its group */
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
