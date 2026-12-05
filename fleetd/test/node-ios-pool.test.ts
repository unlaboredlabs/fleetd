// The agents' Mac's warm pool of iOS simulators: which kinds it keeps booted (by what agents start), the templates it
// clones them from, the wipe between agents, the Mac's budget and its memory. Against a stand-in `xcrun` that keeps
// each simulator as a file: nothing here starts a real simulator, and none of it needs a Mac.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { binDir as androidBin, entry, VERSION } from "../src/node/device/agent_device.ts";
import { Demand, demandPath, gaps, HALF_LIFE, type Kind, kindKey, plan } from "../src/node/device/ios/demand.ts";
import { Simulators } from "../src/node/device/ios/index.ts";
import { cloneHome, type Golden, goldenPath, templatesPath } from "../src/node/device/ios/pool.ts";
import { Simctl } from "../src/node/device/ios/simctl.ts";
import { MacSims } from "../src/node/device/ios/sims.ts";
import { installWrapper, setDir } from "../src/node/device/ios/wrapper.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** Waits for `what`; the bound only keeps a broken pool from hanging the run. */
const until = async (what: () => boolean, why = "the pool") => {
  const deadline = Date.now() + 30_000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`${why} never got there`);
    await Bun.sleep(10);
  }
};

const IPHONE: Kind = {
  deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
  runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
  deviceTypeName: "iPhone 17",
  runtimeName: "iOS 27.2",
  scale: 3,
};
const DUO: Kind = {
  deviceType: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
  runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4",
  deviceTypeName: "iPhone Duo",
  runtimeName: "iOS 27.2",
  scale: 3,
};
const IPAD: Kind = {
  deviceType: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-11-inch-M5",
  runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
  deviceTypeName: "iPad Pro 11-inch (M5)",
  runtimeName: "iOS 27.2",
  scale: 2,
};

// The agents' Mac's runtimes, Dec 2026: the iPhone Duo is on a runtime of its own.
const RUNTIMES = JSON.stringify({
  runtimes: [
    {
      identifier: IPHONE.runtime,
      name: "iOS 27.2",
      version: "27.2",
      isAvailable: true,
      platform: "iOS",
      supportedDeviceTypes: [
        { identifier: IPHONE.deviceType, name: IPHONE.deviceTypeName, productFamily: "iPhone" },
        { identifier: IPAD.deviceType, name: IPAD.deviceTypeName, productFamily: "iPad" },
      ],
    },
    {
      identifier: DUO.runtime,
      name: "iOS 27.2",
      version: "27.2",
      isAvailable: true,
      platform: "iOS",
      supportedDeviceTypes: [{ identifier: DUO.deviceType, name: DUO.deviceTypeName, productFamily: "iPhone" }],
    },
  ],
});

const weigh = (...ws: [Kind, number][]) => ws.map(([kind, weight]) => ({ kind, weight }));
const names = (ks: Kind[]) => ks.map((k) => k.deviceTypeName);

test("the pool keeps warm the kinds agents start: one of each that matters, the rest by weight", () => {
  // Nothing started yet: the golden's plain iPhone in every slot.
  expect(names(plan([], 2, IPHONE))).toEqual(["iPhone 17", "iPhone 17"]);
  expect(plan([], 0, IPHONE)).toEqual([]);
  // The agents' Mac, Nov 27 – Dec 5: 80 of the starts an iPhone Duo, about 20 the plain iPhone.
  expect(names(plan(weigh([DUO, 80], [IPHONE, 20]), 2, IPHONE))).toEqual(["iPhone Duo", "iPhone 17"]);
  expect(names(plan(weigh([DUO, 80], [IPHONE, 20]), 3, IPHONE))).toEqual(["iPhone Duo", "iPhone 17", "iPhone Duo"]);
  expect(names(plan(weigh([DUO, 80], [IPHONE, 20]), 1, IPHONE))).toEqual(["iPhone Duo"]);
  // A kind under MIN_SHARE of the starts gets no slot of its own: the iPad's 4 of 104.
  expect(names(plan(weigh([DUO, 80], [IPHONE, 20], [IPAD, 4]), 3, IPHONE))).toEqual(["iPhone Duo", "iPhone 17", "iPhone Duo"]);
  // Even, they share.
  expect(names(plan(weigh([DUO, 10], [IPHONE, 10]), 4, IPHONE))).toEqual(["iPhone Duo", "iPhone 17", "iPhone Duo", "iPhone 17"]);

  expect(gaps([DUO, IPHONE], [kindKey(IPHONE), kindKey(IPHONE)])).toEqual({ missing: [DUO], surplus: [kindKey(IPHONE)] });
  expect(gaps([DUO, DUO], [kindKey(DUO)])).toEqual({ missing: [DUO], surplus: [] });
});

