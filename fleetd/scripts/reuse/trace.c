// Runs a command and writes down what it and every program it starts look at below one folder (trace.ts reads that).
//
//   trace [-u <user>] <folder> <mark> <out> <command>...
//
// strace shows the same, but stops a program twice for each call and writes it down wherever its path leads: a test that
// starts git a thousand times took two to three times as long. This is asked once (seccomp's user notification), before a
// call that takes a path, and writes only what lies in <folder>. Whether a file is there doesn't matter: a path looked at
// is an input either way.
//
// Each record is a letter, the path below <folder>, and a zero byte:
//   r  looked at      c  opened to be made      l  its names listed      e  listed by the command itself before <mark>, or after f
//   k  the command looked at <mark>             f  at <mark>-search: what it lists now is e again
//   g  something of .git opened
//   n  an address connected to outside this computer                     s  sudo started
//   u  something this can't place               x  the command ended by itself
//
// Exits as the command did, 128 more for a signal; what the command left running ends with this. As root with -u the command
// runs as <user>, and what it starts may still become root (sudo), which nothing under an ordinary user's can.
// There is no io_uring under this: calls made through a ring would never be seen here.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/openat2.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <pthread.h>
#include <pwd.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define ARCH AUDIT_ARCH_AARCH64
#endif

/** Paths as they are built and compared; one that doesn't fit is said to be unknown. */
#define LONG (2 * PATH_MAX)

enum kind { PATH0, AT, OPEN0, OPENAT, OPENAT2, CREAT, EXEC, EXECAT, LIST, WATCH, CONNECT, MOVES, NAMES, NAMESAT };
static const struct { int nr; enum kind kind; } calls[] = {
#ifdef SYS_open
  {SYS_open, OPEN0}, {SYS_creat, CREAT}, {SYS_stat, PATH0}, {SYS_lstat, PATH0}, {SYS_access, PATH0}, {SYS_readlink, PATH0}, {SYS_getdents, LIST},
  {SYS_link, NAMES}, {SYS_rename, NAMES},
#endif
  {SYS_openat, OPENAT}, {SYS_openat2, OPENAT2}, {SYS_statx, AT}, {SYS_newfstatat, AT}, {SYS_faccessat, AT}, {SYS_faccessat2, AT}, {SYS_readlinkat, AT},
  {SYS_execve, EXEC}, {SYS_execveat, EXECAT}, {SYS_getdents64, LIST}, {SYS_inotify_add_watch, WATCH}, {SYS_connect, CONNECT},
  // A file under another name is read there with nothing here to show for it.
  {SYS_linkat, NAMESAT}, {SYS_renameat, NAMESAT}, {SYS_renameat2, NAMESAT},
  // What changes where a path leads.
  {SYS_chdir, MOVES}, {SYS_fchdir, MOVES}, {SYS_chroot, MOVES}, {SYS_pivot_root, MOVES}, {SYS_unshare, MOVES}, {SYS_setns, MOVES},
  {SYS_mount, MOVES}, {SYS_umount2, MOVES}, {SYS_move_mount, MOVES},
};
#define CALLS (sizeof calls / sizeof *calls)

static const char *folder, *mark;
static FILE *out;
static pid_t command;
static int marked;

static void die(const char *what) {
  perror(what);
  exit(125);
}

static void put(char letter, const char *text) {
  fputc(letter, out);
  fputs(text, out);
  fputc(0, out);
}

/** `path` below `dir`: what follows it, "" for `dir` itself; NULL when it lies elsewhere. */
static const char *below(const char *path, const char *dir) {
  size_t n = strlen(dir);
  if (n == 1) return path[1] ? path + 1 : path + strlen(path);
  if (strncmp(path, dir, n) != 0 || (path[n] != '/' && path[n] != 0)) return NULL;
  return path[n] ? path + n + 1 : path + n;
}

/** Joins `dir` and `name` (a whole path stands for itself) without `.`, `..` and double slashes. 0 when it doesn't fit. */
static int join(char *to, const char *dir, const char *name) {
  size_t n = 0;
  to[0] = 0;
  for (int part = name[0] == '/'; part < 2; part++) {
    for (const char *at = part ? name : dir; *at;) {
      while (*at == '/') at++;
      size_t len = strcspn(at, "/");
      if (len == 2 && at[0] == '.' && at[1] == '.') {
        while (n > 0 && to[--n] != '/') {}
        to[n] = 0;
      } else if (len > 0 && !(len == 1 && at[0] == '.')) {
        if (n + len + 2 > LONG) return 0;
        to[n++] = '/';
        memcpy(to + n, at, len);
        to[n += len] = 0;
      }
      at += len;
    }
  }
  if (n == 0) strcpy(to, "/");
  return 1;
}

