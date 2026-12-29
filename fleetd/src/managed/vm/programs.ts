// The programs a command box has: the short fixed set. A command that needs another one runs on the agent's
// computer, so what decides where a command runs reads this list, on our service too, where no machine is at hand.
// The list is the image's (./image/build.ts names the packages); the walls check holds it against what a box
// really has (./check/inside.ts), so the two can't drift apart unseen.

/** Every name in a command box's /usr/bin and /usr/local/bin. */
export const COMMAND_PROGRAMS: readonly string[] = [
  "[", "addpart", "arch", "awk", "b2sum", "base32", "base64", "basename", "basenc", "bash", "bashbug", "bun",
  "captoinfo", "cat", "chage", "chattr", "chcon", "chfn", "chgrp", "chmod", "choom", "chown", "chrt", "chsh",
  "cksum", "clear", "clear_console", "cmp", "comm", "corelist", "cp", "cpan", "cpan5.38-x86_64-linux-gnu", "csplit",
  "ctstat", "curl", "cut", "dash", "date", "dd", "deb-systemd-helper", "deb-systemd-invoke", "delpart", "df", "diff",
  "diff3", "dir", "dircolors", "dirname", "dmesg", "dnsdomainname", "domainname", "du", "echo", "egrep", "enc2xs",
  "encguess", "env", "expand", "expiry", "expr", "factor", "fallocate", "false", "fgrep", "filan", "file", "find",
  "findmnt", "flock", "fmt", "fold", "free", "funzip", "getopt", "gh", "git", "git-receive-pack", "git-shell",
  "git-upload-archive", "git-upload-pack", "gpasswd", "grep", "groups", "gunzip", "gzexe", "gzip", "h2ph", "h2xs",
  "hardlink", "head", "hostid", "hostname", "i386", "id", "infocmp", "infotocap", "install", "instmodsh", "ionice",
  "ipcmk", "ipcrm", "ipcs", "ischroot", "join", "jq", "json_pp", "kill", "last", "lastb", "less", "lessecho",
  "lessfile", "lesskey", "lesspipe", "libnetcfg", "link", "linux32", "linux64", "ln", "lnstat", "locale-check",
  "logname", "ls", "lsattr", "lsblk", "lscpu", "lsipc", "lslocks", "lslogins", "lsmem", "lsns", "lzmainfo", "mawk",
  "mcookie", "md5sum", "md5sum.textutils", "mesg", "mkdir", "mkfifo", "mknod", "mktemp", "more", "mountpoint", "mv",
  "namei", "nice", "nisdomainname", "nl", "node", "nohup", "nproc", "nsenter", "nstat", "numfmt", "od", "pager",
  "partx", "passwd", "paste", "patch", "pathchk", "pdb3", "pdb3.12", "pgrep", "piconv", "pidwait", "pinky", "pkill",
  "pl2pm", "pmap", "pod2html", "pod2man", "pod2text", "pod2usage", "podchecker", "pr", "printenv", "printf",
  "prlimit", "procan", "prove", "ps", "ptar", "ptardiff", "ptargrep", "ptx", "pwd", "pwdx", "py3clean", "py3compile",
  "py3versions", "pydoc3", "pydoc3.12", "pygettext3", "pygettext3.12", "python3", "python3.12", "pzstd", "rbash",
  "rdma", "readlink", "realpath", "rename.ul", "reset", "resizepart", "rev", "rg", "rgrep", "rm", "rmdir", "routel",
  "rtstat", "run-parts", "runcon", "savelog", "scalar", "scp", "sdiff", "sed", "seq", "setarch", "setpriv", "setsid",
  "setterm", "sftp", "sh", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "shasum", "shred", "shuf",
  "skill", "slabtop", "sleep", "slogin", "snice", "sort", "splain", "split", "ss", "ssh", "ssh-add", "ssh-agent",
  "ssh-argv0", "ssh-copy-id", "ssh-keygen", "ssh-keyscan", "stat", "stdbuf", "streamzip", "stty", "su", "sum",
  "sync", "tabs", "tac", "tail", "tar", "taskset", "tee", "tempfile", "test", "tic", "timeout", "tload", "toe",
  "top", "touch", "tput", "tr", "true", "truncate", "tset", "tsort", "tty", "uclampset", "uname", "uncompress",
  "unexpand", "uniq", "unlink", "unshare", "unxz", "unzip", "unzipsfx", "unzstd", "uptime", "users", "utmpdump",
  "vdir", "vmstat", "w", "watch", "wc", "wdctl", "whereis", "which", "which.debianutils", "who", "whoami", "x86_64",
  "xargs", "xsubpp", "xz", "xzcat", "xzcmp", "xzdiff", "xzegrep", "xzfgrep", "xzgrep", "xzless", "xzmore", "yes",
  "ypdomainname", "zcat", "zcmp", "zdiff", "zegrep", "zfgrep", "zforce", "zgrep", "zip", "zipcloak", "zipdetails",
  "zipgrep", "zipinfo", "zipnote", "zipsplit", "zless", "zmore", "znew", "zstd", "zstdcat", "zstdgrep", "zstdless",
  "zstdmt",
];

/** What the box's shell (bash) does itself, without starting a program. */
export const COMMAND_BUILTINS: readonly string[] = [
  ".", ":", "[", "alias", "bg", "bind", "break", "builtin", "caller", "cd", "command", "compgen", "complete",
  "compopt", "continue", "declare", "dirs", "disown", "echo", "enable", "eval", "exec", "exit", "export", "false",
  "fc", "fg", "getopts", "hash", "help", "history", "jobs", "kill", "let", "local", "logout", "mapfile", "popd",
  "printf", "pushd", "pwd", "read", "readarray", "readonly", "return", "set", "shift", "shopt", "source", "suspend",
  "test", "times", "trap", "true", "type", "typeset", "ulimit", "umask", "unalias", "unset", "wait",
];