test("demand weighs recent starts more, and outlives the node", () => {
  const home = tempHome();
  cleanups.push(home.done);
  const now = Date.UTC(2026, 11, 5);
  const demand = new Demand(demandPath(home.dir));
  // A week of iPads, then one Duo start today.
  for (let i = 0; i < 4; i++) demand.record(IPAD, now - 7 * HALF_LIFE);
  demand.record(DUO, now);
  const again = new Demand(demandPath(home.dir));
  const w = again.weights(now);
  expect(names(w.map((x) => x.kind))).toEqual(["iPhone Duo", "iPad Pro 11-inch (M5)"]);
  expect(w[0]!.weight).toBe(1);
  expect(w[1]!.weight).toBeCloseTo(4 / 128);
  // Only the newest starts are kept.
  for (let i = 0; i < 300; i++) again.record(IPHONE, now);
  expect(new Demand(demandPath(home.dir)).weights(now).map((x) => x.kind.deviceTypeName)).toEqual(["iPhone 17"]);
});

/** agent-device's pinned install, its entry a stand-in. */
function fakeAgentDevice(home: string): void {
  mkdirSync(dirname(entry(home)), { recursive: true });
  writeFileSync(entry(home), "");
  mkdirSync(androidBin(home), { recursive: true });
  writeFileSync(join(androidBin(home), "agent-device"), "#!/bin/sh\n");
  writeFileSync(join(dirname(androidBin(home)), "VERSION"), VERSION);
}

const GOLDEN = "60LDE000-0000-0000-0000-000000000000";

function writeGolden(home: string): Golden {
  const xctestrun = join(home, "runner.xctestrun");
  writeFileSync(xctestrun, "");
  const golden: Golden = {
    udid: GOLDEN,
    runtime: IPHONE.runtime,
    runtimeName: IPHONE.runtimeName,
    deviceType: IPHONE.deviceType,
    deviceTypeName: IPHONE.deviceTypeName,
    scale: 3,
    agentDevice: VERSION,
    xctestrun,
  };
  mkdirSync(dirname(goldenPath(home)), { recursive: true });
  writeFileSync(goldenPath(home), JSON.stringify(golden));
  installWrapper(home, xctestrun);
  return golden;
}

/**
 * A stand-in `xcrun simctl --set <set> …`: each simulator a file `<sims>/<set name>/<udid>` holding its state and its
 * device type, every call logged as `<set name> <args>`. The golden is there, shut down, in the node's set.
 */
