// Preloaded into a command: lists the folders named in $STALE_LINKS (whole paths, one per line) as the symbolic links
// that had their names before, as a disk can after a rest. lstat still tells the truth, and a moved folder lists right.
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int stale(DIR *dir, const char *name) {
    const char *list = getenv("STALE_LINKS");
    char fd[64], path[PATH_MAX + NAME_MAX + 2], line[PATH_MAX + NAME_MAX + 2];
    snprintf(fd, sizeof fd, "/proc/self/fd/%d", dirfd(dir));
    ssize_t n = readlink(fd, path, PATH_MAX);
    FILE *file = list && n > 0 ? fopen(list, "re") : NULL;
    if (!file) return 0;
    snprintf(path + n, sizeof path - n, "/%s", name);
    int found = 0;
    while (!found && fgets(line, sizeof line, file)) {
        line[strcspn(line, "\n")] = 0;
        found = !strcmp(line, path);
    }
    fclose(file);
    return found;
}

struct dirent *readdir(DIR *dir) {
    static struct dirent *(*next)(DIR *);
    if (!next) next = dlsym(RTLD_NEXT, "readdir");
    struct dirent *entry = next(dir);
    if (entry && entry->d_type == DT_DIR && stale(dir, entry->d_name)) entry->d_type = DT_LNK;
    return entry;
}