/** Where a link of /proc leads; 0 when it can't be read. */
static int leads(char *to, pid_t tid, const char *what) {
  char link[64];
  snprintf(link, sizeof link, "/proc/%d/%s", tid, what);
  ssize_t n = readlink(link, to, LONG - 1);
  if (n < 0) return 0;
  to[n] = 0;
  return 1;
}

/** A mount as /proc/<pid>/mountinfo shows it: `dev`'s folder `root` is at `at`. */
struct mount { char *dev, *root, *at; int over; };
struct mounts { struct mount *all; size_t n; };

static void unescape(char *text) {
  char *to = text;
  for (; *text; text++) {
    if (text[0] == '\\' && text[1] && text[2] && text[3]) {
      *to++ = (char)((text[1] - '0') * 64 + (text[2] - '0') * 8 + (text[3] - '0'));
      text += 3;
    } else *to++ = *text;
  }
  *to = 0;
}

static struct mounts mounts_of(const char *pid) {
  struct mounts list = {0};
  char name[64], *line = NULL;
  size_t size = 0;
  snprintf(name, sizeof name, "/proc/%s/mountinfo", pid);
  FILE *file = fopen(name, "re");
  if (!file) return list;
  while (getline(&line, &size, file) > 0) {
    char *dev, *root, *at, *rest = strstr(line, " - ");
    if (!rest || sscanf(line, "%*d %*d %ms %ms %ms", &dev, &root, &at) != 3) continue;
    unescape(root);
    unescape(at);
    list.all = realloc(list.all, (list.n + 1) * sizeof *list.all);
    if (!list.all) die("realloc");
    list.all[list.n++] = (struct mount){dev, root, at, strncmp(rest, " - overlay ", 11) == 0 && strstr(rest, folder) != NULL};
  }
  free(line);
  fclose(file);
  return list;
}

static void forget(struct mounts *list) {
  for (size_t i = 0; i < list->n; i++) free(list->all[i].dev), free(list->all[i].root), free(list->all[i].at);
  free(list->all);
  *list = (struct mounts){0};
}

/** The mount `path` is on: the last of those with the longest way to it. */
static const struct mount *mount_at(const struct mounts *list, const char *path) {
  const struct mount *best = NULL;
  for (size_t i = 0; i < list->n; i++)
    if (below(path, list->all[i].at) && (!best || strlen(list->all[i].at) >= strlen(best->at))) best = &list->all[i];
  return best;
}

static const struct mount *home; // The mount <folder> is on, here.
static ino_t here;               // This program's own set of mounts.

/** What is known of a thread: where it is, and which files its paths mean. Good until anything moves (`now`). */
struct thread {
  pid_t tid;
  unsigned long at;
  int moving;
  int elsewhere;        // Its mounts aren't ours: a sandbox.
  char *cwd, *root;     // As /proc shows them.
  struct mounts mounts; // Of one that is elsewhere.
  struct thread *next;
};
static struct thread *threads[4096];
static unsigned long now = 1, known;

/** Forgets every thread. Nobody says when one ends, and its number is given again some day: long after so many new ones. */
static void forget_threads(void) {
  for (size_t i = 0; i < 4096; i++)
    for (struct thread *t; (t = threads[i]);) {
      threads[i] = t->next;
      forget(&t->mounts);
      free(t->cwd), free(t->root), free(t);
    }
  known = 0;
}

static struct thread *thread_of(pid_t tid) {
  struct thread **at = &threads[tid % 4096];
  for (struct thread *t = *at; t; t = t->next)
    if (t->tid == tid) return t;
  struct thread *t = calloc(1, sizeof *t);
  if (!t) die("calloc");
  known++;
  t->tid = tid;
  t->next = *at;
  return *at = t;
}

/** Looks up where `t` is, unless nothing moved since. 0 when it has gone, or /proc doesn't say. */
static int place(struct thread *t) {
  if (t->at == now) return 1;
  char cwd[LONG], root[LONG], name[64];
  struct stat set;
  snprintf(name, sizeof name, "/proc/%d/ns/mnt", t->tid);
  if (!leads(cwd, t->tid, "cwd") || !leads(root, t->tid, "root") || stat(name, &set) != 0) {
    if (errno != ENOENT && errno != ESRCH) put('u', "a program whose folder /proc doesn't show");
    return 0;
  }
  free(t->cwd), free(t->root);
  t->cwd = strdup(cwd), t->root = strdup(root);
  forget(&t->mounts);
  t->elsewhere = set.st_ino != here;
  if (t->elsewhere) {
    snprintf(name, sizeof name, "%d", t->tid);
    t->mounts = mounts_of(name);
    if (t->mounts.n == 0) put('u', "a sandbox whose mounts /proc doesn't show");
  }
  t->at = now;
  return 1;
}