function standIn(home: string, nodeSet: string, defaultSet: string) {
  const xcrun = join(home, "bin/xcrun");
  const sims = join(home, "sims");
  const log = join(home, "xcrun.log");
  writeFileSync(join(home, "runtimes.json"), RUNTIMES);
  for (const set of [nodeSet, defaultSet]) mkdirSync(join(sims, set.replaceAll("/", "_")), { recursive: true });
  writeFileSync(join(sims, nodeSet.replaceAll("/", "_"), GOLDEN), `Shutdown ${IPHONE.deviceType}\n`);
  mkdirSync(dirname(xcrun), { recursive: true });
  writeFileSync(
    xcrun,
    `#!/bin/sh
set=$(echo "$3" | tr / _)
shift 3
S='${sims}'
echo "$set $@" >> '${log}'
find_dev() { for d in "$S"/*; do [ -e "$d/$1" ] && echo "$d/$1" && return; done; }
case "$1" in
  list) if [ "$2" = runtimes ]; then cat '${join(home, "runtimes.json")}'; else
      printf '{"devices":{"r":['; sep=''
      for f in "$S/$set"/*; do [ -e "$f" ] || continue; set -- $(cat "$f"); printf '%s{"udid":"%s","name":"%s","state":"%s"}' "$sep" "$(basename "$f")" "$3" "$1"; sep=','; done
      printf ']}}\\n'; fi ;;
  create) u=$(tr a-z A-Z < /proc/sys/kernel/random/uuid); echo "Shutdown $3 $2" > "$S/$set/$u"; echo "$u" ;;
  clone) src=$(find_dev "$2"); [ -n "$src" ] || exit 1; to=$set; [ -n "$4" ] && to=$(echo "$4" | tr / _); n=$3
      u=$(tr a-z A-Z < /proc/sys/kernel/random/uuid); set -- $(cat "$src"); echo "Shutdown $2 $n" > "$S/$to/$u"; echo "$u" ;;
  boot) f=$(find_dev "$2"); [ -n "$f" ] || exit 1; set -- $(cat "$f"); echo "Booted $2 $3" > "$f" ;;
  shutdown) f=$(find_dev "$2"); [ -n "$f" ] && { set -- $(cat "$f"); echo "Shutdown $2 $3" > "$f"; } ;;
  delete) f=$(find_dev "$2"); [ -n "$f" ] && rm -f "$f" ;;
esac
exit 0
`,
  );
  chmodSync(xcrun, 0o755);
  const all = () =>
    readdirSync(sims).flatMap((set) =>
      readdirSync(join(sims, set)).flatMap((udid) => {
        let line: string;
        try {
          line = readFileSync(join(sims, set, udid), "utf8");
        } catch {
          // Deleted meanwhile: boots and deletes run at once.
          return [];
        }
        const [state, type] = line.trim().split(" ");
        return [{ set, udid, state: state!, type: type! }];
      }),
    );
  return {
    xcrun,
    log: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    all,
    booted: () => all().filter((d) => d.state === "Booted"),
  };
}

/** Holds the clones' runners while closed, as a real boot takes 30 s: how many wait at once is how many boot at once. */
class Gate {
  private waiting: (() => void)[] = [];
  inFlight = 0;
  most = 0;
  constructor(private open = true) {}
  async pass(): Promise<void> {
    this.inFlight++;
    this.most = Math.max(this.most, this.inFlight);
    if (!this.open) await new Promise<void>((r) => this.waiting.push(r));
    this.inFlight--;
  }
  close(): void {
    this.open = false;
  }
  release(): void {
    this.open = true;
    for (const r of this.waiting.splice(0)) r();
  }
  /** Lets the boot that waited longest through, the gate staying closed for the rest. */
  releaseOne(): void {
    this.waiting.shift()?.();
  }
}

/** The agents' Mac's simulators on a stand-in: `budget` at once, macOS's memory pressure as `pressure` says. */
async function mac(
  opts: { budget?: number; warm?: number; pressure?: () => number; home?: string; gate?: Gate; settle?: (udid: string) => Promise<void> } = {},
) {
  let home = opts.home;
  if (!home) {
    const made = tempHome();
    cleanups.push(made.done);
    home = made.dir;
    fakeAgentDevice(home);
    writeGolden(home);
  }
  const defaultSet = join(home, "default-set");
  const stand = standIn(home, setDir(home), defaultSet);
  const runners: string[] = [];
  const simulators = new Simulators(home, { enabled: true, ...(opts.warm !== undefined ? { warm: opts.warm } : {}) }, {
    simctl: new Simctl(setDir(home), stand.xcrun),
    clones: new Simctl(defaultSet, stand.xcrun),
    // The runner's agent-device home holds what the agent did through it.
    runner: async (_home, lent) => {
      mkdirSync(lent.home, { recursive: true });
      writeFileSync(join(lent.home, "session.json"), "{}");
      runners.push(lent.udid);
      await opts.gate?.pass();
    },
    // A template settles at once, or as the test holds it: a real one's first boot takes minutes.
    settle: opts.settle ?? (async () => {}),
  });
  const sims = new MacSims(home, simulators, opts.budget ?? 4, () => 64 * 2 ** 30, opts.pressure ?? (() => 1));
  await simulators.start();
  return { home, stand, simulators, sims, runners };
}

