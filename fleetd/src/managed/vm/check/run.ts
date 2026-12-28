// The walls check, from outside: starts a real machine from the built image with ./inside.ts as its program,
// prints what each wall's test found, then holds the machine itself against what ../hypervisor.ts promises:
// memory that grows and shrinks and is only reported as given back once it is, freezing, and an end that leaves
// nothing. With `--two` a second machine runs the same beside it, as a second workspace would.
//
//   bun src/managed/vm/check/run.ts <folder of the built image> [--two]
//
// Before that, ./stream.ts is the machine's program: the machine's end of the stream to our service, checked from
// inside and then once more from here, through the machine's real port.
//
// It needs /dev/kvm. A coding program's own check is one more file like ./inside.ts, named in ENTRIES.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { codeDisk } from "../code.ts";
import { LINK_PORT, STATUS_PORT, vms, type Status, type Stream } from "../hypervisor.ts";
import { joined } from "./joined.ts";
import { service } from "./service.ts";
import { CHECK_PORT, type Result } from "./walls.ts";

const STREAM = join(import.meta.dir, "stream.ts");
const AGENT = join(import.meta.dir, "agent.ts");
const ENTRIES = [STREAM, AGENT, join(import.meta.dir, "inside.ts")];
const MOST_MS = Number(process.env.MOST_MS ?? 240_000);

const image = process.argv[2];
if (!image) throw new Error("usage: run.ts <folder of the built image> [--two]");
const dir = mkdtempSync(join(tmpdir(), "walls-"));
// fleetd's own tools, as a machine's command boxes get them: this commit's.
const tools = join(dir, "tools");
await codeDisk(join(import.meta.dir, "../../../main.ts"), tools);
const all = vms({ dir: join(dir, "vms") });
const failed: string[] = [];
const say = (ok: boolean, name: string, why?: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${why ? `\n       ${why}` : ""}`);
  if (!ok) failed.push(name);
};
const wall = (name: string, test: () => Promise<void>) => test().then(() => say(true, name), (error: Error) => say(false, name, error.message));
const must = (holds: unknown, what: string) => {
  if (!holds) throw new Error(what);
};
const within = async (ms: number, what: string, done: () => Promise<boolean>) => {
  for (const end = Date.now() + ms; !(await done()); await Bun.sleep(100)) must(Date.now() < end, `not within ${ms} ms: ${what}`);
};
const late = <T>(ms: number, promise: Promise<T>): Promise<T | "late"> => Promise.race([promise, Bun.sleep(ms).then(() => "late" as const)]);

/** What the machine itself says it holds, not what was asked of it. */
const status = async (name: string): Promise<Status> => {
  const stream = await all.connect(name, STATUS_PORT);
  let text = "";
  for await (const chunk of stream) text += Buffer.from(chunk).toString();
  return JSON.parse(text) as Status;
};
const start = async (name: string, code: string, hypervisor = join(image, "cloud-hypervisor")) => {
  const dataDisk = join(dir, `${name}.disk`);
  writeFileSync(dataDisk, "");
  truncateSync(dataDisk, 4 * 2 ** 30);
  await all.start({ name, hypervisor, kernel: join(image, "vmlinux"), rootImage: join(image, "root.squashfs"), code, tools, dataDisk, memoryMb: 1024, maxMemoryMb: 2000, cpus: 2 });
};

/** Runs one program's walls in a machine of its own, and leaves the machine running. */
async function machine(name: string, entry: string): Promise<void> {
  const code = join(dir, `${name}.code`);
  await codeDisk(entry, code);
  const began = performance.now();
  await start(name, code);
  const ready = Math.round(performance.now() - began);
  const holds = Number(/^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${readFileSync(join(dir, "vms", name, "pid"), "utf8")}/status`, "utf8"))?.[1]) >> 10;
  console.log(`machine ${name}: ready ${ready} ms after its start, and its hypervisor holds ${holds} MB`);
  const stream = await reach(name, CHECK_PORT);
  let text = "";
  for await (const chunk of stream) {
    text += Buffer.from(chunk).toString();
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
      const result = JSON.parse(text.slice(0, end)) as Result;
      text = text.slice(end + 1);
      if (result.name === "") return stream.close();
      say(result.ok, `${name}: ${result.name}`, result.why);
    }
  }
  throw new Error(`machine ${name} ended before its check did`);
}