/** `path`, as /proc shows it for `t`, as it is named here: 0 when it isn't on <folder>'s mount. */
static int named_here(char *to, struct thread *t, const char *path) {
  if (!t->elsewhere) return snprintf(to, LONG, "%s", path) < LONG;
  const char *in = below(path, t->root);
  char own[LONG], on[LONG];
  if (snprintf(own, sizeof own, "/%s", in ? in : path + 1) >= (int)sizeof own) return 0;
  const struct mount *m = mount_at(&t->mounts, own);
  if (!m) return 0;
  if (m->over) put('u', "a sandbox laid over the repository");
  if (strcmp(m->dev, home->dev) != 0 || !join(on, m->root, "")) return 0;
  const char *rest = below(own, m->at);
  if (*rest && (strlen(on) + strlen(rest) + 2 > LONG)) return 0;
  if (*rest) {
    if (on[1]) strcat(on, "/");
    strcat(on, rest);
  }
  rest = below(on, home->root);
  return rest && snprintf(to, LONG, "%s/%s", home->at[1] ? home->at : "", rest) < LONG;
}

enum look { LOOK, OPENS, MAKES, LISTS };

/** Puts down `path` if it is in <folder>: 1 then. `there`: it exists. */
static int see(const char *path, enum look look, int there) {
  const char *in = below(path, folder);
  if (!in) return 0;
  const char *git = strstr(in, ".git");
  while (git && !((git == in || git[-1] == '/') && (git[4] == '/' || git[4] == 0))) git = strstr(git + 1, ".git");
  // Whether there is a .git never changes; what is in it does with any commit.
  if (git) {
    if (look != LOOK && look != LISTS && there) put('g', "");
  } else put(look == MAKES ? 'c' : 'r', in);
  return 1;
}

/** The command's own process has this thread. */
static int commands_own(pid_t tid) {
  char name[64], line[256];
  int group = 0;
  if (tid == command) return 1;
  snprintf(name, sizeof name, "/proc/%d/status", tid);
  FILE *file = fopen(name, "re");
  while (file && fgets(line, sizeof line, file) && sscanf(line, "Tgid: %d", &group) != 1) {}
  if (file) fclose(file);
  return group == command;
}

static void listed(struct thread *t, const char *path) {
  char at[LONG];
  if (!named_here(at, t, path)) return;
  const char *in = below(at, folder);
  if (!in || (strncmp(in, ".git", 4) == 0 && (in[4] == '/' || in[4] == 0))) return;
  put(!marked && commands_own(t->tid) ? 'e' : 'l', in);
}

/** Folders no link leads from into <folder>. */
static int system_path(const char *path) {
  static const char *const all[] = {"/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/proc", "/sys", "/dev"};
  for (size_t i = 0; i < sizeof all / sizeof *all; i++)
    if (below(path, all[i])) return 1;
  return 0;
}

/** Where `path` (as /proc shows it for `t`) really leads, past every link; 0 when nothing is there. */
static int real(char *to, struct thread *t, const char *path) {
  int fd;
  if (!t->elsewhere) fd = open(path, O_PATH | O_CLOEXEC);
  else {
    char name[64];
    const char *in = below(path, t->root);
    snprintf(name, sizeof name, "/proc/%d/root", t->tid);
    int root = open(name, O_PATH | O_CLOEXEC);
    struct open_how how = {.flags = O_PATH | O_CLOEXEC, .resolve = RESOLVE_IN_ROOT};
    fd = root < 0 ? -1 : (int)syscall(SYS_openat2, root, in && *in ? in : ".", &how, sizeof how);
    if (root >= 0) close(root);
  }
  if (fd < 0) return 0;
  char name[32];
  snprintf(name, sizeof name, "fd/%d", fd);
  int found = leads(to, getpid(), name);
  close(fd);
  return found;
}