const agent = (name: string) => ({ name, project: "p1" });
const warmTypes = (m: Awaited<ReturnType<typeof mac>>) =>
  m.stand
    .booted()
    .filter((d) => d.set.endsWith("default-set") && ![...m.sims.held.values()].some((h) => h.lent.udid === d.udid))
    .map((d) => d.type)
    .sort();

test("agents who start iPhone Duos get one warm: the pool makes its template once, then clones it", async () => {
  const m = await mac({ warm: 2 });
  cleanups.push(() => m.sims.shutdown());
  // Nothing started yet: two of the golden's iPhone, within the Mac's 4.
  await until(() => m.simulators.warm() === 2);
  expect(warmTypes(m)).toEqual([IPHONE.deviceType, IPHONE.deviceType]);
  // An agent started one of them before.
  m.simulators.demand.record(IPHONE, Date.now());

  // The first Duo is booted for its agent at once, there being no template yet: made from nothing.
  const first = await m.sims.start(agent("T1"), "iPhone Duo");
  expect(first).toMatchObject({ step: "sim_start", device: "iPhone Duo on iOS 27.2" });
  expect(m.stand.log()).toContain(`create fleetd-`);
  // The pool learned: it makes the Duo's template in the node's own set (booted to settle, then shut down), and one
  // warm iPhone gives way to a warm Duo cloned from it.
  await until(() => warmTypes(m).includes(DUO.deviceType), "a warm Duo");
  const template = JSON.parse(readFileSync(templatesPath(m.home), "utf8")) as { udid: string; kind: Kind }[];
  expect(template.map((t) => t.kind.deviceTypeName)).toEqual(["iPhone Duo"]);
  const tpl = m.stand.all().find((d) => d.udid === template[0]!.udid)!;
  expect(tpl).toMatchObject({ set: setDir(m.home).replaceAll("/", "_"), state: "Shutdown", type: DUO.deviceType });
  expect(m.stand.log()).toContain(`clone ${tpl.udid} fleetd-`);
  expect(warmTypes(m)).toEqual([DUO.deviceType, IPHONE.deviceType].sort());

  // The next Duo start takes the warm one: no boot of its own, its runner already started.
  const warmBefore = m.stand.booted().map((d) => d.udid);
  const second = await m.sims.start(agent("T2"), "iPhone Duo");
  expect(second).toMatchObject({ step: "sim_start", device: "iPhone Duo on iOS 27.2" });
  const udid = (second as { udid: string }).udid;
  expect(warmBefore).toContain(udid);
  expect(m.runners).toContain(udid);
  // And the pool boots the next Duo behind it, from the template: no first boot again.
  await until(() => warmTypes(m).includes(DUO.deviceType), "the next warm Duo");
  expect(m.stand.log().match(/ create /g)).toHaveLength(2);
  // A plain start still gets the warm iPhone.
  expect(await m.sims.start(agent("T3"))).toMatchObject({ device: "iPhone 17 on iOS 27.2" });
});

test("a simulator an agent gives back is wiped: deleted with its home, and the next agent gets a fresh clone", async () => {
  const m = await mac({ warm: 1 });
  cleanups.push(() => m.sims.shutdown());
  await until(() => m.simulators.warm() === 1);
  const lent: string[] = [];
  for (const t of ["T1", "T2", "T3"]) {
    await until(() => m.simulators.warm() === 1);
    const started = (await m.sims.start(agent(t))) as { udid: string };
    lent.push(started.udid);
    expect(existsSync(join(cloneHome(m.home, started.udid), "session.json"))).toBe(true);
    m.sims.end(t);
    // The clone goes, then its home.
    await until(() => !m.stand.all().some((d) => d.udid === started.udid) && !existsSync(cloneHome(m.home, started.udid)), "the given-back clone's delete");
  }
  // Never the same simulator twice: each agent's apps, data, keychain and sign-ins went with the one it gave back.
  expect(new Set(lent).size).toBe(3);
  expect(lent).not.toContain(GOLDEN);
  // The golden is never booted for an agent; only cloned.
  expect(m.stand.log()).not.toContain(`boot ${GOLDEN}`);
});

