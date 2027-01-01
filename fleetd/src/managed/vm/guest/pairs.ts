// Makes, ends and clears an agent's pair of boxes inside the machine (what a pair is: ../pair.ts).
//
// A box is a first process of its own (the starter, idle, as nobody) in namespaces of its own: its own view of the
// files, its own processes, its own network, its own shared memory. Everything else in a box is started from the
// machine and joins it. What makes each wall:
//
//   - files: a box's root is a bare folder of mount points; only what is named below is shown in it, the image's
//     programs read-only. No path leads to the machine, to another agent or to the other box's own folders.
//   - processes: a box sees and signals only its own.
//   - network: the program box has no cable at all, only its own loopback, on which its model door listens, and
//     its web door if its program fetches pages itself: that one leads out through the command box's cable.
//     The command box has a cable to the machine, which passes its packets on by the machine's rules
//     (./machine.ts) and answers none itself.
//   - limits: each box's processes are in a group with its memory and process limits.
//   - rights: every process in a box is one plain user with no capability and no way to gain one, behind the
//     box's system-call guard (./seccomp.ts).
//   - what may be started (program box only): the stand-in shell and the program's own files, by Landlock.
//
// All agents' files belong to that one user: an agent's files are apart from another's because no box is shown
// them, not by their owner.
import { chmodSync, chownSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rm, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BOX_USER, HOME_IN_BOX, MODEL_PORT, OUTPUT_IN_BOX, PROGRAM_IN_BOX, TOOLS_IN_BOX, WEB_PORT, workInBox, type Files, type Make, type Pair, type Where } from "../pair.ts";
import { DATA, GROUPS, RUN, SHELL, STARTER, TOOL, TOOLS, capture, run, spec, type Machine } from "./machine.ts";
import { Disks } from "./disk.ts";
import { guard } from "./seccomp.ts";
import { serveWeb } from "./web.ts";

const MS = { RDONLY: 1, NOSUID: 2, NODEV: 4, NOEXEC: 8, REMOUNT: 32, BIND: 4096 } as const;
/** How a folder shows in a box: read-only, or written but never started from (the program box), or plainly. */
const READ = MS.RDONLY | MS.NOSUID | MS.NODEV;
const DATA_ONLY = MS.NOSUID | MS.NODEV | MS.NOEXEC;
const PLAIN = MS.NOSUID | MS.NODEV;
/** The boxes' idle first process, and what makes the web door's connections on a command box's network: nobody. */
const NOBODY = 65534;

/** The shell under every name a command box has: what the program box has in place of programs. Each name is where the
 * command box has it too, as a program that looks up git's path asks for that path. */
const FORWARD = `${RUN}/forward`;
const BINS = ["/usr/bin", "/usr/local/bin"];
/** What a program is started from, and what is gone the moment it runs: the loader, and a place for its files. */
const LAUNCH = `${RUN}/launch`;
const LOADER = "ld-linux-x86-64.so.2";
const GUARD = `${RUN}/guard`;
const EMPTY = `${RUN}/empty`;
/** The rule on a command box's network for what the web door sends: nothing of it stays in the box. */
const DOOR = `${RUN}/door.nft`;
/** Each agent's disk, as a file on the machine's, and where it is mounted. */
const DISKS = `${DATA}/agents`;
const MOUNTS = `${RUN}/agents`;
const PAIRS = `${RUN}/pairs`;

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
/** A name or an address as the web door passes one on: nothing in it is read as an option of the program that connects. */
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
/** How long a connection through the web door gets to be made, in seconds. */
const REACH_S = 5;
/** A path inside a folder: no step out of it. */
const inside = (path: string) => path !== "" && !path.startsWith("/") && !path.split("/").some((part) => part === "" || part === "." || part === "..");
/**
 * Where an agent's folder may show: two steps below the home, the first one not hidden. So it never covers the home,
 * or a program's own folders in it (`.claude`, `.fleetd`), which all begin with a dot.
 */