static int text(pid_t tid, uint64_t from, char *to) {
  for (size_t n = 0; n < PATH_MAX;) {
    size_t most = 4096 - (from + n) % 4096;
    if (most > PATH_MAX - n) most = PATH_MAX - n;
    struct iovec mine = {to + n, most}, theirs = {(void *)(uintptr_t)(from + n), most};
    ssize_t got = process_vm_readv(tid, &mine, 1, &theirs, 1, 0);
    if (got <= 0) return 0;
    if (memchr(to + n, 0, (size_t)got)) return 1;
    n += (size_t)got;
  }
  return 0; // Too long a name for the kernel too.
}

/** Makes a path to the caller's own folder of /proc, or its open files in /dev, one that means the same here. */
static void own_proc(char *path, pid_t tid) {
  static const char *const all[][2] = {{"/proc/self", ""}, {"/proc/thread-self", ""}, {"/dev/fd", "/fd"}};
  for (size_t i = 0; i < sizeof all / sizeof *all; i++) {
    const char *rest = below(path, all[i][0]);
    char to[LONG];
    if (rest && snprintf(to, sizeof to, "/proc/%d%s%s%s", tid, all[i][1], *rest ? "/" : "", rest) < PATH_MAX) strcpy(path, to);
  }
}

/** `path` goes through one of /proc's links to where a program is or a file it has open. */
static int leads_out(const char *path) {
  return below(path, "/proc") && (strstr(path, "/cwd") || strstr(path, "/root") || strstr(path, "/fd/"));
}

static int goes_up(const char *path) {
  for (const char *at = path; (at = strstr(at, "..")); at += 2)
    if ((at == path || at[-1] == '/') && (at[2] == '/' || at[2] == 0)) return 1;
  return 0;
}

static void path_call(pid_t tid, int dirfd, uint64_t name, enum look look, int exec) {
  char given[PATH_MAX], dir[LONG], path[LONG], asked[LONG], at[LONG], link[32];
  if (name == 0 || !text(tid, name, given) || given[0] == 0) return;
  size_t is = strlen(mark);
  if (strncmp(given, mark, is) == 0 && (given[is] == 0 || strcmp(given + is, "-search") == 0) && commands_own(tid)) {
    marked = given[is] == 0;
    put(marked ? 'k' : 'f', "");
    return;
  }
  struct thread *t = thread_of(tid);
  if (!place(t)) return;
  own_proc(given, tid);
  if (given[0] == '/') {
    if (!join(path, "/", given) || snprintf(asked, sizeof asked, "%s%s", t->root[1] ? t->root : "", given) >= (int)sizeof asked) return;
    if (t->root[1]) {
      strcpy(at, path);
      if (!join(dir, t->root, at + 1)) return;
      strcpy(path, dir);
    }
  } else {
    if (dirfd == AT_FDCWD) strcpy(dir, t->cwd);
    else {
      snprintf(link, sizeof link, "fd/%d", dirfd);
      if (!leads(dir, tid, link)) return; // No such handle: the call fails.
    }
    if (!join(path, dir, given) || snprintf(asked, sizeof asked, "%s/%s", dir, given) >= (int)sizeof asked) return;
  }
  // `<link>/..` is the folder above where the link leads, not the one the link is in: only the path as it was asked for says.
  int up = goes_up(given);
  if (!up) strcpy(asked, path);
  if (exec && strcmp(strrchr(path, '/'), "/sudo") == 0 && access(path, X_OK) == 0) put('s', "");
  int seen = named_here(at, t, path) && below(at, folder);
  if (!seen && !up && !t->elsewhere && system_path(path) && !leads_out(path)) return;
  char led[LONG], there[LONG];
  int found = real(led, t, asked);
  if (seen) see(at, look, found);
  if (found) {
    if (strcmp(led, path) != 0 && named_here(there, t, led)) see(there, look, 1);
    return;
  }
  // Nothing by that name: it is still looked for in a folder, which a link may lead to.
  char *last = strrchr(asked, '/');
  if ((seen && !up) || last == asked) return;
  *last = 0;
  if (real(led, t, asked) && strcmp(led, asked) != 0 && join(at, led, last + 1) && named_here(there, t, at)) see(there, look, 0);
}