test("warm simulators stay within the Mac's simulators at once; the kind wanted most keeps its place", async () => {
  const m = await mac({ budget: 4, warm: 2 });
  cleanups.push(() => m.sims.shutdown());
  // Agents have mostly started Duos, then iPhones.
  for (let i = 0; i < 8; i++) m.simulators.demand.record(DUO, Date.now());
  for (let i = 0; i < 2; i++) m.simulators.demand.record(IPHONE, Date.now());
  m.simulators.refill();
  await until(() => warmTypes(m).join() === [DUO.deviceType, IPHONE.deviceType].sort().join(), "a warm Duo and iPhone");

  // Three held: room for one warm, and it is the Duo.
  for (const t of ["T1", "T2", "T3"]) {
    expect(await m.sims.start(agent(t), "iPhone 17")).toMatchObject({ step: "sim_start" });
    await until(() => m.simulators.pooled() === m.simulators.warm() && m.simulators.pooled() + m.sims.held.size <= 4);
  }
  await m.sims.enforce();
  await until(() => m.stand.booted().length <= 4);
  expect(warmTypes(m)).toEqual([DUO.deviceType]);
  expect(m.stand.booted()).toHaveLength(4);
  // The fourth agent takes it: the Mac's four, none warm.
  expect(await m.sims.start(agent("T4"), "iPhone Duo")).toMatchObject({ device: "iPhone Duo on iOS 27.2" });
  await m.sims.enforce();
  expect(warmTypes(m)).toEqual([]);
  expect(m.stand.booted()).toHaveLength(4);
});

test("under memory pressure the warm simulators go and none boots; held ones are never touched", async () => {
  let level = 1;
  const m = await mac({ warm: 2, pressure: () => level });
  cleanups.push(() => m.sims.shutdown());
  await until(() => m.simulators.warm() === 2);
  const held = ((await m.sims.start(agent("T1"))) as { udid: string }).udid;
  await until(() => m.simulators.warm() === 2);

  level = 2;
  await m.sims.enforce();
  await until(() => m.simulators.pooled() === 0, "the warm ones' shed");
  expect(m.stand.booted().map((d) => d.udid)).toEqual([held]);
  // A start meanwhile still gets one, booted for it, and nothing boots ahead behind it.
  const [lent] = await Promise.all([m.sims.start(agent("T2"), "iPhone Duo")]);
  expect(lent).toMatchObject({ step: "sim_start" });
  m.simulators.refill();
  await m.sims.enforce();
  expect(m.simulators.pooled()).toBe(0);
  expect(m.stand.booted()).toHaveLength(2);

  // The pressure eases: the next sweep boots them again.
  level = 1;
  await m.sims.enforce();
  await until(() => m.simulators.warm() === 2, "the warm ones back");
});

test("templates outlive the node: the next node keeps them, and a start of their kind clones one", async () => {
  const first = await mac({ warm: 0 });
  // No warm slots: a Duo is booted for its agent, and the pool still doesn't make templates it won't warm.
  const done = await first.sims.start(agent("T1"), "iPhone Duo");
  expect(done).toMatchObject({ device: "iPhone Duo on iOS 27.2" });
  await first.sims.shutdown();
  expect(JSON.parse(readFileSync(templatesPath(first.home), "utf8"))).toEqual([]);

  // One warm slot: the pool makes the Duo's template, then a warm Duo from it.
  const second = await mac({ warm: 1, home: first.home });
  await until(() => warmTypes(second).includes(DUO.deviceType), "a warm Duo");
  const [tpl] = JSON.parse(readFileSync(templatesPath(first.home), "utf8")) as { udid: string }[];
  await second.sims.stop();

  // The next node deletes the clones a stopped node left, but not the golden or the template.
  const third = await mac({ warm: 0, home: first.home });
  cleanups.push(() => third.sims.shutdown());
  expect(third.stand.all().map((d) => d.udid)).toEqual(expect.arrayContaining([GOLDEN, tpl!.udid]));
  expect(third.stand.booted()).toEqual([]);
  // A Duo start with none warm clones the template rather than booting one from nothing.
  const creates = third.stand.log().match(/ create /g)?.length ?? 0;
  expect(await third.sims.start(agent("T2"), "iPhone Duo")).toMatchObject({ device: "iPhone Duo on iOS 27.2" });
  expect(third.stand.log().match(/ create /g)?.length ?? 0).toBe(creates);
  expect(third.stand.log().trim().split("\n").filter((l) => l.includes(`clone ${tpl!.udid}`)).length).toBeGreaterThan(1);
});

