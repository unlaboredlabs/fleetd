// The starter: puts one process where a spec says, takes its rights away, and starts it. It is native because the
// steps are system calls that must happen in one process, in order, right before `execve`, and none of them can be
// made from Bun: joining and making namespaces, changing the root, Landlock, seccomp, and holding a program at its
// first instruction. It decides nothing itself: ../guest/pairs.ts writes every line it follows, and a line it can't
// follow ends it with 125 before anything runs.
//
//   starter <spec> [program argument...]
//
// The spec is its first argument: lines of tab-separated words, followed top to bottom. The environment and the
// input and outputs it was given go to the program as they are.
//   cgroup <dir>              this process joins the group (its limits hold for all it starts)
//   seccomp <file>            the system-call guard to put on before the start (read now, while the file is in sight)
//   tree <dir>                keeps a read-only copy of the mounts at dir in hand, to place after `enter`
//   enter <pid> <letters>     joins namespaces of a box's keeper: m mounts, p processes, n network, i shared memory
//   unshare <letters>         makes new ones
//   fork [pid]                goes on in a child, which is what a new or joined process namespace takes hold in; the
//                             parent passes signals on and ends as the child ends. With `pid` it prints the child's.
//   fork launch <from> <to> <gone>   the same, and the parent holds the child at its `execve`, before the program's
//                             first instruction, moves the mount at <from> to <to> and takes <gone> away. The
//                             program is named by its path below <to> and started from the same below <from>.
//   mount <source> <dir> <type> <flags> <options>   an empty word is "none"
//   root <dir>                dir becomes the root, and nothing of the old one stays in reach
//   place <n> <dir>           puts the n-th tree at dir
//   session                   a session of its own, with the terminal on its input (if it is one) as its terminal
//   user <uid> <gid>          becomes that user for good, with no group besides and no capability
//   allow <path>              Landlock: only files named so, or below a folder named so, can be started from here on
//   cwd <dir>
// Then it starts the program with what is left of its own arguments, or, with none, stays as a box's first process:
// it says `ready` and takes in the orphans of the box until it is killed.
//
// It is also the machine's own first process (`fork`, then the machine's program): the parent then takes in every
// orphan of the machine, which Bun can't, and turns the machine off when its program ends.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/reboot.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static const char *line = "";
static pid_t child;
static int trees[4], ntrees;
static int rules = -1;
static struct sock_filter filter[4096];
static struct sock_fprog guard = {0, filter};

static void fail(void) {
  dprintf(2, "starter: %s: %s\n", line, strerror(errno));
  _exit(125);
}
#define MUST(call) \
  do { \
    if ((call) < 0) fail(); \
  } while (0)

static const struct { char letter; int flag; const char *name; } spaces[] = {
  {'m', CLONE_NEWNS, "mnt"}, {'p', CLONE_NEWPID, "pid"}, {'n', CLONE_NEWNET, "net"}, {'i', CLONE_NEWIPC, "ipc"},
};

static int space(char letter) {
  for (size_t i = 0; i < sizeof spaces / sizeof *spaces; i++)
    if (spaces[i].letter == letter) return (int)i;
  errno = EINVAL;
  fail();
  return 0;
}

// Every namespace is opened before the first is joined: joining the mounts changes what /proc/<pid> names.
static void enter(const char *pid, const char *letters) {
  int fds[8], n = 0;
  char path[64];
  for (; *letters && n < 8; letters++) {
    snprintf(path, sizeof path, "/proc/%s/ns/%s", pid, spaces[space(*letters)].name);
    MUST(fds[n++] = open(path, O_RDONLY | O_CLOEXEC));
  }
  for (int i = 0; i < n; i++) {
    MUST(setns(fds[i], 0));
    close(fds[i]);
  }
}

static void pass(int sig) {
  if (child > 0) kill(child, sig);
}

// The parent's side of `fork`. A program started with `launch` comes from a folder that only exists for this one
// start: the child asked to be traced, so the kernel stops it once `execve` has loaded the program and its loader
// and before either runs. Then the folder goes, and what Landlock allowed below it can't be started a second time.
static void keep(const char *from, const char *to, const char *gone) {
  int status;
  for (int sig = SIGHUP; sig <= SIGTERM; sig++)
    if (sig == SIGHUP || sig == SIGINT || sig == SIGQUIT || sig == SIGTERM) signal(sig, pass);
  for (;;) {
    if (wait(&status) != child) continue; // a signal for the child, or an orphan the machine's first process got
    if (!WIFSTOPPED(status)) break;
    if (WSTOPSIG(status) != SIGTRAP || !from) { // a signal on its way to the child: it gets it
      ptrace(PTRACE_CONT, child, 0, WSTOPSIG(status));
      continue;
    }
    if (mount(from, to, NULL, MS_MOVE, NULL) < 0 || umount2(gone, MNT_DETACH) < 0) {
      kill(child, SIGKILL);
      fail();
    }
    MUST(ptrace(PTRACE_DETACH, child, 0, 0));
    from = NULL;
  }
  if (getpid() == 1) { // the machine's program ended: a machine without it would only hold memory
    sync();
    reboot(RB_POWER_OFF);
  }
  _exit(WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
}

static void put(const char *path, const char *text) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  if (fd < 0 || write(fd, text, strlen(text)) < 0) fail();
  close(fd);
}