const WORK = new RegExp(`^${HOME_IN_BOX}/[^./\\x00-\\x1f][^/\\x00-\\x1f]{0,99}/(?!\\.\\.?$)[^/\\x00-\\x1f]{1,255}$`);

const bind = (from: string, to: string, flags: number) => [
  ["mount", from, to, "", MS.BIND, ""],
  ["mount", "", to, "", MS.BIND | MS.REMOUNT | flags, ""],
];
/** A box's first process, held open: its number is another process's one day, maybe another box's. */
class First {
  #held?: number;
  constructor(readonly number: string) {
    this.#held = openSync(`/proc/${number}`, "r");
  }
  /** Whether it runs: one that ended has no namespaces to enter. */
  get stands(): boolean {
    try {
      return this.#held !== undefined && readlinkSync(`/proc/self/fd/${this.#held}/ns/mnt`) !== "";
    } catch {
      return false;
    }
  }
  /** What the starter enters the box by: this very process, or nothing. */
  get enter(): string {
    if (!this.stands) throw new Error("the agent's boxes are gone");
    return `${process.pid}/fd/${this.#held}`;
  }
  /** Lets go of it, for good: what is opened next has the same descriptor. */
  close(): void {
    if (this.#held !== undefined) closeSync(this.#held);
    this.#held = undefined;
  }
}
const populated = (group: string) => existsSync(group) && /^populated 1$/m.test(readFileSync(`${group}/cgroup.events`, "utf8"));
const until = async (done: () => boolean, what: string, ms = 10_000) => {
  for (const end = Date.now() + ms; !done(); await Bun.sleep(5)) if (Date.now() > end) throw new Error(`still there: ${what}`);
};
const folder = (path: string, mode: number, owner?: { uid: number; gid: number }) => {
  mkdirSync(path, { recursive: true });
  chmodSync(path, mode);
  if (owner) chownSync(path, owner.uid, owner.gid);
};
/** Removes a group and all below it. Nothing may run in them any more. */
const ungroup = (group: string) => {
  if (!existsSync(group)) return;
  for (const below of readdirSync(group, { withFileTypes: true })) if (below.isDirectory()) ungroup(join(group, below.name));
  rmdirSync(group);
};

/** Disk operations can wait seconds for writeback. They never hold up the machine's stream. */
async function tool(...argv: string[]): Promise<string> {
  const child = Bun.spawn([`${TOOL}/${argv[0]}`, ...argv.slice(1)], { stdio: ["ignore", "pipe", "pipe"], env: {} });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${argv[0]}: ${err.trim() || `exit ${code}`}`);
  return out.trim();
}

/** Parallel starts can briefly report a busy mount after losetup. Keep the same device for all four retries. */
export async function mountDisk(device: string, mount: string, runTool = tool): Promise<void> {
  for (let delay = 60; ; delay *= 2) {
    try {
      await runTool("mount", "-t", "ext4", "-o", "nosuid,nodev,noatime,discard", device, mount);
      return;
    } catch (error) {
      if (delay > 480 || !(error instanceof Error) || !error.message.includes("already mounted or mount point busy")) throw error;
      await Bun.sleep(delay);
    }
  }
}

export type Pairs = {
  disks: Disks;
  /** Makes an agent's pair, with a new, empty disk. Throws when it has one, or when its `fill` throws. */
  make(make: Make): Promise<Pair>;
  get(agent: string): Pair | undefined;
  all(): Pair[];
  /**
   * The words that run one of the machine's own tools (git fetching into the shared copies) as the boxes' user
   * behind a command box's guard, in the machine itself and not in a box: for the machine's own work only, never
   * for anything a repository names.
   */
  guarded(argv: string[], where: { cwd: string; cgroup?: string }): string[];
};

/** Once per machine, after `boot`. Whatever a machine that stopped hard left of its agents is cleared here. */
export function pairs(machine: Machine): Pairs {
  const disks = new Disks();
  const made = new Map<string, Pair>();
  const numbers = new Set<number>();

  for (const dir of [FORWARD, `${LAUNCH}/program`, GUARD, EMPTY, MOUNTS, PAIRS]) folder(dir, 0o755);
  rmSync(DISKS, { recursive: true, force: true });
  folder(DISKS, 0o700);
  copyFileSync(SHELL, `${FORWARD}/shell`);
  chmodSync(`${FORWARD}/shell`, 0o755);
  for (const bin of BINS) {
    folder(`${FORWARD}${bin}`, 0o755);
    for (const name of readdirSync(bin)) linkSync(`${FORWARD}/shell`, `${FORWARD}${bin}/${name}`);
  }
  copyFileSync(`/usr/lib/x86_64-linux-gnu/${LOADER}`, `${LAUNCH}/${LOADER}`);
  chmodSync(`${LAUNCH}/${LOADER}`, 0o755);
  for (const box of ["program", "command"] as const) writeFileSync(`${GUARD}/${box}.bpf`, guard(box));
  writeFileSync(DOOR, `table inet door {\n  chain out {\n    type filter hook output priority 0;\n    oifname "lo" meta skuid ${NOBODY} reject\n  }\n}\n`);

  /** A box's root: mount points and links, and nothing else. Root's, so no box changes it. */
  const skeleton = (root: string, box: "program" | "command", resolvers: string[]) => {
    for (const dir of ["usr", "etc", "proc", "sys", "dev/pts", "dev/shm", "run", "tmp", "home", HOME_IN_BOX, PROGRAM_IN_BOX, OUTPUT_IN_BOX]) folder(join(root, dir), 0o755);
    for (const dir of ["bin", "lib", "sbin"]) symlinkSync(`usr/${dir}`, join(root, dir));
    for (const device of ["null", "zero", "full", "random", "urandom", "tty"]) writeFileSync(join(root, "dev", device), "");
    symlinkSync("pts/ptmx", join(root, "dev/ptmx"));
    symlinkSync("/proc/self/fd", join(root, "dev/fd"));
    ["stdin", "stdout", "stderr"].forEach((name, fd) => symlinkSync(`/proc/self/fd/${fd}`, join(root, "dev", name)));
    writeFileSync(join(root, "run/resolv.conf"), resolvers.map((server) => `nameserver ${server}\n`).join(""));
    if (box === "command") {
      folder(join(root, TOOLS_IN_BOX), 0o755);
      return symlinkSync("usr/lib64", join(root, "lib64"));
    }
    // Where every program looks for its loader leads to the launch folder: there only while a program starts.
    folder(join(root, "lib64"), 0o755);
    symlinkSync(`/launch/${LOADER}`, join(root, "lib64", LOADER));
    for (const dir of ["launch", "run/doors"]) folder(join(root, dir), 0o755);
  };

  /** Starts a box's first process, and resolves with it once the box stands. */
  const keeper = async (group: string, root: string, mounts: (string | number)[][]): Promise<First> => {
    const keeper = Bun.spawn(
      [
        STARTER,
        spec(
          ["cgroup", group],
          ["unshare", "mpni"],
          ["fork", "pid"],
          ...mounts,
          ...["null", "zero", "full", "random", "urandom", "tty"].flatMap((device) => bind(`/dev/${device}`, `${root}/dev/${device}`, MS.NOSUID | MS.NOEXEC)),
          ["mount", "proc", `${root}/proc`, "proc", DATA_ONLY, ""],
          ["mount", "devpts", `${root}/dev/pts`, "devpts", MS.NOSUID | MS.NOEXEC, "newinstance,ptmxmode=0666,mode=0620"],
          ["mount", "tmpfs", `${root}/dev/shm`, "tmpfs", DATA_ONLY, "mode=1777"],
          ["root", root],
          ["user", NOBODY, NOBODY],
        ),
      ],
      { stdio: ["ignore", "pipe", "pipe"], env: {} },
    );
    let said = "";
    for await (const chunk of keeper.stdout) {
      said += Buffer.from(chunk).toString();
      // The starter says the number and the box's first process "ready", each when it gets to it: in either order.
      const number = /^\d+$/m.exec(said)?.[0];
      if (number && /^ready$/m.test(said) && said.endsWith("\n")) {
        const first = new First(number);
        // Held first, and then still in this box's group: it is the box's, not one that got its number just now.
        if (readFileSync(`${group}/cgroup.procs`, "utf8").split("\n").includes(number)) return first;
        first.close();
        break;
      }
    }
    throw new Error(`a box did not start: ${(await new Response(keeper.stderr).text()).trim()}`);
  };
  /** Runs one of the machine's tools on a box's network. */
  const onNetwork = (box: First, argv: string[], input?: string) => run([STARTER, spec(["enter", box.enter, "n"]), ...argv], input);

  const guarded: Pairs["guarded"] = (argv, where) => [
    STARTER,
    spec(...(where.cgroup ? [["cgroup", where.cgroup]] : []), ["seccomp", `${GUARD}/command.bpf`], ["user", BOX_USER.uid, BOX_USER.gid], ["cwd", where.cwd]),
    ...argv,
  ];

  const make = async (order: Make): Promise<Pair> => {
    const { agent, program } = order;
    if (!ID.test(agent)) throw new Error(`not an agent's id: ${agent}`);
    if (made.has(agent)) throw new Error(`agent ${agent} has its boxes already`);
    if (![program.start, ...program.keeps, ...program.shares].every(inside)) throw new Error(`program ${program.name}: a file outside its folder`);
    if (!program.own.every((path) => path.startsWith("/tmp/") && inside(path.slice(5)))) throw new Error(`program ${program.name}: its own folders lie in /tmp`);
    const work = order.work ?? workInBox(agent);
    if (!WORK.test(work)) throw new Error(`agent ${agent}: its folder shows at ${HOME_IN_BOX}/<folder>/<name>`);
    let number = 1;
    while (numbers.has(number)) number++;
    numbers.add(number);

    const group = `${GROUPS}/${agent}`;
    const disk = `${DISKS}/${agent}.disk`;
    const mount = `${MOUNTS}/${agent}`;
    const own = `${PAIRS}/${agent}`;
    const cable = `vb${number}`;
    // The cable's four addresses: the machine's is the second, the box's the third.
    const net = 0x0aff0000 + number * 4;
    const address = (value: number) => [value >>> 24, (value >> 16) & 255, (value >> 8) & 255, value & 255].join(".");
    let captured = false;
    const network: Pair["command"]["network"] = {
      address: address(net + 1),
      resolvers: `${own}/command/run/resolv.conf`,
      capture: (on) => {
        if (on !== captured) capture(cable, network.address, on);
        captured = on;
      },
    };
    const files: Files = {
      layer: `${mount}/layer`,
      dir: `${mount}/folder`,
      work: `${mount}/folder/work`,
      state: `${mount}/folder/state`,
      home: `${mount}/folder/home`,
      output: `${mount}/folder/output`,
      private: `${mount}/private`,
      tmp: `${mount}/folder/tmp`,
    };
    const doors: Pair["doors"] = { model: `${own}/model`, commands: `${own}/doors/commands`, upstream: `${own}/upstream`, ...(program.serves ? { served: `${own}/served` } : {}) };
    const firsts: First[] = [];
    let device = "";
    let ended: Promise<void> | undefined;
    let emptied = order.emptied;
    let web: Awaited<ReturnType<typeof serveWeb>> | undefined;

    const clear = async () => {
      web?.close();
      web = undefined;
      // Everything of the agent that runs is in its group: the boxes' first processes too, and a box ends with its.
      if (existsSync(group)) {
        writeFileSync(`${group}/cgroup.kill`, "1");
        await until(() => !populated(group), `processes of agent ${agent}`);
        ungroup(group);
      }
      // Whatever was to enter its boxes joins its group first: it has ended, or finds no group to join. Only a start
      // held up until this agent's next pair has made the group again could still join it.
      for (const first of firsts) first.close();
      // The command box's cable goes with its network, a moment after its last process.
      await until(() => !existsSync(`/sys/class/net/${cable}`), `the cable of agent ${agent}`);
      // The next box on a cable of this number isn't let in anywhere this one was.
      network.capture(false);
      await emptied?.();
      emptied = undefined;
      if (device) {
        disks.unmount(mount);
        if (readFileSync("/proc/mounts", "utf8").includes(` ${mount} `)) await tool("umount", mount);
        await tool("losetup", "-d", device);
        device = "";
      }
      for (const path of [disk, mount, own]) await rm(path, { recursive: true, force: true });
      numbers.delete(number);
      made.delete(agent);
    };

    // A caller can give up on the answer, but the machine must finish. The agent's turn (./agents.ts)
    // stays held so a late cleanup can never remove a newer pair of the same name.
    const finish = async () => {
      for (let delay = 50; ; delay = Math.min(delay * 2, 1000)) {
        try {
          return await clear();
        } catch (error) {
          if (delay === 50) console.warn(`retrying cleanup of ${agent}: ${error}`);
          await Bun.sleep(delay);
        }
      }
    };

    try {
      // The disk: a file as big as the agent may fill, which takes room only as it is filled.
      await writeFile(disk, "", { mode: 0o600 });
      await truncate(disk, order.diskGb * 2 ** 30);
      await tool("mkfs.ext4", "-q", "-F", "-m", "1", "-O", "^has_journal", "-E", "lazy_itable_init=1,nodiscard", disk);
      folder(mount, 0o700);
      device = await tool("losetup", "--find", "--show", "--direct-io=on", disk);
      await mountDisk(device, mount);
      disks.mount(mount, disk, device);
      rmSync(`${mount}/lost+found`, { recursive: true, force: true });
      folder(mount, 0o700);
      for (const dir of [files.layer, files.dir]) folder(dir, 0o755);
      folder(files.private, 0o700, BOX_USER);
      await order.fill?.(files);
      // Files move between these in one step, so all of them are where `fill` mounted something.
      folder(files.tmp, 0o1777);
      for (const dir of [files.work, files.home]) if (!existsSync(dir)) folder(dir, 0o755, BOX_USER);
      if (!existsSync(files.output)) folder(files.output, 0o755);
      if (!existsSync(files.state)) folder(files.state, 0o700);

      // Mount points that lie in the agent's own folders: its working folder below each home, the program's
      // shared folders in the command box's home, and the program's own places in the shared /tmp.
      // Every folder on the way to one is the box's user's as well, so a program makes its other folders beside it.
      for (const home of [files.private, files.home]) {
        for (const below of [work.slice(HOME_IN_BOX.length + 1), ...program.shares]) {
          for (let at = join(home, below); at !== home; at = dirname(at)) folder(at, 0o755, BOX_USER);
        }
      }
      program.own.forEach((path, i) => {
        folder(join(files.tmp, path.slice(5)), 0o755, BOX_USER);
        folder(`${mount}/own/${i}`, 0o700, BOX_USER);
      });

      folder(group, 0o755);
      writeFileSync(`${group}/cgroup.subtree_control`, "+memory +pids +cpu");
      const limit = (dir: string, limits: { memoryMb: number; processes: number; cpus?: number }) => {
        folder(dir, 0o755);
        writeFileSync(`${dir}/memory.max`, String(limits.memoryMb * 2 ** 20));
        writeFileSync(`${dir}/pids.max`, String(limits.processes));
        if (limits.cpus) writeFileSync(`${dir}/cpu.max`, `${Math.round(limits.cpus * 100_000)} 100000`);
      };
      limit(`${group}/keep`, { memoryMb: 64, processes: 64 });
      limit(`${group}/program`, program);
      // A program that runs out of memory ends whole, not one process of it at the kernel's choice.
      writeFileSync(`${group}/program/memory.oom.group`, "1");
      limit(`${group}/command`, order.limits);
      writeFileSync(`${group}/command/cgroup.subtree_control`, "+memory +pids");
      folder(`${group}/command/own`, 0o755);

      folder(own, 0o700);
      folder(`${own}/doors`, 0o755);
      skeleton(`${own}/program`, "program", []);
      skeleton(`${own}/command`, "command", machine.dns);
      const shared = (root: string, flags: number) => [
        ...bind("/etc", `${root}/etc`, READ),
        ...bind(files.tmp, `${root}/tmp`, flags),
        ...bind(files.output, `${root}${OUTPUT_IN_BOX}`, READ),
      ];
      const programBox = await keeper(`${group}/keep`, `${own}/program`, [
        ...bind("/usr", `${own}/program/usr`, READ),
        ...BINS.flatMap((bin) => bind(`${FORWARD}${bin}`, `${own}/program${bin}`, READ)),
        ...shared(`${own}/program`, DATA_ONLY),
        ...bind(files.private, `${own}/program${HOME_IN_BOX}`, DATA_ONLY),
        ...bind(files.work, `${own}/program${work}`, DATA_ONLY),
        ...program.own.flatMap((path, i) => bind(`${mount}/own/${i}`, `${own}/program${path}`, DATA_ONLY)),
        ...bind(`${own}/doors`, `${own}/program/run/doors`, READ),
      ]);
      firsts.push(programBox);
      const commandBox = await keeper(`${group}/keep`, `${own}/command`, [
        ...bind("/usr", `${own}/command/usr`, READ),
        ...shared(`${own}/command`, PLAIN),
        ...bind(program.files, `${own}/command${PROGRAM_IN_BOX}`, READ),
        ...bind(TOOLS, `${own}/command${TOOLS_IN_BOX}`, READ),
        ...bind(files.home, `${own}/command${HOME_IN_BOX}`, PLAIN),
        ...bind(files.work, `${own}/command${work}`, PLAIN),
        ...program.shares.flatMap((share) => bind(join(files.private, share), `${own}/command${HOME_IN_BOX}/${share}`, READ)),
        ...program.own.flatMap((path) => bind(EMPTY, `${own}/command${path}`, READ)),
      ]);
      firsts.push(commandBox);

      // The program box's only network: its own loopback, where the model door listens and passes every
      // connection, unread, to the socket the driver serves.
      onNetwork(programBox, [`${TOOL}/ip`, "link", "set", "lo", "up"]);
      Bun.spawn(
        [
          STARTER,
          spec(["cgroup", `${group}/keep`], ["seccomp", `${GUARD}/command.bpf`], ["enter", programBox.enter, "n"]),
          ...[`${TOOL}/socat`, `TCP-LISTEN:${MODEL_PORT},bind=127.0.0.1,reuseaddr,fork`, `UNIX-CONNECT:${doors.model}`],
        ],
        { stdio: ["ignore", "ignore", "ignore"], env: {} },
      );
      // The other way, for a program that listens itself: a socket of the machine's, beside the pair's other ends
      // and in no box's sight, whose connections go, unread, to the program's port on that same loopback.
      if (program.serves) {
        Bun.spawn(
          [
            STARTER,
            spec(["cgroup", `${group}/keep`], ["seccomp", `${GUARD}/command.bpf`], ["enter", programBox.enter, "n"]),
            ...[`${TOOL}/socat`, `UNIX-LISTEN:${doors.served},fork`, `TCP:127.0.0.1:${program.serves}`],
          ],
          { stdio: ["ignore", "ignore", "ignore"], env: {} },
        );
      }
      // The command box's cable: one end in the machine, the other the box's only way anywhere.
      run([`${TOOL}/ip`, "link", "add", cable, "type", "veth", "peer", "name", "eth0", "netns", commandBox.number]);
      run([`${TOOL}/ip`, "-batch", "-"], `addr add ${address(net + 1)}/30 dev ${cable}\nlink set ${cable} up\n`);
      onNetwork(commandBox, [`${TOOL}/ip`, "-batch", "-"], `link set lo up\naddr add ${address(net + 2)}/30 dev eth0\nlink set eth0 up\nroute add default via ${address(net + 1)}\n`);

      // The web door, for a program that fetches pages itself: on the program box's loopback like the model door,
      // to a socket the machine serves here. Each connection asked for there is made by one process of the
      // machine's on the command box's network, counted as the box's, as a user who is nobody in it: one rule on
      // that network keeps it off the box's own addresses, so all it reaches lies beyond the cable, where the
      // machine's rules for this box judge every packet. It runs no file of the box's.
      if (program.web) {
        onNetwork(commandBox, [`${TOOL}/nft`, "-f", DOOR]);
        web = await serveWeb(`${own}/web`, (host, port) => {
          if (!HOST.test(host) || !(port > 0 && port < 65536)) throw new Error(`not a host and its port: ${host}:${port}`);
          return [
            STARTER,
            spec(["cgroup", `${group}/command/own`], ["seccomp", `${GUARD}/command.bpf`], ["enter", commandBox.enter, "n"], ["user", NOBODY, NOBODY], ["cwd", "/"]),
            ...[`${TOOL}/socat`, "-d", "-d", "-", `TCP4:${host}:${port},connect-timeout=${REACH_S}`],
          ];
        });
        Bun.spawn(
          [
            STARTER,
            spec(["cgroup", `${group}/keep`], ["seccomp", `${GUARD}/command.bpf`], ["enter", programBox.enter, "n"]),
            ...[`${TOOL}/socat`, `TCP-LISTEN:${WEB_PORT},bind=127.0.0.1,reuseaddr,fork`, `UNIX-CONNECT:${own}/web`],
          ],
          { stdio: ["ignore", "ignore", "ignore"], env: {} },
        );
      }

      const box = (cgroup: string) => ({
        cgroup,
        alive: () => populated(cgroup),
        gone: () => until(() => !populated(cgroup), "", Infinity),
        stop: async () => {
          writeFileSync(`${cgroup}/cgroup.kill`, "1");
          await until(() => !populated(cgroup), `processes of agent ${agent}`);
        },
      });
      const start = (where: Where) => {
        disks.active();
        return [...(where.tty ? [["session"]] : []), ["user", BOX_USER.uid, BOX_USER.gid], ["cwd", where.cwd ?? work]];
      };
      const pair: Pair = {
        agent,
        files,
        work,
        owner: BOX_USER,
        doors,
        program: {
          ...box(`${group}/program`),
          command: (args, where = {}) => [
            STARTER,
            spec(
              ["cgroup", `${group}/program`],
              ["seccomp", `${GUARD}/program.bpf`],
              ["tree", LAUNCH],
              ["tree", where.helper?.files ?? program.files],
              ["enter", programBox.enter, "minp"],
              // A copy of the box's mounts for this start alone: the program's files come into it, and go with it.
              ["unshare", "m"],
              ["place", 0, "/launch"],
              ["place", 1, "/launch/program"],
              ["fork", "launch", "/launch/program", PROGRAM_IN_BOX, "/launch"],
              ...start(where),
              ["allow", "/launch"],
              ...program.keeps.map((keep) => ["allow", `/launch/program/${keep}`]),
              ["allow", "/usr/bin/bash"],
            ),
            `${PROGRAM_IN_BOX}/${where.helper?.start ?? program.start}`,
            ...args,
          ],
        },
        command: {
          ...box(`${group}/command`),
          network,
          command: (argv, where = {}) => {
            if (where.cgroup !== undefined && dirname(where.cgroup) !== `${group}/command`) throw new Error(`agent ${agent}: a group outside its command box`);
            return [
              STARTER,
              spec(["cgroup", where.cgroup ?? `${group}/command/own`], ["seccomp", `${GUARD}/command.bpf`], ["enter", commandBox.enter, "minp"], ["fork"], ...start(where)),
              ...argv,
            ];
          },
        },
        stands: () => firsts.every((first) => first.stands),
        end: () => (ended ??= finish()),
      };
      made.set(agent, pair);
      return pair;
    } catch (error) {
      await finish();
      throw error;
    }
  };

  return { disks, make, guarded, get: (agent) => made.get(agent), all: () => [...made.values()] };
}