/** A plain `mac sim start` that waits, asked again as `mac sim start` does while its answer is a place in line. */
const startWaiting = async (m: Awaited<ReturnType<typeof mac>>, name: string) => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const out = await m.sims.start(agent(name), undefined, true);
    if ((out as { step: string }).step !== "sim_queued") return out;
    if (Date.now() > deadline) throw new Error(`${name}'s start never got a simulator: ${JSON.stringify(out)}`);
    await Bun.sleep(10);
  }
};

test("by default three wait warm, and a burst of starts gets its replacements booted one at a time", async () => {
  const gate = new Gate();
  // No `warm`: node.json's default.
  const m = await mac({ budget: 4, gate });
  cleanups.push(() => m.sims.shutdown());
  await until(() => m.simulators.warm() === 3);
  m.simulators.refill();
  await Bun.sleep(50);
  expect([m.simulators.warm(), m.simulators.pooled()]).toEqual([3, 3]);
  gate.close();
  // Back to back, each ended at once (as five `mac sim start`s on the agents' Mac): the first three take the warm ones,
  // with no boot of their own, and one replacement boots at a time behind them: two at once took about 45 s each
  // against about 28 s alone, and a start waiting for the first of them waited longest.
  for (const t of ["T1", "T2", "T3"]) {
    expect(await m.sims.start(agent(t))).toMatchObject({ step: "sim_start" });
    m.sims.end(t);
  }
  await until(() => gate.inFlight === 1, "a replacement booting");
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled()]).toEqual([1, 1]);
  // The fourth finds none warm: it takes the one booting, and no second boots for it beside that one.
  expect(await m.sims.start(agent("T4"), undefined, true)).toMatchObject({ step: "sim_queued", why: "yours is booting" });
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled()]).toEqual([1, 1]);
  gate.releaseOne();
  expect(await startWaiting(m, "T4")).toMatchObject({ step: "sim_start" });
  // The next boots behind it, alone.
  await until(() => gate.inFlight === 1, "the next boot");
  gate.release();
  await until(() => m.simulators.warm() === 3);
  expect(await m.sims.start(agent("T5"))).toMatchObject({ step: "sim_start" });
  expect(gate.most).toBe(1);
});

test("a start that finds none warm takes the boot under way of its kind; one of another kind gives way to it", async () => {
  const gate = new Gate();
  const m = await mac({ warm: 1, budget: 4, gate });
  cleanups.push(() => m.sims.shutdown());
  await until(() => m.simulators.warm() === 1);
  gate.close();
  expect(await m.sims.start(agent("T1"))).toMatchObject({ step: "sim_start" });
  await until(() => gate.inFlight === 1, "the replacement booting");
  // One boots, an iPhone: the waiting start's, with none other beside it.
  expect(await m.sims.start(agent("T2"), undefined, true)).toMatchObject({ step: "sim_queued", why: "yours is booting" });
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled()]).toEqual([1, 1]);
  gate.releaseOne();
  expect(await startWaiting(m, "T2")).toMatchObject({ step: "sim_start", device: "iPhone 17 on iOS 27.2" });
  gate.release();

  // Agents start Duos now: the slot's next is a Duo, booting when a plain start comes.
  for (let i = 0; i < 8; i++) m.simulators.demand.record(DUO, Date.now());
  m.sims.end("T1");
  m.sims.end("T2");
  await until(() => warmTypes(m).join() === DUO.deviceType, "a warm Duo");
  gate.close();
  expect(await m.sims.start(agent("T3"), "iPhone Duo")).toMatchObject({ step: "sim_start" });
  await until(() => gate.inFlight === 1, "the next Duo booting");
  const duo = warmTypes(m);
  expect(duo).toEqual([DUO.deviceType]);
  // The plain start waits for none of its own: the Duo's boot goes, and the iPhone's boots in its place, still one.
  expect(await m.sims.start(agent("T4"), undefined, true)).toMatchObject({ step: "sim_queued" });
  await until(() => gate.inFlight === 2 && warmTypes(m).join() === IPHONE.deviceType, "the iPhone booting instead");
  expect(m.simulators.pooled()).toBe(1);
  gate.release();
  expect(await startWaiting(m, "T4")).toMatchObject({ step: "sim_start", device: "iPhone 17 on iOS 27.2" });
  // Then the Duo boots again.
  await until(() => warmTypes(m).join() === DUO.deviceType, "the Duo again");
});