static void connects(pid_t tid, uint64_t from, uint64_t size) {
  struct sockaddr_storage to = {0};
  struct iovec mine = {&to, size < sizeof to ? size : sizeof to}, theirs = {(void *)(uintptr_t)from, mine.iov_len};
  if (process_vm_readv(tid, &mine, 1, &theirs, 1, 0) <= 0) return;
  char name[INET6_ADDRSTRLEN];
  if (to.ss_family == AF_INET) {
    struct sockaddr_in *in = (void *)&to;
    uint32_t ip = ntohl(in->sin_addr.s_addr);
    if ((ip >> 24 == 127 || ip == 0) && ntohs(in->sin_port) != 53) return;
    put('n', inet_ntop(AF_INET, &in->sin_addr, name, sizeof name));
  } else if (to.ss_family == AF_INET6) {
    struct sockaddr_in6 *in = (void *)&to;
    const struct in6_addr *ip = &in->sin6_addr;
    int local = IN6_IS_ADDR_LOOPBACK(ip) || IN6_IS_ADDR_UNSPECIFIED(ip) || (IN6_IS_ADDR_V4MAPPED(ip) && ip->s6_addr[12] == 127);
    if (local && ntohs(in->sin6_port) != 53) return;
    put('n', inet_ntop(AF_INET6, ip, name, sizeof name));
  }
}

static void call(pid_t tid, const struct seccomp_data *data) {
  if (data->arch != ARCH) {
    put('u', "a program for another processor");
    return;
  }
  if (known > 4096) forget_threads(), now++;
  // What this thread's last call moved has moved by now.
  struct thread *t = thread_of(tid);
  if (t->moving) t->moving = 0, now++;
  const uint64_t *arg = (const uint64_t *)data->args;
  size_t which = 0;
  while (which < CALLS - 1 && calls[which].nr != (int)data->nr) which++;
  char path[LONG], link[32];
  switch (calls[which].kind) {
    case PATH0: path_call(tid, AT_FDCWD, arg[0], LOOK, 0); break;
    case AT: path_call(tid, (int)arg[0], arg[1], LOOK, 0); break;
    case OPEN0: path_call(tid, AT_FDCWD, arg[0], arg[1] & O_CREAT ? MAKES : OPENS, 0); break;
    case OPENAT: path_call(tid, (int)arg[0], arg[1], arg[2] & O_CREAT ? MAKES : OPENS, 0); break;
    case OPENAT2: {
      struct open_how how = {0};
      struct iovec mine = {&how, sizeof how}, theirs = {(void *)(uintptr_t)arg[2], sizeof how};
      if (process_vm_readv(tid, &mine, 1, &theirs, 1, 0) <= 0) break;
      path_call(tid, (int)arg[0], arg[1], how.flags & O_CREAT ? MAKES : OPENS, 0);
      break;
    }
    case CREAT: path_call(tid, AT_FDCWD, arg[0], MAKES, 0); break;
    case EXEC: path_call(tid, AT_FDCWD, arg[0], OPENS, 1); break;
    case EXECAT: path_call(tid, (int)arg[0], arg[1], OPENS, 1); break;
    case LIST:
      snprintf(link, sizeof link, "fd/%d", (int)arg[0]);
      if (place(t) && leads(path, tid, link)) listed(t, path);
      break;
    case WATCH:
      path_call(tid, AT_FDCWD, arg[1], LOOK, 0);
      if (text(tid, arg[1], path) && place(t)) {
        char at[LONG];
        if (join(at, t->cwd, path)) listed(t, at);
      }
      break;
    case NAMES: path_call(tid, AT_FDCWD, arg[0], LOOK, 0); path_call(tid, AT_FDCWD, arg[1], MAKES, 0); break;
    case NAMESAT: path_call(tid, (int)arg[0], arg[1], LOOK, 0); path_call(tid, (int)arg[2], arg[3], MAKES, 0); break;
    case CONNECT: connects(tid, arg[1], arg[2]); break;
    case MOVES:
      if (data->nr == SYS_chdir) path_call(tid, AT_FDCWD, arg[0], LOOK, 0);
      now++;
      t->moving = 1;
      break;
  }
}

/** The command's side: asks for `calls` to be told, becomes `user` and starts. */
static void start(char **argv, const struct passwd *user, int told, int go) {
  struct sock_filter filter[CALLS + 7];
  unsigned short n = 0;
  filter[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch));
  filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ARCH, 0, CALLS + 4);
  filter[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
  filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_io_uring_setup, 0, 1);
  filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS);
  for (size_t i = 0; i < CALLS; i++, n++) filter[n] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, calls[i].nr, (unsigned char)(CALLS - i), 0);
  filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);
  struct sock_fprog program = {n, filter};
  // An ordinary user may only ask for this once nothing it starts can become more than itself.
  if (geteuid() != 0 && prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("no_new_privs");
  int calls_of = (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER | SECCOMP_FILTER_FLAG_WAIT_KILLABLE_RECV, &program);
  if (calls_of < 0) die("seccomp");
  char byte;
  if (write(told, &calls_of, sizeof calls_of) != sizeof calls_of || read(go, &byte, 1) != 1) _exit(125);
  close(calls_of);
  if (user && (initgroups(user->pw_name, user->pw_gid) != 0 || setgid(user->pw_gid) != 0 || setuid(user->pw_uid) != 0)) die("setuid");
  execvp(argv[0], argv);
  die(argv[0]);
}

