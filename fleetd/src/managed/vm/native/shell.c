// The stand-in shell: the one file a coding program can start in its box, under every name it knows (bash, sh, git,
// rg, ...). It runs nothing. It tells the command door what was asked (the name it was started as, the arguments,
// the folder, the environment, the terminal's size), passes input, signals and size changes on, writes the output it
// gets back, and ends with the command's exit code. It is native and static because it must start in a box that has
// no loader and no other program it could be written in.
//
// To the door, frames of `type u8 | length u32 BE | bytes`:
//   1 the path it was started by    2 an argument (one each, the first is argv[0])    3 a variable (NAME=value)
//   4 the folder    5 a terminal: rows u16, columns u16    6 go    7 input    8 input ended    9 a signal: u8
//   10 a new size: rows u16, columns u16
// From the door: 16 output, 17 error output, 18 ended: the exit code u8.
// A door that closes before 18 ends it with 125: what became of the command is then not known here.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <termios.h>
#include <unistd.h>

#define DOOR "/run/doors/commands"
enum { EXE = 1, ARG, VAR, CWD, TTY, GO, IN, END, SIG, SIZE, OUT = 16, ERR, EXIT };

extern char **environ;
static int door, signals[2], raw;
static struct termios cooked;

static void quit(int code) {
  if (raw) tcsetattr(0, TCSANOW, &cooked);
  _exit(code);
}

// Writes all of it, or says whether it could: output nobody reads any more is dropped, a door that is gone ends us.
static int all(int fd, const uint8_t *bytes, size_t n) {
  while (n) {
    ssize_t did = write(fd, bytes, n);
    if (did < 0 && errno == EINTR) continue;
    if (did < 0) return -1;
    bytes += did;
    n -= (size_t)did;
  }
  return 0;
}

static void say(uint8_t type, const void *bytes, size_t n) {
  uint8_t head[5] = {type, (uint8_t)(n >> 24), (uint8_t)(n >> 16), (uint8_t)(n >> 8), (uint8_t)n};
  if (all(door, head, 5) < 0 || all(door, bytes, n) < 0) quit(125);
}

static void size(uint8_t type) {
  struct winsize w;
  if (ioctl(0, TIOCGWINSZ, &w) < 0) return;
  uint8_t cells[4] = {(uint8_t)(w.ws_row >> 8), (uint8_t)w.ws_row, (uint8_t)(w.ws_col >> 8), (uint8_t)w.ws_col};
  say(type, cells, 4);
}

// A handler may only do what is safe at any moment: it leaves the number for the loop below.
static void caught(int sig) {
  uint8_t number = (uint8_t)sig;
  if (write(signals[1], &number, 1) < 0) return;
}

static void take(uint8_t *bytes, size_t n) {
  while (n) {
    ssize_t got = read(door, bytes, n);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) quit(125);
    bytes += got;
    n -= (size_t)got;
  }
}

int main(int argc, char **argv) {
  static uint8_t bytes[1 << 16];
  struct sockaddr_un at = {.sun_family = AF_UNIX, .sun_path = DOOR};
  struct pollfd fds[3];
  struct sigaction on = {.sa_handler = caught};
  (void)argc;
  door = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (door < 0 || connect(door, (struct sockaddr *)&at, sizeof at) < 0 || pipe2(signals, O_CLOEXEC) < 0) {
    static const char closed[] = "the command door is closed\n";
    if (write(2, closed, sizeof closed - 1) < 0) return 125;
    return 125;
  }
  signal(SIGPIPE, SIG_IGN);
  const char *exe = (const char *)getauxval(AT_EXECFN);
  say(EXE, exe ? exe : "", exe ? strlen(exe) : 0);
  for (char **arg = argv; *arg; arg++) say(ARG, *arg, strlen(*arg));
  for (char **var = environ; *var; var++) say(VAR, *var, strlen(*var));
  if (getcwd((char *)bytes, sizeof bytes)) say(CWD, bytes, strlen((char *)bytes));
  if (tcgetattr(0, &cooked) == 0) {
    // On a terminal the far side's terminal does the editing and the echo, so ours passes every key through as it is.
    struct termios plain = cooked;
    size(TTY);
    cfmakeraw(&plain);
    raw = tcsetattr(0, TCSANOW, &plain) == 0;
    sigaction(SIGWINCH, &on, NULL);
  }
  say(GO, "", 0);
  for (int sig = SIGHUP; sig <= SIGTERM; sig++)
    if (sig == SIGHUP || sig == SIGINT || sig == SIGQUIT || sig == SIGTERM) sigaction(sig, &on, NULL);
  fds[0] = (struct pollfd){door, POLLIN, 0};
  fds[1] = (struct pollfd){signals[0], POLLIN, 0};
  fds[2] = (struct pollfd){0, POLLIN, 0};
  for (;;) {
    if (poll(fds, 3, -1) < 0) continue; // a signal: the next round reads it
    if (fds[1].revents) {
      uint8_t number;
      if (read(signals[0], &number, 1) == 1) {
        if (number == SIGWINCH) size(SIZE);
        else say(SIG, &number, 1);
      }
    }
    if (fds[2].revents) {
      ssize_t got = read(0, bytes, sizeof bytes);
      if (got > 0) say(IN, bytes, (size_t)got);
      else if (got == 0 || errno != EINTR) {
        say(END, "", 0);
        fds[2].fd = -1;
      }
    }
    if (fds[0].revents) {
      uint8_t head[5];
      take(head, 5);
      size_t length = (size_t)head[1] << 24 | (size_t)head[2] << 16 | (size_t)head[3] << 8 | head[4], left = length;
      while (left) {
        size_t part = left < sizeof bytes ? left : sizeof bytes;
        take(bytes, part);
        if (head[0] == OUT || head[0] == ERR) all(head[0] == OUT ? 1 : 2, bytes, part);
        left -= part;
      }
      if (head[0] == EXIT) quit(length == 1 ? bytes[0] : 125); // only a whole end message is an exit code
    }
  }
}