test("a template being made is never given way: the starts that wait meanwhile get theirs booted beside it", async () => {
  let held: (() => void) | undefined;
  let settling = 0;
  const m = await mac({
    warm: 3,
    budget: 6,
    settle: () => {
      settling++;
      return new Promise<void>((r) => (held = r));
    },
  });
  cleanups.push(() => m.sims.shutdown());
  await until(() => m.simulators.warm() === 3);
  // Agents start Duos mostly now: the pool makes the Duo's template, a first boot of minutes, and holds the one boot.
  for (let i = 0; i < 8; i++) m.simulators.demand.record(DUO, Date.now());
  for (let i = 0; i < 2; i++) m.simulators.demand.record(IPHONE, Date.now());
  m.simulators.refill();
  await until(() => settling === 1, "the Duo template being made");
  const duoCreates = () => m.stand.log().split("\n").filter((l) => l.includes(" create ") && l.includes(DUO.deviceType)).length;
  // Plain starts keep coming: those that find none warm get one booted beside the template, which goes on.
  for (let i = 0; i < 6; i++) {
    const name = `B${i}`;
    expect(await startWaiting(m, name)).toMatchObject({ step: "sim_start", device: "iPhone 17 on iOS 27.2" });
    m.sims.end(name);
  }
  expect([duoCreates(), settling]).toEqual([1, 1]);
  held!();
  await until(() => warmTypes(m).includes(DUO.deviceType), "a warm Duo from the template");
  expect(duoCreates()).toBe(1);
});

test("a start a Mac full of warm clones of another kind keeps waiting gets its boot: they give way, held ones not", async () => {
  const m = await mac({ warm: 3, budget: 4 });
  cleanups.push(() => m.sims.shutdown());
  let most = 0;
  const sample = setInterval(() => (most = Math.max(most, m.stand.booted().filter((d) => d.set.endsWith("default-set")).length)), 2);
  cleanups.push(() => clearInterval(sample));
  // Agents start Duos only: three wait warm, and with one held the Mac's four are full.
  for (let i = 0; i < 8; i++) m.simulators.demand.record(DUO, Date.now());
  m.simulators.refill();
  await m.sims.enforce();
  await until(() => warmTypes(m).join() === [DUO.deviceType, DUO.deviceType, DUO.deviceType].join(), "three warm Duos");
  const held = ((await m.sims.start(agent("T1"), "iPhone Duo")) as { udid: string }).udid;
  await until(() => m.simulators.warm() === 3, "the Duo after it");
  // A plain start: no iPhone warm, and no room for one beside the warm Duos. One gives way.
  expect(await startWaiting(m, "T2")).toMatchObject({ step: "sim_start", device: "iPhone 17 on iOS 27.2" });
  expect([...m.sims.held.values()].map((h) => h.lent.udid)).toContain(held);
  await m.sims.enforce();
  await until(() => m.simulators.warm() === 2, "the Duos in the room left");
  expect(warmTypes(m)).toEqual([DUO.deviceType, DUO.deviceType]);
  expect(m.sims.held.size + m.simulators.pooled()).toBe(4);
  expect(most).toBe(4);
});

