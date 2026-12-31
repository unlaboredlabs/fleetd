// A FUSE mount with just d/base. Each name always gets the same node ID and generation,
// even after rmdir. Run in a private mount namespace, with the test as our parent.
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/fuse.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

static struct fuse_attr attrs[] = {
    {}, {.ino=1, .mode=S_IFDIR|0755, .nlink=2},
    {.ino=2, .mode=S_IFDIR|0755, .nlink=2},
    {.ino=3, .mode=S_IFREG|0644, .nlink=1}
};
static int present[4] = {0, 1};
static char data[4096];

int main(int argc, char **argv) {
    int fd = open("/dev/fuse", O_RDWR|O_CLOEXEC);
    char opts[128];
    snprintf(opts, sizeof opts, "fd=%d,rootmode=40000,user_id=0,group_id=0,default_permissions", fd);
    if (fd < 0 || mount("reuse", argv[1], "fuse", MS_NOSUID|MS_NODEV, opts)) {
        perror("mount");
        return 1;
    }
    pid_t parent = getpid();
    if (fork() != 0) {
        execv(argv[2], &argv[2]);
        return 1;
    }
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (getppid() != parent) return 1;

    for (;;) {
        struct { struct fuse_in_header h; char body[16384]; } in;
        struct { struct fuse_out_header h; char body[4096]; } out = {0};
        if (read(fd, &in, sizeof in) < 0) return 1;
        out.h.unique = in.h.unique;
        int id = in.h.nodeid, child = id + 1;
        int size = 0;
        struct fuse_read_in *r = (void *)in.body;
        struct fuse_write_in *w = (void *)in.body;
        struct fuse_dirent *dir = (void *)out.body;
        struct fuse_entry_out *entry = (void *)out.body;
        switch (in.h.opcode) {
        case FUSE_INIT:
            *(struct fuse_init_out *)out.body = (struct fuse_init_out){.major=7, .minor=31, .max_write=4096};
            size = sizeof(struct fuse_init_out);
            break;
        case FUSE_FORGET: case FUSE_BATCH_FORGET: continue;
        case FUSE_GETATTR:
            *(struct fuse_attr_out *)out.body = (struct fuse_attr_out){.attr=attrs[id]};
            size = sizeof(struct fuse_attr_out);
            break;
        case FUSE_SETATTR: {
            struct fuse_setattr_in *sa = (void *)in.body;
            if (sa->valid & FATTR_MODE) attrs[id].mode = (attrs[id].mode & S_IFMT) | (sa->mode & 07777);
            *(struct fuse_attr_out *)out.body = (struct fuse_attr_out){.attr=attrs[id]};
            size = sizeof(struct fuse_attr_out);
            break;
        }
        case FUSE_LOOKUP:
            if ((id == 1 && strcmp(in.body, "d") != 0) || (id == 2 && strcmp(in.body, "base") != 0) || !present[child]) {
                out.h.error = -ENOENT;
                break;
            }
            *entry = (struct fuse_entry_out){.nodeid=child, .generation=1, .attr=attrs[child]};
            size = sizeof(*entry);
            break;
        case FUSE_MKDIR: {
            struct fuse_mkdir_in *m = (void *)in.body;
            if (present[child]) { out.h.error = -EEXIST; break; }
            attrs[child].mode = S_IFDIR | (m->mode & ~m->umask & 07777);
            present[child] = 1;
            *entry = (struct fuse_entry_out){.nodeid=child, .generation=1, .attr=attrs[child]};
            size = sizeof(*entry);
            break;
        }
        case FUSE_CREATE:
            present[child] = 1;
            *entry = (struct fuse_entry_out){.nodeid=child, .generation=1, .attr=attrs[child]};
            size = sizeof(*entry) + sizeof(struct fuse_open_out);
            break;
        case FUSE_RMDIR:
            if (!present[child]) { out.h.error = -ENOENT; break; }
            if (child == 2 && present[3]) { out.h.error = -ENOTEMPTY; break; }
            present[child] = 0;
            break;
        case FUSE_UNLINK:
            if (!present[child]) { out.h.error = -ENOENT; break; }
            present[child] = 0;
            attrs[child].size = 0;
            break;
        case FUSE_OPEN: case FUSE_OPENDIR: size = sizeof(struct fuse_open_out); break;
        case FUSE_RELEASE: case FUSE_RELEASEDIR: break;
        case FUSE_READDIR:
            if (!r->offset && present[child]) {
                dir->ino = child;
                dir->off = 1;
                dir->type = child == 2 ? DT_DIR : DT_REG;
                dir->namelen = child == 2 ? 1 : 4;
                memcpy(dir->name, child == 2 ? "d" : "base", dir->namelen);
                size = FUSE_DIRENT_ALIGN(sizeof(*dir) + dir->namelen);
            }
            break;
        case FUSE_WRITE:
            if (w->size > sizeof data || w->offset) return 1;
            memcpy(data, w+1, w->size);
            attrs[id].size = w->size;
            ((struct fuse_write_out *)out.body)->size = w->size;
            size = sizeof(struct fuse_write_out);
            break;
        case FUSE_READ:
            if (!r->offset) memcpy(out.body, data, size = attrs[id].size);
            break;
        default: out.h.error = -ENOSYS;
        }
        out.h.len = sizeof out.h + size;
        if (write(fd, &out, out.h.len) < 0) return 1;
    }
}
