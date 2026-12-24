// What the native link costs beside today's own hub client, both on the same throwaway workspace at the same time, so
// they get the very same frames. Linux only (it reads /proc). Nothing else should be busy on the machine.
//
//   bun scripts/net-app/hub.ts --history 12000 --projects 24 > rig.json &     (120 days, 100 messages a day)
//   cargo build --release -p link      (in app/native)
//   bun app/native/qa/bench.ts --rig rig.json --bin <fleetd-link> [--rest 20] [--pieces 10000]
//
// Memory is PSS, and what is private of it, once both are at rest; processor time is /proc's schedstat, in ns. Today's
// client runs in plain Node here: what Electron's own main process and the window add is in bench/run.ts, not here.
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
      let [ms, woken] = [0, 0];
      for (const t of new Bun.Glob("*/schedstat").scanSync({ cwd: `/proc/${String(child.pid)}/task`, onlyFiles: false })) {
        const [ns = 0, , slices = 0] = read(`task/${t}`).split(" ").map(Number);
        ms += ns / 1e6;
        woken += slices;
      }
      return { ms, woken };
    },
    memory: () => {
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
await over("streaming", async () => {
  // In answers of 2,500 pieces: the rig closes a request it hasn't answered in ten seconds.
  for (let n = 0; n < pieces; n += 2500) await fetch(`http://127.0.0.1:${String(rig.control)}/lead?chars=20000&every=1&chunk=8`);
  return pieces;
}, 1000);
today.say("x");
show("streaming", { heard: await today.until(/deltas (.*)/) });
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
show("store", { openUsMedian: Math.round(opens[10] ?? 0), openUsWorst: Math.round(opens[19] ?? 0), bytes: Number((await Bun.$`du -sb ${dir}`.text()).split("\t")[0]) });
process.exit(0);
