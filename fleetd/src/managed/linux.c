// Bun can change the thread's errno as soon as we cross back into JavaScript. Return the
// nonnegative result or -errno in one call. The machine image has libc but no C headers.
extern int *__errno_location(void);
extern long syscall(long, ...);
extern int renameat2(int, const char *, int, const char *, unsigned);
extern int mknodat(int, const char *, unsigned, unsigned long);
extern int inotify_add_watch(int, const char *, unsigned);
extern int mount(const char *, const char *, const char *, unsigned long, const void *);
extern int umount2(const char *, int);

static int result(int value) {
    return value < 0 ? -*__errno_location() : value;
}

int open_beneath(int fd, const char *path, const void *how, unsigned long size) {
    // glibc has no openat2 wrapper. SYS_openat2 is 437 on x86-64 and arm64.
    return result(syscall(437, fd, path, how, size));
}

int move(const char *from, const char *to, unsigned flags) {
    const int AT_FDCWD = -100;
    return result(renameat2(AT_FDCWD, from, AT_FDCWD, to, flags));
}

int make_node(int fd, const char *path, unsigned mode, unsigned long device) {
    return result(mknodat(fd, path, mode, device));
}

int add_watch(int fd, const char *path, unsigned mask) {
    return result(inotify_add_watch(fd, path, mask));
}

int mount_fs(const char *source, const char *at, const char *type, unsigned long flags, const void *options) {
    return result(mount(source, at, type, flags, options));
}

int unmount_fs(const char *at, int flags) {
    return result(umount2(at, flags));
}
