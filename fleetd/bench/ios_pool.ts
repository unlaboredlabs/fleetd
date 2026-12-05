// The agents' Mac's warm pool of iOS simulators measured on the Mac, with real simctl, in device sets of the bench's
// own (the node's sets, its golden and its agents' simulators are never touched but for one read: a copy of the golden).
// Prints one JSON line per measure, in seconds:
//
//   mac run -- 'cd fleetd && BUN_BE_BUN=1 ~/.fleetd/bin/fleetd bench/ios_pool.ts [--device "iPhone Duo"] [--takes 3]'
//
// - fresh: a simulator of the kind made from nothing and booted, as a `mac sim start --device` was before the pool
//   kept templates (its first boot builds its data).
// - template: the pool making the kind's template (created, booted, settled, shut down), once per kind.
// - refill: a clone of the template booted warm, behind each take.
// - take: a start that finds one warm: what an agent's `mac sim start` waits for beyond the call itself.
// - cold: a start that finds none warm but a template: a clone booted for it.
// The XCTest runner the pool starts in each warm clone isn't measured here (the bench has no agent-device of its own).
// Stops when macOS reports memory pressure, and deletes everything it made.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Demand } from "../src/node/device/ios/demand.ts";
import { type Golden, Pool, Templates } from "../src/node/device/ios/pool.ts";
import { Simctl } from "../src/node/device/ios/simctl.ts";
import { memPressure, PRESSURE_SHED } from "../src/node/device/ios/sims.ts";

const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1]!;
};
const device = arg("--device", "iPhone Duo");
const takes = Number(arg("--takes", "3"));
const nodeHome = arg("--node-home", join(homedir(), ".fleetd/node"));
const dir = join(process.env.FLEETD_MAC_DIR ?? process.env.TMPDIR ?? "/tmp", "ios-pool-bench");
rmSync(dir, { recursive: true, force: true });
for (const d of ["set", "clones", "home"]) mkdirSync(join(dir, d), { recursive: true });

const say = (what: string, secs: number, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ what, device, secs: Math.round(secs * 100) / 100, ...extra }));
const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
  const started = performance.now();
  const out = await fn();
  return [out, (performance.now() - started) / 1000];
};
const pressured = () => memPressure() >= PRESSURE_SHED;
const until = async (what: () => boolean) => {
  while (!what()) {
    if (pressured()) throw new Error("the Mac's memory is under pressure: stopped");
    await Bun.sleep(100);
  }
};

const nodeGolden = JSON.parse(readFileSync(join(nodeHome, "device/ios/golden.json"), "utf8")) as Golden;
const nodeSet = new Simctl(join(nodeHome, "device/ios/set"));
const set = new Simctl(join(dir, "set"));
const clones = new Simctl(join(dir, "clones"));
// The bench's own golden: a copy of the node's, which is shut down (simctl clones only a simulator that is).
const golden: Golden = { ...nodeGolden, udid: await nodeSet.cloneDevice(nodeGolden.udid, "bench-golden", set.set) };
const pool = new Pool(set, clones, join(dir, "home"), golden, 1, async () => {}, () => !pressured(), new Demand(undefined), new Templates(undefined));
try {
  const kind = await pool.kindOf(device);

  const [fresh, freshSecs] = await timed(async () => {
    const udid = await clones.create("bench-fresh", kind.deviceType, kind.runtime);
    await clones.boot(udid, 300_000);
    return udid;
  });
  say("fresh", freshSecs);
  await clones.shutdown(fresh);
  await clones.delete(fresh);

  pool.demand.record(kind, Date.now());
  const [, templateSecs] = await timed(async () => {
    pool.refill();
    await until(() => pool.warm() === 1);
  });
  say("template+refill", templateSecs);

  for (let i = 0; i < takes; i++) {
    const [taken, takeSecs] = await timed(async () => pool.take(kind));
    if (!taken || !("lent" in taken)) throw new Error("none warm");
    say("take", takeSecs);
    const [, refillSecs] = await timed(() => until(() => pool.warm() === 1));
    await taken.lent.discard();
    say("refill", refillSecs);
  }

  await pool.drain();
  const [cold, coldSecs] = await timed(() => pool.make(kind));
  say("cold", coldSecs);
  await cold.discard();
} finally {
  await pool.drain();
  for (const s of [set, clones]) {
    for (const d of await s.devices().catch(() => [])) {
      await s.shutdown(d.udid).catch(() => {});
      await s.delete(d.udid).catch(() => {});
    }
  }
  rmSync(dir, { recursive: true, force: true });
}
