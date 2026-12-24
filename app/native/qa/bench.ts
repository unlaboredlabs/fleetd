// What the native link costs beside today's own hub client, both on the same throwaway workspace at the same time, so
// they get the very same frames. Nothing else should be busy on the machine.
//
//   bun scripts/net-app/hub.ts --history 12000 --projects 24 > rig.json &     (120 days, 100 messages a day)
//   cargo build --release -p link      (in app/native)
//   bun app/native/qa/bench.ts --rig rig.json --bin <fleetd-link> [--rest 20] [--pieces 10000]
//
// On Linux memory is PSS, and what is private of it, once both are at rest; processor time is /proc's schedstat, in ns.
// On a Mac both come from proc_pid_rusage: the footprint Activity Monitor shows, processor time, and wake-ups. The key is
// in its login keychain there, so the run ends by forgetting the workspace, which takes the entry away. Today's client
// runs in plain Node here: what Electron's own main process and the window add is in bench/run.ts, not here.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const flag = (name: string, d = "") => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? d : (process.argv[i + 1] ?? d);
};
interface Rig { hub: string; key: string; control: number }
const rig = JSON.parse(readFileSync(flag("rig"), "utf8").split("\n")[0] ?? "") as Rig;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-bench-"));
const key = join(tmp, "key");
writeFileSync(key, rig.key, { mode: 0o600 });
const show = (what: string, row: Record<string, unknown>) => { process.stdout.write(`${what}: ${JSON.stringify(row)}\n`); };
const round = (n: number, to = 1) => Math.round(n * 10 ** to) / 10 ** to;

/** <libproc.h>, rusage_info_v0: a uuid, then 64-bit counts; its times are in the processor's own ticks. */
const mac = process.platform !== "darwin" ? null : (() => {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  const base = new Uint32Array(2);
  symbols.mach_timebase_info(ptr(base));
  const tick = base[0]! / base[1]! / 1e6;
  return (pid: number) => {
    const all = new BigUint64Array(12);
    if (symbols.proc_pid_rusage(pid, 0, ptr(all)) !== 0) throw new Error(`no counts for ${String(pid)}`);
    const n = (i: number) => Number(all[i]);
    return { ms: (n(2) + n(3)) * tick, woken: n(4) + n(5), footprintMB: round(n(9) / 2 ** 20, 2) };
  };
})();

const start = (cmd: Array<string>) => {
  const child = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" } });
  let said = "";
  const waiting: Array<() => void> = [];
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      said += decoder.decode(chunk);
      for (const w of waiting) w();
    }
  })();
  const until = (word: RegExp) =>
    new Promise<string>((resolve) => {
      const look = () => { const m = word.exec(said); if (m !== null) resolve(m[1] ?? m[0]); };
      waiting.push(look);
      look();
    });
  const read = (file: string) => readFileSync(`/proc/${String(child.pid)}/${file}`, "utf8");
  return {
    child,
    until,
    say: (line: string) => { child.stdin.write(`${line}\n`); child.stdin.flush(); },
    /** All its threads: run time in ms, and how often one was woken. */
    work: () => {
      if (mac !== null) return mac(child.pid);
      let [ms, woken] = [0, 0];
      for (const t of new Bun.Glob("*/schedstat").scanSync({ cwd: `/proc/${String(child.pid)}/task`, onlyFiles: false })) {
        const [ns = 0, , slices = 0] = read(`task/${t}`).split(" ").map(Number);
        ms += ns / 1e6;
        woken += slices;
      }
      return { ms, woken };
    },
    memory: () => {
      if (mac !== null) return { footprintMB: mac(child.pid).footprintMB };
      const all = read("smaps_rollup");
      const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(all)?.[1]);
      return { pssMB: round(kb("Pss") / 1024, 2), privateMB: round((kb("Private_Dirty") + kb("Private_Clean")) / 1024, 2) };
    },
  };
};

const js = join(tmp, "today.mjs");
await Bun.$`bun build ${join(import.meta.dir, "today.ts")} --target=node --outfile ${js}`.quiet();
const dir = join(tmp, "data");
const native = start([flag("bin"), dir, "--quiet"]);
native.say(`key ${rig.hub} ${key}`);
await Bun.sleep(1000);
native.say("open lab-a/p1");
const today = start(["node", js, rig.hub, key, "p1"]);
const both = { native, today };
await Promise.all(Object.values(both).map((c) => c.until(/ready/)));
await Bun.sleep(6000);
for (const [name, c] of Object.entries(both)) show(`connect ${name}`, { cpuMs: round(c.work().ms), ...c.memory() });

const over = async (what: string, run: () => Promise<number>, per?: number) => {
  const from = [native.work(), today.work()];
  const t0 = performance.now();
  const n = await run();
  const s = (performance.now() - t0) / 1000;
  for (const [i, [name, c]] of Object.entries(both).entries()) {
    const [a, b] = [from[i]!, c.work()];
    const row = { seconds: round(s), cpuMs: round(b.ms - a.ms, 2), woken: b.woken - a.woken };
    show(`${what} ${name}`, per === undefined ? row : { ...row, perSecond: Math.round(n / s), cpuMsPer1000: round(((b.ms - a.ms) / n) * per, 2), ...c.memory() });
  }
};
await over("at rest", async () => (await Bun.sleep(Number(flag("rest", "20")) * 1000), 0));
const pieces = Number(flag("pieces", "10000"));
// Today's client asks the hub for a reply's words as they are written; the native link doesn't, as no app shows them.
await over("a reply being written", async () => {
  // In answers of 2,500 pieces: the rig closes a request it hasn't answered in ten seconds.
  for (let n = 0; n < pieces; n += 2500) await fetch(`http://127.0.0.1:${String(rig.control)}/lead?chars=20000&every=1&chunk=8`);
  return pieces;
}, 1000);
today.say("x");
show("a reply being written", { heard: await today.until(/deltas (.*)/) });
await Bun.sleep(3000);
native.child.kill();
today.child.kill();
await native.child.exited;

// The last known list and chat, read before the first frame. Its files are in the system's cache here.
const opens: Array<number> = [];
for (let i = 0; i < 20; i++) {
  const c = start([flag("bin"), dir, "--quiet"]);
  const [n = "0", unit = ""] = (await c.until(/stored in (\S+)/)).split(/(?<=\d)(?=[^\d.])/);
  opens.push(Number(n) * (unit === "ms" ? 1000 : unit === "s" ? 1e6 : 1));
  c.child.kill();
}
opens.sort((a, b) => a - b);
const bytes = [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].reduce((n, f) => n + Bun.file(join(dir, f)).size, 0);
if (mac !== null) {
  const c = start([flag("bin"), dir, "--quiet"]);
  await c.until(/stored in/);
  c.say("forget");
  await Bun.sleep(1500);
  c.child.kill();
}
show("store", { openUsMedian: Math.round(opens[10] ?? 0), openUsWorst: Math.round(opens[19] ?? 0), bytes });
process.exit(0);