/** A port of a machine that is starting: tried until something listens there. */
async function reach(name: string, port: number): Promise<Stream> {
  for (const end = Date.now() + 30_000; ; await Bun.sleep(50)) {
    const stream = await all.connect(name, port).catch((error: Error) => error);
    if (!(stream instanceof Error)) return stream;
    if (Date.now() > end) throw stream;
  }
}

/** The machine's stream as the server below passes it on: its bytes to the machine's port, and back. */
async function streamTo(name: string): Promise<Duplex> {
  const port = await reach(name, LINK_PORT);
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      port.write(chunk).then(() => done(), done);
    },
    destroy(error, done) {
      port.close();
      done(error);
    },
  });
  void (async () => {
    for await (const chunk of port) stream.push(Buffer.from(chunk));
    stream.push(null);
  })().catch(() => stream.destroy());
  return stream;
}

/** An agent made, spoken to and ended through the machine's real port. */
async function overPort(name: string): Promise<void> {
  const s = service(await streamTo(name));
  const h = { agent: "h", make: 1 };
  const much = "y".repeat(300_000);
  const all_ = (async () => {
    must(JSON.stringify(await s.ask({ ask: "pairs" })) === "[]", "it has pairs before any was made");
    await s.ask({ ask: "make", ...h, program: "stand-in", disk: "d" });
    must((await s.talk({ ...h, to: "session" }, much)) === `h/1/session\n${much}`, "300,000 bytes didn't come back whole");
    await s.ask({ ask: "end", ...h });
    must(JSON.stringify(await s.ask({ ask: "pairs" })) === "[]", "a pair is left");
  })();
  const ran = await late(60_000, all_.then(() => "done" as const));
  s.cut();
  must(ran === "done", "not done in time");
}

