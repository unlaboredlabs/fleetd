// A workspace machine's program: what runs in it from its start. It sets the machine up (./machine.ts), takes the
// stream from our service (./link.ts), and stands the real things at the ends of each agent's pair of boxes: the
// coding program's driver (../../driver), the command box's helper (../../hands) and the agent's folder of its
// repository (../../repo). It is the one place that knows all of them; none of them knows another.
//
// For each pair, in this order: the program's own files are fetched if the machine hasn't them, the agent's disk is
// made, its folder filled from the repository, the boxes made around it, and the helper opened on it. The program
// itself starts when the service first opens the pair's `session`, with what it then says to start. A link to the
// driver that came before that waits for it.
//
// Nothing here is in a box, and nothing a box says chooses where a channel of its leads: ./agents.ts names the pair.
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmdirSync, statfsSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { Masker } from "../../../node/mask.ts";
import { maskTranscript } from "../../../node/sessions/scrub.ts";
import { HOME, keepsHome, TMP } from "../../../shared/managed/files.ts";
import type { Begin, Begun, Make, Program as Start, Ran, Run, Secret } from "../../../shared/managed/machine.ts";
import { maskKeyShapes } from "../../../shared/session_copy.ts";
import { ProgramHost, programs } from "../../driver/index.ts";
import { type Options, Place } from "../../hands/place.ts";
import { wallOf } from "../../driver/wall.ts";
import { ensureProgram } from "../../programs.ts";
import { Repos } from "../../repo/repos.ts";
import { LINK_PORT } from "../hypervisor.ts";
import { BOX_ENV, HOME_IN_BOX, MODEL_URL, OUTPUT_IN_BOX, type Pair, type Program } from "../pair.ts";
import { agents, type Plan, type Room } from "./agents.ts";
import { ADMIT, capacity, diskFull } from "./disk.ts";
import { serveCommands } from "./door.ts";
import { ends, firstLine, link, linked, type Link } from "./link.ts";
import { DATA, boot, listen } from "./machine.ts";
import { pairs } from "./pairs.ts";
import { tailnet } from "./tailnet.ts";

/** A coding program: its box (../pair.ts) and how it is driven. */
export type Row = Program & { prepare: (typeof programs)["claude"]["prepare"] };
export type Table = {
  programs: Record<string, Row>;
  /** Has the machine hold the program's own files. */
  ensure(name: string): Promise<void>;
};

