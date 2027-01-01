// A FUSE mount with fixed directory paths under /w (d, a/b, a/b/c, plus a -> a_old rename), /bin and /aside.
// Each directory name always gets the same node ID and generation, even after rmdir, reproducing S_DEAD on reuse.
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
    NODE_ASIDE = 15,
    NODE_TMP_OUT = 16,
    NODE_STALE = 17,
    NODE_POOL_START = 18,
    MAX_NODE = 48,
    NODE_LOOKUPS = 1000,
};

struct node_def {
    int parent;
    int is_dir;
    const char *name;
};

static const struct node_def fixed_nodes[NODE_POOL_START] = {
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
    [NODE_ASIDE] = {NODE_ROOT, 1, "aside"},
    [NODE_TMP_OUT] = {NODE_W, 1, "tmp_out"},
    [NODE_STALE] = {NODE_W, 1, "stale"},
};

static struct fuse_attr attrs[MAX_NODE];
static int is_dir[MAX_NODE];
static int cur_parent[MAX_NODE];
static char cur_name[MAX_NODE][64];
static int present[MAX_NODE];
static int a_moved = 0;
static char *file_data[MAX_NODE];
static size_t file_cap[MAX_NODE];
static uint64_t clock_ns = 1000000;
static uint64_t lookup_count = 0;

#define BUF_MAX 131072
#define MAX_FILE_BYTES (32u << 20)

static struct { struct fuse_in_header h; char body[BUF_MAX + 4096]; } in;
static struct { struct fuse_out_header h; char body[BUF_MAX]; } out;

static void touch_ctime(int id) {
    clock_ns += 1000000;
    attrs[id].ctime = 1700000000 + clock_ns / 1000000000;
    attrs[id].ctimensec = clock_ns % 1000000000;
}

static void touch_times(int id) {
    touch_ctime(id);
    attrs[id].mtime = attrs[id].ctime;
    attrs[id].mtimensec = attrs[id].ctimensec;
}

static int find_present(int parent, const char *name) {
    for (int i = 2; i < MAX_NODE; i++) {
        if (present[i] && cur_parent[i] == parent && strcmp(cur_name[i], name) == 0) return i;
    }
    return 0;
}

static int find_fixed_dir(int parent, const char *name) {
    if (parent == NODE_W && strcmp(name, "a") == 0) return a_moved ? NODE_A2 : NODE_A;
    if (parent == NODE_W && (strcmp(name, "tmp_out") == 0 || strcmp(name, "out") == 0)) return NODE_TMP_OUT;
    for (int i = 2; i < NODE_POOL_START; i++) {
        if (i == NODE_A || i == NODE_A2 || i == NODE_TMP_OUT) continue;
        if (fixed_nodes[i].is_dir && fixed_nodes[i].parent == parent && strcmp(fixed_nodes[i].name, name) == 0) return i;
    }
    return 0;
}

static int alloc_file(int parent, const char *name) {
    for (int i = 2; i < NODE_POOL_START; i++) {
        if (!fixed_nodes[i].is_dir && !present[i] && fixed_nodes[i].parent == parent && strcmp(fixed_nodes[i].name, name) == 0) {
            return i;
        }
    }
    for (int i = NODE_POOL_START; i < MAX_NODE; i++) {
        if (!present[i]) return i;
    }
    return 0;
}