// The old root is taken away under the new one, so no path and no `..` leads back to it.
static void root(const char *dir) {
  MUST(mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL));
  MUST(mount(dir, dir, NULL, MS_BIND | MS_REC, NULL));
  MUST(chdir(dir));
  MUST(syscall(SYS_pivot_root, ".", "."));
  MUST(umount2(".", MNT_DETACH));
  MUST(chdir("/"));
}

static void allow(const char *path) {
  struct landlock_ruleset_attr handled = {.handled_access_fs = LANDLOCK_ACCESS_FS_EXECUTE};
  struct landlock_path_beneath_attr rule = {.allowed_access = LANDLOCK_ACCESS_FS_EXECUTE};
  if (rules < 0) MUST(rules = (int)syscall(SYS_landlock_create_ruleset, &handled, sizeof handled, 0));
  MUST(rule.parent_fd = open(path, O_PATH | O_CLOEXEC));
  MUST(syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0));
  close(rule.parent_fd);
}

int main(int argc, char **argv) {
  char *word[6], *next, *from = NULL, *to = NULL;
  int fd;
  ssize_t length;
  if (argc < 2) return 125;
  next = argv[1];
  while (*next) {
    static char shown[256];
    char *end = strchrnul(next, '\n'), *at = next;
    next = *end ? end + 1 : end;
    *end = 0;
    memccpy(shown, at, 0, sizeof shown - 1); // what `fail` names: the words get cut apart below
    line = shown;
    for (int i = 0; i < 6; i++) {
      word[i] = at;
      at = strchrnul(at, '\t');
      if (*at) *at++ = 0;
    }
    char *verb = word[0], *a = word[1], *b = word[2], *c = word[3], *d = word[4], *e = word[5];
    if (!strcmp(verb, "cgroup")) {
      char procs[512];
      snprintf(procs, sizeof procs, "%s/cgroup.procs", a);
      put(procs, "0");
    } else if (!strcmp(verb, "seccomp")) {
      MUST(fd = open(a, O_RDONLY | O_CLOEXEC));
      length = read(fd, filter, sizeof filter);
      if (length <= 0 || length % sizeof *filter) fail();
      guard.len = (unsigned short)(length / sizeof *filter);
      close(fd);
    } else if (!strcmp(verb, "tree")) {
      struct mount_attr shut = {.attr_set = MOUNT_ATTR_RDONLY | MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV};
      MUST(fd = open_tree(AT_FDCWD, a, OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC | AT_RECURSIVE));
      MUST(mount_setattr(fd, "", AT_EMPTY_PATH | AT_RECURSIVE, &shut, sizeof shut));
      trees[ntrees++ & 3] = fd;
    } else if (!strcmp(verb, "enter")) {
      enter(a, b);
    } else if (!strcmp(verb, "unshare")) {
      int flags = 0;
      for (; *a; a++) flags |= spaces[space(*a)].flag;
      MUST(unshare(flags));
    } else if (!strcmp(verb, "fork")) {
      if (!strcmp(a, "launch")) from = b, to = c;
      MUST(child = fork());
      if (child) {
        if (!strcmp(a, "pid")) dprintf(1, "%d\n", child);
        keep(from, to, d);
      }
      if (from) MUST(ptrace(PTRACE_TRACEME, 0, 0, 0));
    } else if (!strcmp(verb, "mount")) {
      MUST(mount(*a ? a : NULL, b, *c ? c : NULL, strtoul(d, NULL, 10), *e ? e : NULL));
    } else if (!strcmp(verb, "root")) {
      root(a);
    } else if (!strcmp(verb, "place")) {
      MUST(move_mount(trees[atoi(a) & 3], "", AT_FDCWD, b, MOVE_MOUNT_F_EMPTY_PATH));
    } else if (!strcmp(verb, "session")) {
      MUST(setsid());
      if (isatty(0)) MUST(ioctl(0, TIOCSCTTY, 0));
    } else if (!strcmp(verb, "user")) {
      // From root to a plain user by all three ids: the kernel then drops every capability, and none comes back.
      MUST(setgroups(0, NULL));
      MUST(setresgid(atoi(b), atoi(b), atoi(b)));
      MUST(setresuid(atoi(a), atoi(a), atoi(a)));
    } else if (!strcmp(verb, "allow")) {
      allow(a);
    } else if (!strcmp(verb, "cwd")) {
      MUST(chdir(a));
    } else if (*verb) {
      errno = EINVAL;
      fail();
    }
  }
  line = "the guards";
  // No program started from here gains a right by being started (a set-user-id file, a file capability): the guards
  // below need that promise, and so does everything the walls assume.
  MUST(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
  if (rules >= 0) MUST(syscall(SYS_landlock_restrict_self, rules, 0));
  if (guard.len) MUST(syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &guard));
  if (argc < 3) {
    // Told that its children's ends don't interest it, the kernel takes each in at once, also one that became this
    // process's only later: a background job that has ended never counts against the box's processes.
    signal(SIGCHLD, SIG_IGN);
    dprintf(1, "ready\n");
    for (;;) pause();
  }
  if (from && !strncmp(argv[2], to, strlen(to))) {
    // The program keeps the name it will have (below <to>) while it is started from where it lies now.
    static char path[4096];
    snprintf(path, sizeof path, "%s%s", from, argv[2] + strlen(to));
    execv(path, argv + 2);
  } else {
    execvp(argv[2], argv + 2);
  }
  dprintf(2, "%s: %s\n", argv[2], strerror(errno));
  return errno == ENOENT ? 127 : 126;
}