test("boots never take the Mac past its simulators at once, those agents hold counted, and run one at a time", async () => {
  const gate = new Gate(false);
  const m = await mac({ warm: 4, budget: 4, gate });
  cleanups.push(() => m.sims.shutdown());
  let most = 0;
  const sample = setInterval(() => (most = Math.max(most, m.stand.booted().filter((d) => d.set.endsWith("default-set")).length)), 2);
  cleanups.push(() => clearInterval(sample));
  // Four slots on a Mac of four: one boots, the other three after it.
  await until(() => gate.inFlight === 1, "one boot");
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled()]).toEqual([1, 1]);
  gate.release();
  await until(() => m.simulators.warm() === 4);

  // Three agents hold one each: the one left warm fills the Mac, and nothing boots behind them.
  gate.close();
  for (const t of ["T1", "T2", "T3"]) expect(await m.sims.start(agent(t))).toMatchObject({ step: "sim_start" });
  m.simulators.refill();
  await Bun.sleep(50);
  expect([m.simulators.warm(), m.simulators.pooled(), gate.inFlight]).toEqual([1, 1, 0]);
  // Two give theirs back: their replacements boot one at a time.
  m.sims.end("T1");
  m.sims.end("T2");
  await until(() => gate.inFlight === 1, "one boot");
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled()]).toEqual([1, 2]);
  // One more agent takes the warm one, and the next waits for the one booting: no boot beyond the Mac's four for it.
  expect(await m.sims.start(agent("T4"))).toMatchObject({ step: "sim_start" });
  expect(await m.sims.start(agent("T5"), undefined, true)).toMatchObject({ step: "sim_queued" });
  m.simulators.refill();
  await Bun.sleep(50);
  expect([gate.inFlight, m.simulators.pooled(), m.sims.held.size]).toEqual([1, 1, 2]);
  gate.release();
  expect(await startWaiting(m, "T5")).toMatchObject({ step: "sim_start" });
  await m.sims.enforce();
  expect(m.sims.held.size + m.simulators.pooled()).toBeLessThanOrEqual(4);
  expect(most).toBe(4);
  expect(gate.most).toBe(1);
});

test("with no warm slots a plain start still gets one, booted for it, and none stays booted after", async () => {
  const m = await mac({ warm: 0 });
  cleanups.push(() => m.sims.shutdown());
  expect(m.simulators.pooled()).toBe(0);
  const started = (await startWaiting(m, "T1")) as { step: string; udid: string };
  expect(started).toMatchObject({ step: "sim_start", device: "iPhone 17 on iOS 27.2" });
  m.simulators.refill();
  await m.sims.enforce();
  expect(m.simulators.pooled()).toBe(0);
  m.sims.end("T1");
  await until(() => m.stand.booted().length === 0, "the given-back clone's delete");
  await m.sims.enforce();
  expect(m.simulators.pooled()).toBe(0);
});

test("under memory pressure a plain start still gets one booted for it, and the sweep leaves it to its start", async () => {
  let level = 1;
  const m = await mac({ pressure: () => level });
  cleanups.push(() => m.sims.shutdown());
  // The default three warm: all go under pressure.
  await until(() => m.simulators.warm() === 3);
  level = 2;
  await m.sims.enforce();
  await until(() => m.simulators.pooled() === 0, "the warm ones' shed");

  // The start finds none warm: the one booted for it boots through the pressure, and a sweep meanwhile keeps it.
  expect(await m.sims.start(agent("T1"), undefined, true)).toMatchObject({ step: "sim_queued" });
  await until(() => m.simulators.warm() === 1, "the one booted for the start");
  // That one alone: the slots' don't boot beside it while the pressure lasts.
  expect(m.simulators.pooled()).toBe(1);
  await m.sims.enforce();
  expect(m.simulators.warm()).toBe(1);
  expect(await startWaiting(m, "T1")).toMatchObject({ step: "sim_start", device: "iPhone 17 on iOS 27.2" });
  // Nothing boots ahead behind it while the pressure lasts.
  m.simulators.refill();
  await m.sims.enforce();
  expect(m.simulators.pooled()).toBe(0);
  expect(m.stand.booted()).toHaveLength(1);
});