int main(int argc, char **argv) {
    for (int i = 1; i < MAX_NODE; i++) {
        int dir = i < NODE_POOL_START ? fixed_nodes[i].is_dir : 0;
        is_dir[i] = dir;
        if (i < NODE_POOL_START) {
            cur_parent[i] = fixed_nodes[i].parent;
            snprintf(cur_name[i], sizeof cur_name[i], "%s", fixed_nodes[i].name);
        }
        attrs[i].ino = i;
        attrs[i].mode = dir ? (S_IFDIR | 0755) : (S_IFREG | 0644);
        attrs[i].nlink = dir ? 2 : 1;
        touch_times(i);
    }
    present[NODE_ROOT] = 1;
    present[NODE_W] = 1;
    present[NODE_BIN] = 1;
    present[NODE_ASIDE] = 1;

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
            if (id == NODE_LOOKUPS) {
                struct fuse_attr a = {.ino = NODE_LOOKUPS, .mode = S_IFREG | 0444, .nlink = 1, .size = 32};
                *(struct fuse_attr_out *)out.body = (struct fuse_attr_out){.attr = a};
                size = sizeof(struct fuse_attr_out);
                break;
            }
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
                touch_ctime(id);
            } else if (sa->valid & FATTR_SIZE) {
                touch_times(id);
            } else {
                touch_ctime(id);
            }
            *(struct fuse_attr_out *)out.body = (struct fuse_attr_out){.attr = attrs[id]};
            size = sizeof(struct fuse_attr_out);
            break;
        }
        case FUSE_LOOKUP: {
            if (id == NODE_ROOT && strcmp(in.body, ".fuse-lookups") == 0) {
                struct fuse_attr a = {.ino = NODE_LOOKUPS, .mode = S_IFREG | 0444, .nlink = 1, .size = 32};
                *entry = (struct fuse_entry_out){.nodeid = NODE_LOOKUPS, .generation = 1, .attr = a};
                size = sizeof(*entry);
                break;
            }
            lookup_count++;
            int child = find_present(id, in.body);
            if (!child) {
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
            if (find_present(id, name)) { out.h.error = -EEXIST; break; }
            int child = find_fixed_dir(id, name);
            if (!child) { out.h.error = -ENOENT; break; }
            attrs[child].mode = S_IFDIR | (m->mode & ~m->umask & 07777);
            attrs[child].nlink = 2;
            cur_parent[child] = id;
            snprintf(cur_name[child], sizeof cur_name[child], "%s", name);
            touch_times(child);
            present[child] = 1;
            *entry = (struct fuse_entry_out){.nodeid = child, .generation = 1, .attr = attrs[child]};
            size = sizeof(*entry);
            break;
        }
        case FUSE_CREATE: {
            struct fuse_create_in *c = (void *)in.body;
            const char *name = in.body + sizeof(*c);
            int child = find_present(id, name);
            if (child) {
                if (is_dir[child]) { out.h.error = -EISDIR; break; }
                if (c->flags & O_EXCL) { out.h.error = -EEXIST; break; }
                if (c->flags & O_TRUNC) attrs[child].size = 0;
            } else {
                child = alloc_file(id, name);
                if (!child) { out.h.error = -ENOSPC; break; }
                is_dir[child] = 0;
                cur_parent[child] = id;
                snprintf(cur_name[child], sizeof cur_name[child], "%s", name);
                attrs[child].mode = S_IFREG | (c->mode & ~c->umask & 07777);
                attrs[child].nlink = 1;
                attrs[child].size = 0;
                present[child] = 1;
            }
            touch_times(child);
            *entry = (struct fuse_entry_out){.nodeid = child, .generation = 1, .attr = attrs[child]};
            size = sizeof(*entry) + sizeof(struct fuse_open_out);
            break;
        }
        case FUSE_RMDIR: {
            int child = find_present(id, in.body);
            if (!child || !is_dir[child]) { out.h.error = -ENOENT; break; }
            int nonempty = 0;
            for (int i = 2; i < MAX_NODE; i++) {
                if (present[i] && cur_parent[i] == child) { nonempty = 1; break; }
            }
            if (nonempty) { out.h.error = -ENOTEMPTY; break; }
            present[child] = 0;
            if (child != NODE_STALE) attrs[child].nlink = 0;
            break;
        }
        case FUSE_UNLINK: {
            int child = find_present(id, in.body);
            if (!child || is_dir[child]) { out.h.error = -ENOENT; break; }
            present[child] = 0;
            attrs[child].nlink = 0;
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
            // Reject RENAME_EXCHANGE (2) with EINVAL like real FUSE; support RENAME_NOREPLACE (1).
            if (flags & ~1u) { out.h.error = -EINVAL; break; }
            const char *newname = oldname + strlen(oldname) + 1;
            int src = find_present(id, oldname);
            if (!src) { out.h.error = -ENOENT; break; }
            int dst = find_present((int)newdir, newname);
            if ((flags & 1u) && dst) { out.h.error = -EEXIST; break; }
            if (is_dir[src]) {
                if (src == NODE_A && id == NODE_W && newdir == NODE_W && !a_moved && strcmp(newname, "a_old") == 0) {
                    a_moved = 1;
                    snprintf(cur_name[src], sizeof cur_name[src], "%s", "a_old");
                    touch_ctime(src);
                } else if (src == NODE_TMP_OUT && id == NODE_W && newdir == NODE_W && !dst && strcmp(newname, "out") == 0) {
                    snprintf(cur_name[src], sizeof cur_name[src], "%s", "out");
                    touch_ctime(src);
                } else {
                    out.h.error = -ENOSYS;
                }
                break;
            }
            if (dst) {
                if (is_dir[dst]) { out.h.error = -EISDIR; break; }
                present[dst] = 0;
                attrs[dst].size = 0;
            }
            cur_parent[src] = (int)newdir;
            snprintf(cur_name[src], sizeof cur_name[src], "%s", newname);
            touch_ctime(src);
            break;
        }
        case FUSE_OPEN: {
            if (id == NODE_LOOKUPS) {
                *(struct fuse_open_out *)out.body = (struct fuse_open_out){.open_flags = FOPEN_DIRECT_IO};
                size = sizeof(struct fuse_open_out);
                break;
            }
            struct fuse_open_in *o = (void *)in.body;
            if ((o->flags & O_TRUNC) && !is_dir[id]) {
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
                if (!present[i] || cur_parent[i] != id) continue;
                if ((uint64_t)i <= r->offset) continue;
                const char *name = cur_name[i];
                size_t nlen = strlen(name);
                size_t ent = FUSE_DIRENT_ALIGN(sizeof(struct fuse_dirent) + nlen);
                if (pos + ent > BUF_MAX) break;
                struct fuse_dirent *de = (void *)(out.body + pos);
                de->ino = i;
                de->off = i;
                de->type = is_dir[i] ? DT_DIR : DT_REG;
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
            if (w->offset > attrs[id].size) {
                memset(file_data[id] + attrs[id].size, 0, w->offset - attrs[id].size);
            }
            memcpy(file_data[id] + w->offset, w + 1, w->size);
            if (end > attrs[id].size) attrs[id].size = end;
            touch_times(id);
            ((struct fuse_write_out *)out.body)->size = w->size;
            size = sizeof(struct fuse_write_out);
            break;
        }
        case FUSE_READ:
            if (id == NODE_LOOKUPS) {
                char buf[32];
                int len = snprintf(buf, sizeof buf, "%llu\n", (unsigned long long)lookup_count);
                if (r->offset < (uint64_t)len) {
                    size_t avail = (size_t)len - r->offset;
                    size_t want = r->size < avail ? r->size : avail;
                    memcpy(out.body, buf + r->offset, want);
                    size = want;
                }
                break;
            }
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
