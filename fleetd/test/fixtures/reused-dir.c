// A FUSE mount with fixed paths under /w (d/base, a/b/base, a/b/c/base, plus a -> a_old rename) and /bin for Tree.clear.
// Each name always gets the same node ID and generation, even after rmdir/unlink.
// Run in a private mount namespace, with the test as our parent.
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/fuse.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

enum {
    NODE_ROOT = 1,
    NODE_W = 2,
    NODE_D = 3,
    NODE_D_BASE = 4,
    NODE_A = 5,
    NODE_AB = 6,
    NODE_AB_BASE = 7,
    NODE_ABC = 8,
    NODE_ABC_BASE = 9,
    NODE_BIN = 10,
    NODE_BIN_NOTE = 11,
    NODE_A2 = 12,
    NODE_A2B = 13,
    NODE_A2B_BASE = 14,
    MAX_NODE = 15,
};

struct node_def {
    int parent;
    int is_dir;
    const char *name;
};

static const struct node_def nodes[MAX_NODE] = {
    [NODE_ROOT] = {0, 1, ""},
    [NODE_W] = {NODE_ROOT, 1, "w"},
    [NODE_D] = {NODE_W, 1, "d"},
    [NODE_D_BASE] = {NODE_D, 0, "base"},
    [NODE_A] = {NODE_W, 1, "a"},
    [NODE_AB] = {NODE_A, 1, "b"},
    [NODE_AB_BASE] = {NODE_AB, 0, "base"},
    [NODE_ABC] = {NODE_AB, 1, "c"},
    [NODE_ABC_BASE] = {NODE_ABC, 0, "base"},
    [NODE_BIN] = {NODE_ROOT, 1, "bin"},
    [NODE_BIN_NOTE] = {NODE_BIN, 0, "note"},
    [NODE_A2] = {NODE_W, 1, "a"},
    [NODE_A2B] = {NODE_A2, 1, "b"},
    [NODE_A2B_BASE] = {NODE_A2B, 0, "base"},
};

static struct fuse_attr attrs[MAX_NODE];
static int present[MAX_NODE];
static int taken_id = 0;
static int a_moved = 0;
static char *file_data[MAX_NODE];
static size_t file_cap[MAX_NODE];
static uint64_t clock_ns = 1000000;

#define BUF_MAX 131072
#define MAX_FILE_BYTES (32u << 20)

static struct { struct fuse_in_header h; char body[BUF_MAX + 4096]; } in;
static struct { struct fuse_out_header h; char body[BUF_MAX]; } out;

static void touch_times(int id) {
    clock_ns += 1000000;
    attrs[id].mtime = 1700000000 + clock_ns / 1000000000;
    attrs[id].mtimensec = clock_ns % 1000000000;
    attrs[id].ctime = attrs[id].mtime;
    attrs[id].ctimensec = attrs[id].mtimensec;
}

static int find_child(int parent, const char *name) {
    if (parent == NODE_BIN && taken_id && strcmp(name, "taken") == 0) return taken_id;
    if (parent == NODE_W) {
        if (strcmp(name, "a") == 0) return a_moved ? NODE_A2 : NODE_A;
        if (strcmp(name, "a_old") == 0) return a_moved ? NODE_A : 0;
    }
    for (int i = 2; i < MAX_NODE; i++) {
        if (i == NODE_A || i == NODE_A2) continue;
        if (nodes[i].parent == parent && strcmp(nodes[i].name, name) == 0) return i;
    }
    return 0;
}

static int is_present_in(int parent, int id) {
    if (!id) return 0;
    if (parent == NODE_BIN && id == taken_id) return 1;
    return nodes[id].parent == parent && present[id];
}

