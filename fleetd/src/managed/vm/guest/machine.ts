// The machine's side of itself: what a workspace's machine sets up once, before any agent has a box in it. Its
// disk, its own network and the rules for what a box may reach, the groups limits hang on, and the answer to the
// server's question "are you ready, and how much memory do you hold".
//
// Everything here runs as the machine's root, outside every box. No box can see it: a box has its own files,
// processes and network, and ./pairs.ts gives it nothing of these.
import { existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { RANGES } from "../../../shared/tailnet.ts";
import { BOOT_MB, STATUS_PORT, type Status } from "../hypervisor.ts";
import { TOOLS_IN_BOX } from "../pair.ts";

/** The machine's own tools: in no box's sight. */
export const TOOL = "/fleetd/bin";
export const STARTER = "/fleetd/starter";
export const SHELL = "/fleetd/shell";
/** The machine's disk: what outlasts a restart of the machine. */
export const DATA = "/data";
/** The machine's own working files, gone with every restart. */
export const RUN = "/run/fleetd";
/** fleetd's own tools for the command boxes: filled at the start from the tools disk, if the machine has one. */
export const TOOLS = `${RUN}/tools`;
/** The groups of all boxes. */
export const GROUPS = "/sys/fs/cgroup/fleetd";
/** Addresses of the boxes inside one machine: never an address of a machine itself. */
export const BOXES_NET = "10.255.0.0/16";
/** Where a box's connections to its workspace's private network end, on the machine's end of its cable (./tailnet.ts). */
export const CAPTURE_PORT = 41_082;

/** Runs one of the machine's own tools to its end, and fails with what it said if it failed. */
export function run(argv: string[], input?: string): string {
  const done = Bun.spawnSync(argv, { stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe", env: {} });
  if (done.exitCode !== 0) throw new Error(`${argv.slice(0, 4).join(" ")}: ${done.stderr.toString().trim() || `exit ${done.exitCode}`}`);
  return done.stdout.toString();
}

/** The starter's spec: one line per step. */
export const spec = (...lines: (string | number)[][]): string => lines.map((line) => line.join("\t")).join("\n");

/**
 * Serves a port of the machine towards its server. Bun can't open this kind of socket (AF_VSOCK), so a small
 * relay takes each connection and hands it to `serve` over a socket file that is the machine's alone.
 */
export function listen(port: number, serve: (socket: Socket) => void): Promise<void> {
  const path = `${RUN}/port-${port}`;
  rmSync(path, { force: true });
  return new Promise((resolve, reject) => {
    createServer(serve)
      .once("error", reject)
      .listen(path, () => {
        Bun.spawn([`${TOOL}/socat`, `VSOCK-LISTEN:${port},fork`, `UNIX-CONNECT:${path}`], { stdio: ["ignore", "inherit", "inherit"], env: {} });
        resolve();
      });
  });
}

const memTotalKb = () => Number(/^MemTotal:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"))![1]);

export type Machine = {
  /** The machine's way out, if it has one: boxes' names are looked up at these. */
  dns: string[];
};

/**
 * What a box may reach, as rules the machine's Linux holds for every packet (nftables). A command box's packets
 * come in over its own cable (`vb<n>`) and may only go on, out of the machine, to public addresses: not to the
 * machine itself, not to another box, not to the server below or its neighbours (private, link-local and
 * carrier ranges, where a supplier's own services live too), and to no name server but the machine's. Nothing
 * from outside starts a conversation with a box or the machine. IPv6 isn't passed on at all.
 *
 * A box whose workspace has a private network of its own (./tailnet.ts) is in `tailnet` and `captured`, with its cable and
 * the machine's address on it: what it sends to that network's addresses ends there, and there it asks for names.
 * They aren't passed on for it either, and nothing else of the machine opens to it.
 */
const walls = (dns: string[]): string => `
table inet fleetd {
  set tailnet { type ifname . ipv4_addr; }
  map captured { type ifname : ipv4_addr; }
  chain arrive {
    type nat hook prerouting priority -100;
    ip daddr ${RANGES.v4} meta l4proto tcp dnat ip to iifname map @captured:${CAPTURE_PORT}
  }
  chain input {
    type filter hook input priority 0; policy drop;
    iifname "lo" accept
    iifname "eth0" ct state established,related accept
    iifname . ip daddr @tailnet meta l4proto { tcp, udp } th dport 53 accept
    iifname . ip daddr @tailnet tcp dport ${CAPTURE_PORT} ct status dnat accept
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
    ct state established,related accept
    iifname "vb*" oifname "eth0" meta nfproto ipv4 jump out
  }
  chain out {
    ${dns.map((server) => `ip daddr ${server} meta l4proto { tcp, udp } th dport 53 accept`).join("\n    ")}
    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 } reject with icmp type admin-prohibited
    accept
  }
  chain leave {
    type nat hook postrouting priority 100;
    oifname "eth0" masquerade
  }
}
`;

/** Turns a box's connections to its workspace's private network to `address`, the machine's own on its cable, or no more. */
export function capture(cable: string, address: string, on: boolean): void {
  const what = on ? "add" : "delete";
  run([`${TOOL}/nft`, `${what} element inet fleetd tailnet { "${cable}" . ${address} }; ${what} element inet fleetd captured { "${cable}" : ${address} }`]);
}

/** Sets the machine up. Once this resolves the server is told "ready". */
export async function boot(): Promise<Machine> {
  // The kernel starts the machine's program with no PATH: a tool it runs finds its own helpers (tar its gzip) here.
  process.env.PATH = "/usr/local/bin:/usr/bin:/bin";
  mkdirSync(RUN, { recursive: true, mode: 0o700 });
  const baseKb = memTotalKb();
  const status = (): Status => ({ ready, memoryMb: BOOT_MB + Math.round((memTotalKb() - baseKb) / 1024) });
  let ready = false;
  await listen(STATUS_PORT, (socket) => socket.on("error", () => {}).end(`${JSON.stringify(status())}\n`));

  run([`${TOOL}/mount`, "-t", "cgroup2", "-o", "nosuid,nodev,noexec", "cgroup2", "/sys/fs/cgroup"]);
  writeFileSync("/sys/fs/cgroup/cgroup.subtree_control", "+memory +pids +cpu");
  mkdirSync(GROUPS);
  writeFileSync(`${GROUPS}/cgroup.subtree_control`, "+memory +pids +cpu");
  mkdirSync("/dev/pts", { recursive: true });
  run([`${TOOL}/mount`, "-t", "devpts", "-o", "nosuid,noexec,ptmxmode=0666", "devpts", "/dev/pts"]);

  // The disk: made on its first start, kept after.
  const disk = openSync("/dev/vdc", "r");
  const magic = Buffer.alloc(2);
  readSync(disk, magic, 0, 2, 1080);
  closeSync(disk);
  if (magic.readUInt16LE(0) !== 0xef53) run([`${TOOL}/mkfs.ext4`, "-q", "-F", "-m", "0", "-E", "lazy_itable_init=1,lazy_journal_init=1", "/dev/vdc"]);
  run([`${TOOL}/mount`, "-t", "ext4", "-o", "nosuid,nodev,noatime", "/dev/vdc", DATA]);

  // fleetd's own tools: the fourth disk is their one file, as the second is this program. Bun starts it.
  mkdirSync(TOOLS, { mode: 0o755 });
  if (existsSync("/dev/vdd")) {
    run(["/usr/bin/dd", "if=/dev/vdd", `of=${TOOLS}/fleetd.js`, "bs=1M", "status=none"]);
    writeFileSync(`${TOOLS}/fleetd`, `#!/bin/sh\nexec bun ${TOOLS_IN_BOX}/fleetd.js "$@"\n`, { mode: 0o755 });
  }

  // One user owns the files of every agent, so what the kernel counts per user is for all of them together:
  // enough watches for every agent's helper to watch every folder of a large repository.
  writeFileSync("/proc/sys/fs/inotify/max_user_watches", "1048576");
  writeFileSync("/proc/sys/fs/inotify/max_user_instances", "8192");
  writeFileSync("/proc/sys/fs/inotify/max_queued_events", "65536");

  const net = /(?:^| )fleetd\.net=(\S+)/.exec(readFileSync("/proc/cmdline", "utf8"))?.[1]?.split(",");
  const dns = net?.[2]?.split("+") ?? [];
  run([`${TOOL}/ip`, "link", "set", "lo", "up"]);
  if (net) {
    run([`${TOOL}/ip`, "addr", "add", net[0]!, "dev", "eth0"]);
    run([`${TOOL}/ip`, "link", "set", "eth0", "up"]);
    run([`${TOOL}/ip`, "route", "add", "default", "via", net[1]!]);
  }
  writeFileSync("/run/resolv.conf", dns.map((server) => `nameserver ${server}\n`).join(""));
  writeFileSync(`${RUN}/walls.nft`, walls(dns));
  run([`${TOOL}/nft`, "-f", `${RUN}/walls.nft`]);
  writeFileSync("/proc/sys/net/ipv4/ip_forward", "1");
  // A refused address answers at once, however many a box asks: the kernel's own limit on such answers (one a second
  // to an address after the first few) would make each later "refused" a second or more late.
  writeFileSync("/proc/sys/net/ipv4/icmp_ratelimit", "0");
  if (existsSync("/proc/sys/net/ipv6/conf/all/disable_ipv6")) writeFileSync("/proc/sys/net/ipv6/conf/all/disable_ipv6", "1");

  ready = true;
  return { dns };
}