/** A command box's memory unless its making says another, and its processes. */
const COMMAND_MB = 1024;
const COMMAND_PROCESSES = 512;
/** The most of a `guest` command's output that is passed on, and how long it gets unless it says. */
const GUEST_OUTPUT = 16 << 20;
const GUEST_MS = 60_000;
/** How long a program gets to end when its pair does, before its box is ended under it. */
const LAST_MS = 3_000;

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What stands at one pair's ends. */
async function room(make: Make, row: Row, pair: Pair, door: Parameters<Plan["stand"]>[1]): Promise<Room> {
  const { agent } = make;
  let secrets: Secret[] = make.secrets ?? [];
  let requests = new Masker(secrets);
  // As a session's conversation is masked today before it leaves its computer: the values, and what looks like a key.
  const mask = (lines: string): string => {
    const finder = Masker.thorough(secrets);
    return maskTranscript(maskKeyShapes(lines, (text) => finder.finds(text)), secrets);
  };

  // Antigravity keeps protobuf fields. Match UTF-8 bytes in the masker's one-character-per-byte view.
  let binary: Masker | undefined;
  const maskBytes = (bytes: Uint8Array) => {
    binary ??= Masker.thorough(secrets).and(new Masker(secrets.map(([name, value]) => [name, Buffer.from(value).toString("latin1")])));
    return binary.maskBytesInPlace(bytes);
  };

  // The helper: each command in a group of its own below the command box's, started through the box's own door.
  const size = statfsSync(pair.files.work);
  const placeOptions: Options = {
    disk: make.disk,
    base: make.base,
    state: pair.files.state,
    files: [{ path: pair.work, dir: pair.files.work }, { path: TMP, dir: pair.files.tmp }, ...(keepsHome(pair.work) ? [{ path: HOME, dir: pair.files.home }] : [])],
    stays: "holds too much for all of it to go along to the computer, so these stay here, and a command that names one by its full path runs here. They aren't saved, and are gone once you finish",
    // Only empty space makes a file larger than the disk it is on, and sending that takes as long as real bytes.
    fileMost: size.blocks * size.bsize,
    cgroup: pair.command.cgroup,
    owner: pair.owner,
    launch: ({ argv, env, cwd, tty }, leaf) => ({ argv: pair.command.command(argv, { cwd, cgroup: leaf.dir, tty }), env: { ...BOX_ENV, ...env } }),
    output: { path: OUTPUT_IN_BOX, dir: pair.files.output },
    unpack: Bun.main,
  };
  let place = await Place.open(placeOptions);
  let reopening: Promise<Place> | undefined;
  let roomClosed = false;
  const joinHands = (near: Duplex) => {
    const link = linked(near);
    if (!place.closed) return place.join(link);
    reopening ??= (async () => {
      await place.close();
      if (roomClosed) throw new Error("room closed");
      const next = await Place.open(placeOptions);
      if (roomClosed) {
        await next.close();
        throw new Error("room closed");
      }
      return (place = next);
    })().finally(() => {
      reopening = undefined;
    });
    void reopening.then((p) => (near.destroyed || near.readableEnded ? link.close() : p.join(link)), () => link.close());
  };

  // fleetd's own tools in the command box reach the service through this socket: each connection one channel.
  const tools = join(pair.files.home, ".fleetd/node");
  for (const dir of [dirname(tools), tools]) {
    mkdirSync(dir, { mode: 0o755 });
    chownSync(dir, pair.owner.uid, pair.owner.gid);
  }
  const node = createServer((socket) => door("node", socket.on("error", () => {})));
  await new Promise<void>((resolve, reject) => node.once("error", reject).listen(join(tools, "node.sock"), resolve));
  chmodSync(join(tools, "node.sock"), 0o666);

  const network = tailnet(pair.command, (near) => door("tailnet", near));

  // The program: one host at a time, in a folder of the machine's own beside the pair's doors.
  const dir = join(dirname(pair.doors.model), "host");
  mkdirSync(dir, { mode: 0o700 });
  let host: { program: ProgramHost; started: ReturnType<ProgramHost["start"]> } | undefined;
  // The host sends wakes on a private path. A command can replace sockets in its own home.
  const nodeSocket = join(dir, "node.sock");
  const wakes = createServer((socket) => door("node", socket.on("error", () => {})));
  await new Promise<void>((resolve, reject) => wakes.once("error", reject).listen(nodeSocket, resolve));
  const monitor = createServer((socket) => {
    const current = host;
    void firstLine(socket).then(({ line }) => {
      const answer = current?.program.monitor(line) ?? { ok: false, error: "No session for this Monitor." };
      socket.end(`${JSON.stringify(answer)}\n`);
    }).catch(() => socket.destroy());
  });
  const path = join(tools, "monitor.sock");
  await new Promise<void>((resolve, reject) => monitor.once("error", reject).listen(path, resolve));
  chmodSync(path, 0o666);
  /** A link to the driver that came before there was a program to drive. */
  let early: ReturnType<typeof linked> | undefined;
  const start = (given: Start) => {
    if (given.cwd !== pair.work && !given.cwd.startsWith(`${pair.work}/`)) throw new Error(`a program starts in its agent's folder, ${pair.work}`);
    const lacks = wallOf(row.name, given);
    if (lacks.length) throw new Error(`${row.name} isn't started without what its walls were checked with: ${lacks.join("; ")}`);
    const from = { ...given, env: { ...BOX_ENV, ...given.env, HOME: HOME_IN_BOX } };
    const program = new ProgramHost({ start: from, program: row.prepare(from, dir, MODEL_URL), box: pair, dir, nodeSocket, mask, maskBytes, requestMasker: () => requests, serveCommands });
    if (early) program.connect(early);
    early = undefined;
    const mine = { program, started: program.start() };
    host = mine;
    // Once it is over, or never began, the next start is a new program.
    const gone = () => {
      if (host === mine) host = undefined;
    };
    mine.started.then(({ server }) => server.done.then(gone, gone), gone);
  };
  const session = async (near: Duplex) => {
    const say = (line: Begun) => `${JSON.stringify(line)}\n`;
    try {
      const { line, rest } = await firstLine(near);
      const ask = JSON.parse(line) as Begin;
      // Joined: the program was there before this channel asked, so nothing this channel said started it.
      const was = !!host;
      if ("start" in ask && !host) start(ask.start);
      if (!host) return void near.end(say({ none: true }));
      const joined = (await host.started).joined || was;
      const socket = connect(join(dir, "sock"));
      await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
      near.write(say({ joined, host: JSON.parse(readFileSync(join(dir, "host.json"), "utf8")) as unknown }));
      socket.write(rest);
      near.pipe(socket).pipe(near);
      socket.on("error", () => near.destroy());
      near.on("close", () => socket.destroy());
    } catch (error) {
      near.end(say({ error: words(error) }));
    }
  };

  // One command of the service's own in the command box, in a group of its own, so all of it ends with it.
  let calls = 0;
  const guest = async (near: Duplex) => {
    const group = `${pair.command.cgroup}/guest-${++calls}`;
    const end = () => {
      if (existsSync(group)) writeFileSync(`${group}/cgroup.kill`, "1");
    };
    try {
      const { line, rest } = await firstLine(near);
      const ask = JSON.parse(line) as Run;
      if (!Array.isArray(ask.argv) || !ask.argv.length || ask.argv.some((word) => typeof word !== "string")) throw new Error("argv: the command's words");
      mkdirSync(group);
      near.on("close", end);
      const child = Bun.spawn(pair.command.command(ask.argv, { cwd: ask.cwd, cgroup: group }), { env: { ...BOX_ENV, ...ask.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const ran: Ran = { code: null, err: "" };
      const timer = setTimeout(() => {
        ran.timedOut = true;
        end();
      }, ask.timeoutMs ?? GUEST_MS);
      // A command may end, or close its input, with input still to come: what it didn't take is dropped.
      let shut = false;
      const feed = (chunk?: Uint8Array) => {
        if (shut) return;
        try {
          const done = chunk ? child.stdin.write(chunk) : child.stdin.end();
          if (done instanceof Promise) done.catch(() => void (shut = true));
        } catch {
          shut = true;
        }
      };
      feed(rest);
      near.on("data", feed).on("end", () => feed()).resume();
      const out: Uint8Array[] = [];
      let size = 0;
      const [err] = await Promise.all([
        new Response(child.stderr).text(),
        (async () => {
          for await (const chunk of child.stdout) {
            if ((size += chunk.length) > GUEST_OUTPUT) {
              ran.cut = true;
              return end();
            }
            out.push(chunk);
          }
        })(),
      ]);
      await child.exited;
      clearTimeout(timer);
      ran.code = child.signalCode ? null : child.exitCode;
      ran.err = err.slice(-2000);
      near.write(`${JSON.stringify(ran)}\n`);
      near.end(Buffer.concat(out));
    } catch (error) {
      near.end(`${JSON.stringify({ code: null, err: words(error) } satisfies Ran)}\n`);
    } finally {
      end();
      // The group goes once the kernel has taken its last process.
      for (let tries = 0; existsSync(group) && tries < 100; tries++) {
        try {
          rmdirSync(group);
        } catch {
          await Bun.sleep(20);
        }
      }
    }
  };

  return {
    open: (to) => {
      const [near, far] = ends();
      if (to === "hands") joinHands(near);
      else if (to === "driver") {
        // The newest link is the one: a driver takes it in place of the one before.
        early?.close();
        early = undefined;
        if (host) host.program.connect(linked(near));
        else early = linked(near);
      } else if (to === "session") void session(near).catch(() => near.destroy());
      else void guest(near).catch(() => near.destroy());
      return far;
    },
    secrets(values) {
      secrets = values;
      requests = new Masker(values);
      binary = undefined;
    },
    tailnet: network.set,
    joined: network.joined,
    close: async () => {
      roomClosed = true;
      node.close();
      wakes.close();
      monitor.close();
      await network.set(null).catch(() => {});
      early?.close();
      const last = host;
      host = undefined;
      // One that still waits for its driver's link has started nothing, and no link can come to it any more: it isn't
      // waited for.
      const over = last?.started.then(({ server }) => (server.stop(), server.done.catch(() => {})), () => {});
      await Promise.race([over, Bun.sleep(LAST_MS)]);
      await reopening?.catch(() => {});
      await place.close();
    },
  };
}

/** Sets the machine up and serves our service until the machine ends. */
export async function main(table: Table): Promise<void> {
  const all = pairs(await boot());
  // Git fetches into the shared copies as the boxes' user, behind a command box's guard, in no box.
  const repos = await Repos.open({
    dir: `${DATA}/repos`,
    owner: { uid: 1000, gid: 1000 },
    keep: ADMIT,
    pending: () => all.disks.pending,
    otherAgents: () => all.disks.count > 1,
    guard: (argv, cwd) => all.guarded(argv, { cwd }),
  });
  const { diskGb, admit, space } = capacity(repos, all.disks);
  const plan = async (make: Make): Promise<Plan> => {
    const row = table.programs[make.program];
    if (!row) throw new Error(`no program is named ${make.program}`);
    await admit();
    await table.ensure(make.program);
    await admit();
    const { folder } = make;
    return {
      program: row,
      limits: { memoryMb: make.memoryMb ?? COMMAND_MB, processes: COMMAND_PROCESSES },
      diskGb,
      fill: folder && (async (files) => {
        const got = await repos.folder({ ...folder, agent: make.agent, dir: files.dir, layer: files.layer });
        if (!got.ok) throw Object.assign(new Error(got.text), { why: got.why });
      }),
      emptied: () => repos.end(make.agent),
      stand: (pair, door) => room(make, row, pair, door),
    };
  };
  const asked = agents(all, plan, (pair, to, near) => line.door(pair, to, near));
  const line: Link = link({
    ...asked,
    space,
    async make(make) {
      try {
        return await asked.make(make);
      } catch (error) {
        // The disk can fill during setup as well. A failed make has already cleared its partial pair.
        if (!diskFull(error)) throw error;
        await admit();
        throw Object.assign(new Error("This machine's disk filled while starting the agent. Try another machine."), { why: "room" });
      }
    },
  });
  await listen(LINK_PORT, (socket) => line.join(socket.on("error", () => {})));
}

if (import.meta.main) await main({ programs, ensure: (name) => ensureProgram(name as keyof typeof programs) });