int main(int argc, char **argv) {
    for (int i = 1; i < MAX_NODE; i++) {
        attrs[i].ino = i;
        attrs[i].mode = nodes[i].is_dir ? (S_IFDIR | 0755) : (S_IFREG | 0644);
        attrs[i].nlink = nodes[i].is_dir ? 2 : 1;
        touch_times(i);
    }
    present[NODE_ROOT] = 1;
    present[NODE_W] = 1;
    present[NODE_BIN] = 1;

    int fd = open("/dev/fuse", O_RDWR | O_CLOEXEC);
    char opts[128];
    snprintf(opts, sizeof opts, "fd=%d,rootmode=40000,user_id=0,group_id=0,default_permissions", fd);
    if (fd < 0 || mount("reuse", argv[1], "fuse", MS_NOSUID | MS_NODEV, opts)) {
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
        if (read(fd, &in, sizeof in) < 0) return 1;
        memset(&out.h, 0, sizeof out.h);
        memset(out.body, 0, 256);
        out.h.unique = in.h.unique;
        int id = in.h.nodeid;
        size_t size = 0;
        struct fuse_read_in *r = (void *)in.body;
        struct fuse_write_in *w = (void *)in.body;
        struct fuse_entry_out *entry = (void *)out.body;
        switch (in.h.opcode) {
        case FUSE_INIT:
            *(struct fuse_init_out *)out.body = (struct fuse_init_out){.major = 7, .minor = 31, .max_write = BUF_MAX};
            size = sizeof(struct fuse_init_out);
            break;
        case FUSE_FORGET:
        case FUSE_BATCH_FORGET:
            continue;
        case FUSE_GETATTR:
            *(struct fuse_attr_out *)out.body = (struct fuse_attr_out){.attr = attrs[id]};
            size = sizeof(struct fuse_attr_out);
            break;
        case FUSE_SETATTR: {
            struct fuse_setattr_in *sa = (void *)in.body;
            if (sa->valid & FATTR_MODE) attrs[id].mode = (attrs[id].mode & S_IFMT) | (sa->mode & 07777);
            if (sa->valid & FATTR_SIZE) {
                if (sa->size > attrs[id].size && sa->size <= file_cap[id] && file_data[id])
                    memset(file_data[id] + attrs[id].size, 0, sa->size - attrs[id].size);
                attrs[id].size = sa->size;
            }
            if (sa->valid & FATTR_MTIME) {
                attrs[id].mtime = sa->mtime;
                attrs[id].mtimensec = sa->mtimensec;
                clock_ns += 1000000;
                attrs[id].ctime = 1700000000 + clock_ns / 1000000000;
                attrs[id].ctimensec = clock_ns % 1000000000;
            } else {
                touch_times(id);
            }
            *(struct fuse_attr_out *)out.body = (struct fuse_attr_out){.attr = attrs[id]};
            size = sizeof(struct fuse_attr_out);
            break;
        }
        case FUSE_LOOKUP: {
            int child = find_child(id, in.body);
            if (!is_present_in(id, child)) {
                out.h.error = -ENOENT;
                break;
            }
            *entry = (struct fuse_entry_out){.nodeid = child, .generation = 1, .attr = attrs[child]};
            size = sizeof(*entry);
            break;
        }
        case FUSE_MKDIR: {
            struct fuse_mkdir_in *m = (void *)in.body;
            const char *name = in.body + sizeof(*m);
            int child = find_child(id, name);
            if (!child || !nodes[child].is_dir) { out.h.error = -ENOENT; break; }
            if (present[child]) { out.h.error = -EEXIST; break; }
            attrs[child].mode = S_IFDIR | (m->mode & ~m->umask & 07777);
            touch_times(child);
            present[child] = 1;
            *entry = (struct fuse_entry_out){.nodeid = child, .generation = 1, .attr = attrs[child]};
            size = sizeof(*entry);
            break;
        }
        case FUSE_CREATE: {
            struct fuse_create_in *c = (void *)in.body;
            const char *name = in.body + sizeof(*c);
            int child = find_child(id, name);
            if (!child || nodes[child].is_dir) { out.h.error = -ENOENT; break; }
            if (present[child] && (c->flags & O_EXCL)) { out.h.error = -EEXIST; break; }
            if (!present[child]) {
                attrs[child].mode = S_IFREG | (c->mode & ~c->umask & 07777);
                attrs[child].size = 0;
            } else if (c->flags & O_TRUNC) {
                attrs[child].size = 0;
            }
            touch_times(child);
            present[child] = 1;
            *entry = (struct fuse_entry_out){.nodeid = child, .generation = 1, .attr = attrs[child]};
            size = sizeof(*entry) + sizeof(struct fuse_open_out);
            break;
        }
        case FUSE_RMDIR: {
            int child = find_child(id, in.body);
            if (!child || !nodes[child].is_dir || !present[child]) { out.h.error = -ENOENT; break; }
            int nonempty = 0;
            for (int i = 2; i < MAX_NODE; i++) {
                if (nodes[i].parent == child && present[i]) { nonempty = 1; break; }
            }
            if (nonempty) { out.h.error = -ENOTEMPTY; break; }
            present[child] = 0;
            break;
        }
        case FUSE_UNLINK: {
            if (id == NODE_BIN && strcmp(in.body, "taken") == 0) {
                if (!taken_id) { out.h.error = -ENOENT; break; }
                attrs[taken_id].size = 0;
                taken_id = 0;
                break;
            }
            int child = find_child(id, in.body);
            if (!child || nodes[child].is_dir || !present[child]) { out.h.error = -ENOENT; break; }
            present[child] = 0;
            attrs[child].size = 0;
            break;
        }
        case FUSE_RENAME:
        case FUSE_RENAME2: {
            uint64_t newdir = 0;
            uint32_t flags = 0;
            const char *oldname = NULL;
            if (in.h.opcode == FUSE_RENAME) {
                struct fuse_rename_in *rn = (void *)in.body;
                newdir = rn->newdir;
                oldname = in.body + sizeof(*rn);
            } else {
                struct fuse_rename2_in *rn = (void *)in.body;
                newdir = rn->newdir;
                flags = rn->flags;
                oldname = in.body + sizeof(*rn);
            }
            if (flags) { out.h.error = -EINVAL; break; }
            const char *newname = oldname + strlen(oldname) + 1;
            if (id == NODE_W && newdir == NODE_W && !a_moved && strcmp(oldname, "a") == 0 && strcmp(newname, "a_old") == 0) {
                if (!present[NODE_A]) { out.h.error = -ENOENT; break; }
                a_moved = 1;
            } else if (newdir == NODE_BIN && strcmp(newname, "taken") == 0) {
                int src = find_child(id, oldname);
                if (!src || !present[src]) { out.h.error = -ENOENT; break; }
                present[src] = 0;
                taken_id = src;
            } else if (id == NODE_BIN && strcmp(oldname, "taken") == 0) {
                int dst = find_child((int)newdir, newname);
                if (!taken_id || !dst || dst != taken_id) { out.h.error = -ENOENT; break; }
                present[dst] = 1;
                taken_id = 0;
            } else {
                out.h.error = -ENOSYS;
            }
            break;
        }
        case FUSE_OPEN: {
            struct fuse_open_in *o = (void *)in.body;
            if ((o->flags & O_TRUNC) && !nodes[id].is_dir) {
                attrs[id].size = 0;
                touch_times(id);
            }
            size = sizeof(struct fuse_open_out);
            break;
        }
        case FUSE_OPENDIR:
            size = sizeof(struct fuse_open_out);
            break;
        case FUSE_RELEASE:
        case FUSE_RELEASEDIR:
        case FUSE_FLUSH:
        case FUSE_FSYNC:
        case FUSE_FSYNCDIR:
        case FUSE_ACCESS:
            break;
        case FUSE_READDIR: {
            size_t pos = 0;
            for (int i = 2; i < MAX_NODE; i++) {
                int match = (nodes[i].parent == id && present[i]);
                const char *name = nodes[i].name;
                if (id == NODE_W && i == NODE_A && a_moved) name = "a_old";
                if (id == NODE_BIN && i == taken_id) { match = 1; name = "taken"; }
                if (!match) continue;
                if ((uint64_t)i <= r->offset) continue;
                size_t nlen = strlen(name);
                size_t ent = FUSE_DIRENT_ALIGN(sizeof(struct fuse_dirent) + nlen);
                if (pos + ent > BUF_MAX) break;
                struct fuse_dirent *de = (void *)(out.body + pos);
                de->ino = i;
                de->off = i;
                de->type = nodes[i].is_dir ? DT_DIR : DT_REG;
                de->namelen = nlen;
                memcpy(de->name, name, nlen);
                pos += ent;
            }
            size = pos;
            break;
        }
        case FUSE_WRITE: {
            uint64_t end = w->offset + w->size;
            if (end > MAX_FILE_BYTES) { out.h.error = -EFBIG; break; }
            if (end > file_cap[id]) {
                size_t cap = file_cap[id] ? file_cap[id] : 65536;
                while (cap < end) cap *= 2;
                char *buf = realloc(file_data[id], cap);
                if (!buf) { out.h.error = -ENOMEM; break; }
                memset(buf + file_cap[id], 0, cap - file_cap[id]);
                file_data[id] = buf;
                file_cap[id] = cap;
            }
            memcpy(file_data[id] + w->offset, w + 1, w->size);
            if (end > attrs[id].size) attrs[id].size = end;
            touch_times(id);
            ((struct fuse_write_out *)out.body)->size = w->size;
            size = sizeof(struct fuse_write_out);
            break;
        }
        case FUSE_READ:
            if (r->offset < attrs[id].size) {
                size_t avail = attrs[id].size - r->offset;
                size_t want = r->size < avail ? r->size : avail;
                if (want > BUF_MAX) want = BUF_MAX;
                if (want && file_data[id]) memcpy(out.body, file_data[id] + r->offset, want);
                size = want;
            }
            break;
        default:
            out.h.error = -ENOSYS;
        }
        out.h.len = sizeof out.h + size;
        if (write(fd, &out, out.h.len) < 0) return 1;
    }
}