// A machine that didn't start left its last words in the error; one that did still has its log.
const console_ = (name: string) => (existsSync(join(dir, "vms", name, "console")) ? readFileSync(join(dir, "vms", name, "console"), "utf8").trim().split("\n").slice(-30).join("\n") : "");
const names = process.argv.includes("--two") ? ["one", "two"] : ["one"];
try {
  for (const entry of ENTRIES) {
    // The whole agent is driven from here, while its machine tells what only it can see.
    const agent = (name: string) => wall(`${name}: one agent reads, edits, runs a command, asks the model and ends, all over the stream`, async () => joined(await streamTo(name)));
    const ran = await late(MOST_MS, Promise.all(names.flatMap((name) => [machine(name, entry), ...(entry === AGENT ? [agent(name)] : [])])).then(() => "done", (error: Error) => error));
    if (ran !== "done") say(false, `the check in a machine: ${entry}`, `${typeof ran === "string" ? "not done in time" : ran.message}\n${names.map(console_).join("\n")}`);
    else if (entry === STREAM) for (const name of names) await wall(`${name}: the stream reaches the machine through its real port`, () => overPort(name));
    if (entry !== ENTRIES.at(-1)) await Promise.all(names.map((name) => all.stop(name)));
  }
  const [one, two] = names as [string, string?];

  await wall("a machine's memory grows when asked", async () => {
    await within(10_000, "the 1024 MB it started with", async () => (await status(one)).memoryMb === 1024);
    // Between two of the hypervisor's blocks is the lower one, and the same size asked again is done already.
    await all.resize(one, 1537);
    await all.resize(one, 1536);
    must((await all.memoryMb(one)) === 1536, "more memory counts from the moment it is asked for");
    await within(10_000, "the machine has 1536 MB", async () => (await status(one)).memoryMb === 1536);
  });
  await wall("a machine's memory shrinks, and counts as given back only once the machine gave it back", async () => {
    await all.resize(one, 512);
    await within(30_000, "the machine has 512 MB", async () => {
      const [said, has] = [await all.memoryMb(one), (await status(one)).memoryMb];
      must(said >= has, `reported ${said} MB while the machine held ${has}`);
      return said === 512 && has === 512;
    });
  });
  await wall("a frozen machine runs nothing, holds what it held, and goes on when let", async () => {
    await all.pause(one);
    must((await late(500, status(one).catch(() => "late" as const))) === "late", "it answered while frozen");
    must(JSON.stringify(await all.list()) === JSON.stringify(names.map((name) => ({ name, paused: name === one }))), `the list: ${JSON.stringify(await all.list())}`);
    must((await all.memoryMb(one)) === 512, "its memory while frozen");
    await all.resume(one);
    must((await late(5000, status(one))) !== "late", "it doesn't answer after it was let go on");
  });
  await wall("a machine whose program fails is ended, with its last words, and leaves nothing", async () => {
    const bad = join(dir, "bad.code");
    writeFileSync(bad, `throw new Error("this program can't start");\n`.padEnd(512, "\n"));
    const why = await start("bad", bad).then(() => "it started", (error: Error) => error.message);
    must(why.includes("this program can't start"), why);
    must(!existsSync(join(dir, "vms", "bad")), "its folder is still there");
  });
  await wall("a machine whose hypervisor is slow to show itself starts all the same", async () => {
    // For half a second nothing of the new process names its machine, as with any process for a moment after its start.
    const slow = join(dir, "slow");
    const then = `sleep 0.5; mapfile -d "" -t words < "$1"; exec "$2" "\${words[@]}"`;
    writeFileSync(slow, `#!/bin/bash\nprintf '%s\\0' "$@" > "$0.words"\nexec bash -c '${then}' bash "$0.words" '${join(image, "cloud-hypervisor")}'\n`, { mode: 0o755 });
    await start("slow", join(dir, `${one}.code`), slow);
    must((await status("slow")).ready, "it doesn't answer");
    await all.stop("slow");
  });
  await wall("a machine that can't be given its memory is ended, and leaves nothing", async () => {
    // This hypervisor is started without the part of its memory that can grow, so the first resize is refused.
    const fixed = join(dir, "fixed");
    writeFileSync(fixed, `#!/bin/bash\nexec '${join(image, "cloud-hypervisor")}' "\${@/#size=*,hotplug_method=*/size=256M}"\n`, { mode: 0o755 });
    const why = await start("fixed", join(dir, `${one}.code`), fixed).then(() => "it started", (error: Error) => error.message);
    must(why !== "it started" && !why.includes("did not get ready"), why);
    must(!existsSync(join(dir, "vms", "fixed")), "its folder is still there");
    must(!(await all.list()).some(({ name }) => name === "fixed"), "it is still listed");
  });
  await wall("a machine's end leaves nothing, and ending it again or one that never was is fine", async () => {
    const pid = readFileSync(join(dir, "vms", one, "pid"), "utf8");
    await all.stop(one);
    must(!existsSync(join(dir, "vms", one)), "its folder is still there");
    // Nothing of its hypervisor runs any more, so its disk is free for the next machine at once: no thread is left
    // but, at most, its first one, over and waiting to be asked after.
    const left = existsSync(`/proc/${pid}/task`) ? readdirSync(`/proc/${pid}/task`).map((thread) => {
      try {
        return readFileSync(`/proc/${pid}/task/${thread}/stat`, "utf8").split(" ").slice(1, 3).join(" ");
      } catch {
        return "";
      }
    }).filter(Boolean) : [];
    must(left.length === 0 || (left.length === 1 && /\) [ZX]$/.test(left[0]!)), `of its hypervisor still runs: ${left.join(", ")}`);
    await Promise.all([all.stop(one), all.stop(one), all.stop("never")]);
    must(JSON.stringify(await all.list()) === JSON.stringify(two ? [{ name: two, paused: false }] : []), `the list: ${JSON.stringify(await all.list())}`);
  });
  if (two) {
    await wall("the machine beside it goes on", async () => {
      must((await status(two)).ready, "it doesn't answer");
    });
  }
} finally {
  await Promise.all([...names, "bad", "slow", "fixed"].map((name) => all.stop(name)));
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed.length ? `${failed.length} failed` : "every wall held");
process.exit(failed.length ? 1 : 0);