static pthread_mutex_t one = PTHREAD_MUTEX_INITIALIZER;

/** Answers each call: it goes on as it was asked. */
static void *answer(void *listener) {
  int fd = (int)(intptr_t)listener;
  for (;;) {
    struct seccomp_notif asked = {0};
    if (ioctl(fd, SECCOMP_IOCTL_NOTIF_RECV, &asked) != 0) {
      if (errno == EINTR || errno == ENOENT) continue;
      return NULL;
    }
    pthread_mutex_lock(&one);
    call((pid_t)asked.pid, &asked.data);
    pthread_mutex_unlock(&one);
    struct seccomp_notif_resp go = {.id = asked.id, .flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE};
    ioctl(fd, SECCOMP_IOCTL_NOTIF_SEND, &go);
  }
}

/** Ends all the command left running: this is their parent once their own is gone. */
static void end_rest(void) {
  char name[64], line[4096];
  snprintf(name, sizeof name, "/proc/self/task/%d/children", getpid());
  for (;;) {
    FILE *file = fopen(name, "re");
    size_t n = file ? fread(line, 1, sizeof line - 1, file) : 0;
    if (file) fclose(file);
    line[n] = 0;
    for (char *at = line, *end; (n = strtoul(at, &end, 10)), end != at; at = end) kill((pid_t)n, SIGKILL);
    if (waitpid(-1, NULL, __WALL) < 0 && errno == ECHILD) return;
  }
}

int main(int argc, char **argv) {
  const struct passwd *user = NULL;
  if (argc > 2 && strcmp(argv[1], "-u") == 0) {
    user = getpwnam(argv[2]);
    if (!user) die(argv[2]);
    argv += 2, argc -= 2;
  }
  if (argc < 5) {
    fputs("trace [-u <user>] <folder> <mark> <out> <command>...\n", stderr);
    return 125;
  }
  folder = argv[1], mark = argv[2];
  out = fopen(argv[3], "we");
  if (!out) die(argv[3]);
  struct stat set;
  if (stat("/proc/self/ns/mnt", &set) != 0) die("/proc/self/ns/mnt");
  here = set.st_ino;
  struct mounts mine = mounts_of("self");
  home = mount_at(&mine, folder);
  if (!home) die("the folder's mount");
  if (prctl(PR_SET_CHILD_SUBREAPER, 1) != 0) die("subreaper");

  int told[2], go[2], theirs;
  if (pipe2(told, O_CLOEXEC) != 0 || pipe2(go, O_CLOEXEC) != 0) die("pipe");
  command = fork();
  if (command < 0) die("fork");
  if (command == 0) {
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    close(told[0]), close(go[1]);
    start(argv + 4, user, told[1], go[0]);
  }
  close(told[1]), close(go[0]);
  // The command's end is this one's: a signal meant for both must not end this first.
  signal(SIGINT, SIG_IGN);
  signal(SIGTERM, SIG_IGN);
  int pid = (int)syscall(SYS_pidfd_open, command, 0);
  if (read(told[0], &theirs, sizeof theirs) != sizeof theirs) return 125;
  int listener = (int)syscall(SYS_pidfd_getfd, pid, theirs, 0);
  if (listener < 0) die("the command's calls");
  // Each call waits for its answer: let the kernel go straight from one to the other.
  ioctl(listener, SECCOMP_IOCTL_NOTIF_SET_FLAGS, SECCOMP_USER_NOTIF_FD_SYNC_WAKE_UP);
  pthread_t thread;
  if (pthread_create(&thread, NULL, answer, (void *)(intptr_t)listener) != 0) die("thread");
  if (write(go[1], "", 1) != 1) die("pipe");

  int status;
  for (;;) {
    pid_t ended = waitpid(-1, &status, __WALL);
    if (ended == command) break;
    if (ended < 0 && errno != EINTR) die("waitpid");
  }
  pthread_mutex_lock(&one);
  put('x', "");
  if (fclose(out) != 0) die("the trace");
  end_rest();
  _exit(WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
}
