// The system-call guard of a box: a small filter the kernel runs before every call a process in the box makes
// (seccomp). It is the same for every process of a box and can't be taken off again. What it refuses is what no
// program without rights needs, and what would lead around a wall: a call of another architecture's table (where
// every number means something else), new namespaces and mounts (in a namespace of its own a process has the rights
// it lacks here), the kernel's own key store (shared by one user's processes across boxes), and sockets of a kind
// that don't go through a box's network: above all the one to the server under the machine.
//
// The program box refuses more: starting a file that has no path (which the rule on what may be started can't
// see), and reaching into another process. It does not refuse memory that is written and then run: the programs'
// JavaScript engines need it.

/** x86-64's numbers (asm/unistd_64.h). */
const NR = {
  ...{ acct: 163, add_key: 248, bpf: 321, chroot: 161, clock_adjtime: 305, clock_settime: 227, clone: 56 },
  ...{ clone3: 435, create_module: 174, delete_module: 176, execveat: 322, finit_module: 313, fsconfig: 431 },
  ...{ fsmount: 432, fsopen: 430, fspick: 433, get_kernel_syms: 177, init_module: 175, io_uring_enter: 426 },
  ...{ io_uring_register: 427, io_uring_setup: 425, ioperm: 173, iopl: 172, kcmp: 312, kexec_file_load: 320 },
  ...{ kexec_load: 246, keyctl: 250, lookup_dcookie: 212, memfd_create: 319, memfd_secret: 447, mount: 165 },
  ...{ mount_setattr: 442, move_mount: 429, name_to_handle_at: 303, nfsservctl: 180, open_by_handle_at: 304 },
  ...{ open_tree: 428, perf_event_open: 298, pidfd_getfd: 438, pivot_root: 155, process_vm_readv: 310 },
  ...{ process_vm_writev: 311, ptrace: 101, query_module: 178, quotactl: 179, quotactl_fd: 443, reboot: 169 },
  ...{ request_key: 249, setns: 308, settimeofday: 164, socket: 41, swapoff: 168, swapon: 167, sysfs: 139 },
  ...{ _sysctl: 156, syslog: 103, umount2: 166, unshare: 272, uselib: 134, userfaultfd: 323, ustat: 136 },
  ...{ vhangup: 153 },
} as const;
type Call = keyof typeof NR;

/** Refused in every box, as "not permitted". */
const NEVER: Call[] = [
  ...(["acct", "add_key", "bpf", "chroot", "clock_adjtime", "clock_settime", "create_module"] as const),
  ...(["delete_module", "finit_module", "fsconfig", "fsmount", "fsopen", "fspick", "get_kernel_syms"] as const),
  ...(["init_module", "io_uring_enter", "io_uring_register", "io_uring_setup", "ioperm", "iopl"] as const),
  ...(["kexec_file_load", "kexec_load", "keyctl", "lookup_dcookie", "mount", "mount_setattr", "move_mount"] as const),
  ...(["name_to_handle_at", "nfsservctl", "open_by_handle_at", "open_tree", "perf_event_open", "pivot_root"] as const),
  ...(["query_module", "quotactl", "quotactl_fd", "reboot", "request_key", "setns", "settimeofday"] as const),
  ...(["swapoff", "swapon", "sysfs", "_sysctl", "syslog", "umount2", "unshare", "uselib", "userfaultfd"] as const),
  ...(["ustat", "vhangup"] as const),
];
/**
 * Answered "no such call", so a program takes its older way: `clone3` in every box, since its flags lie in memory
 * where a filter can't read them (`clone` is then asked, and checked below); and in the program box what starts a
 * file without a path or reaches into another process.
 */
const ABSENT: Call[] = ["clone3"];
const ABSENT_FOR_PROGRAM: Call[] = [
  ...(["execveat", "memfd_create", "memfd_secret", "ptrace", "process_vm_readv", "process_vm_writev"] as const),
  ...(["kcmp", "pidfd_getfd"] as const),
];
/** Socket kinds a box may open: unix, IPv4, IPv6, and the kernel's answers about its own network (netlink). */
const FAMILIES = [1, 2, 10, 16];
/** `clone`'s flags that make a namespace. */
const NEW_NAMESPACE = 0x7e020080;

const EPERM = 1;
const ENOSYS = 38;
const EAFNOSUPPORT = 97;
const ARCH_X86_64 = 0xc000003e;
/** Numbers from here up are the 32-bit-pointer table's. */
const X32 = 0x40000000;
const RET = { kill: 0x80000000, errno: 0x00050000, allow: 0x7fff0000 } as const;
const OP = { load: 0x20, equal: 0x15, atLeast: 0x35, anyBit: 0x45, ret: 0x06 } as const;
/** Where the filter finds things in what the kernel hands it (struct seccomp_data). */
const AT = { nr: 0, arch: 4, arg0: 16 } as const;

type Step = [op: number, k: number, yes?: number, no?: number];

/** The filter of a box, as the bytes the kernel takes (an array of struct sock_filter). */
export function guard(box: "program" | "command"): Uint8Array {
  const steps: Step[] = [
    [OP.load, AT.arch],
    [OP.equal, ARCH_X86_64, 1, 0],
    [OP.ret, RET.kill],
    [OP.load, AT.nr],
    [OP.atLeast, X32, 0, 1],
    [OP.ret, RET.errno | ENOSYS],
  ];
  const refuse = (calls: Call[], errno: number) => {
    for (const call of calls) steps.push([OP.equal, NR[call], 0, 1], [OP.ret, RET.errno | errno]);
  };
  refuse(NEVER, EPERM);
  refuse(box === "program" ? [...ABSENT, ...ABSENT_FOR_PROGRAM] : ABSENT, ENOSYS);
  // socket(family, ...): a family of the list goes on to "allow" right behind the refusal.
  steps.push([OP.equal, NR.socket, 0, FAMILIES.length + 3], [OP.load, AT.arg0]);
  FAMILIES.forEach((family, i) => steps.push([OP.equal, family, FAMILIES.length - i, 0]));
  steps.push([OP.ret, RET.errno | EAFNOSUPPORT], [OP.ret, RET.allow]);
  steps.push([OP.equal, NR.clone, 0, 3], [OP.load, AT.arg0], [OP.anyBit, NEW_NAMESPACE, 0, 1], [OP.ret, RET.errno | EPERM]);
  steps.push([OP.ret, RET.allow]);
  const bytes = new DataView(new ArrayBuffer(steps.length * 8));
  steps.forEach(([op, k, yes = 0, no = 0], i) => {
    bytes.setUint16(i * 8, op, true);
    bytes.setUint8(i * 8 + 2, yes);
    bytes.setUint8(i * 8 + 3, no);
    bytes.setUint32(i * 8 + 4, k, true);
  });
  return new Uint8Array(bytes.buffer);
}
