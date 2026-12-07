// Ports the core of crates/fleetd/src/hub/update/tests.rs against fake ports: a fake release feed, fake nodes, no
// service manager and no release server.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { byMachine, defaultTiming, type Held, type NodeActionResult, type NodeFacts, type NodeUpdate, type UpdatePorts, Updates } from "../src/hub/update/index.ts";
import { healthUrl } from "../src/hub/update/ports.ts";
import type { HubUpdateData } from "../src/shared/contracts.ts";
import { type Feed, sha256Hex } from "../src/update/index.ts";
import { type Plan } from "../src/update/finish.ts";
import { atLeast, versionCmp } from "../src/update/version.ts";
import { tempHome } from "./helpers.ts";

const home = tempHome();
afterAll(home.done);

const NEW = "1.2.0";
const OLD = "1.1.0";
const NEWER = "1.3.0";
const build = new TextEncoder().encode("new fleetd");

/** A hub on OLD, its channel on NEW, and nodes that come back on what they're told to run. */
class Fake implements UpdatePorts {
  now = 1_000_000;
  version = OLD;
  plans: Plan[] = [];
  updated: string[] = [];
  /** The updates they were sent, in the same order. */
  sent: NodeUpdate[] = [];
  /** The flavour a node from before flavours (none named) runs, by machine: it ignores the one it is told and comes
   * back on this one, naming it. Absent: the hub's. */
  ownFlavour = new Map<string, "rust" | "bun">();
  fetched: string[] = [];
  claude: string[] = [];
  holds = 0;
  /** The merge train's batches being landed now. */
  landings = 0;
  trainLandings = () => this.landings;
  facts: NodeFacts[];
  waiters: (() => void)[] = [];
  answer: (m: string) => NodeActionResult = () => ({ ok: true, message: "in place" });
  exePath: string;
  /** What the apps were told (`hub.update`), in order. */
  announced: HubUpdateData[] = [];
  /** The channel's newest build and its bytes. */
  published: [string, Uint8Array] = [NEW, build];
  /** A feed of its own, instead of `published`'s. */
  release?: Feed;
  buildFeed?: (build: string) => Feed;
  leadTurns?: UpdatePorts["leadTurns"];

  constructor(dir: string, nodes: Partial<NodeFacts>[]) {
    require("node:fs").mkdirSync(dir, { recursive: true });
    this.exePath = join(dir, "fleetd");
    writeFileSync(this.exePath, "old fleetd");
    this.facts = nodes.map((n, i) => ({
      machineId: `m${i}`,
      name: `m${i}`,
      version: OLD,
      liveSince: 1,
      canUpdate: true,
      canFetch: true,
      canHold: true,
      canPickBuild: true,
      canInstallClaude: true,
      agentsMac: false,
      claude: "2.0.0 (Claude Code)",
      ...n,
    }));
  }

  feed() {
    if (this.release) return this.release;
    const [version, bytes] = this.published;
    return {
      get: async (name: string) => {
        // A release from before rollouts: its newest build is the one.
        if (name === "rollout.json") throw new Error("GET `rollout.json`: 404 Not Found");
        return new TextEncoder().encode(
          name === "release.json" ? JSON.stringify({ cliVersion: version }) : name === "SHA256SUMS" ? `${sha256Hex(bytes)}  fleetd-linux-x64\n` : "",
        );
      },
      stream: async (name: string, sink: (c: Uint8Array) => void) => sink(name === "fleetd-linux-x64" ? bytes : new Uint8Array()),
    };
  }
  running = () => this.version;
  releaseBuild = () => true;
  exe = () => this.exePath;
  asset = () => "fleetd-linux-x64";
  hubService = () => ({ name: "fleetd-hub.service", unit: "hub" });
  previous = () => new TextEncoder().encode("old fleetd");
  healthUrl = () => "http://127.0.0.1:4795";
  startWatcher(plan: Plan) {
    this.plans.push(plan);
  }
  nodes = () => this.facts.map((f) => ({ ...f }));
  fetchOnNode(m: string) {
    this.fetched.push(m);
  }
  /**
   * Machines whose agents carry on through the restart, by machine: the host protocol their hold answers, and how many
   * of their sessions that aren't hosted (a project's) are mid-step. Absent: they don't, as without scopes.
   */
  hosted = new Map<string, [number, number]>();
  /** The machines whose agents were held, a hold each. */
  held: string[] = [];
  async holdNode(m: string, unhosted: boolean): Promise<Held> {
    const hosted = this.hosted.get(m);
    if (hosted && unhosted) return { steps: hosted[1], hosted: hosted[0] };
    this.held.push(m);
    return { steps: this.holds };
  }
  nodeChanged() {
    return new Promise<void>((r) => this.waiters.push(r));
  }
  announce(update: HubUpdateData) {
    this.announced.push(structuredClone(update));
  }
  claudeTarget = () => "2.1.314";
  async installClaude(m: string, v: string) {
    this.claude.push(`${m}@${v}`);
    return { ok: true, message: `Claude Code ${v} installed` };
  }
  async updateNode(m: string, update: NodeUpdate) {
    this.updated.push(m);
    this.sent.push(update);
    const answer = this.answer(m);
    if (answer.ok) {
      // It restarts and links again on the new build.
      setTimeout(() => {
        const f = this.facts.find((x) => x.machineId === m)!;
        f.version = update.version;
        // A node that knows flavours comes back on the one it was told; one from before them on its own, which it names
        // from then on.
        f.flavour = f.flavour !== undefined ? (update.flavour ?? f.flavour) : (this.ownFlavour.get(m) ?? "bun");
        f.liveSince = this.now + 1;
        this.now += 2;
        for (const w of this.waiters.splice(0)) w();
      }, 1);
    }
    return [answer, { tryTake: () => undefined }] as [NodeActionResult, { tryTake(): NodeActionResult | undefined }];
  }
}

const timing = () => ({ ...defaultTiming(), poll: 1, nodePoll: 5, verdict: 50, nodeBack: 200, nodeRestart: 200, restart: 30, drainPoll: 1, drain: 50, prefetchEvery: 1000 });

function updatesIn(dir: string, fake: Fake, more: Partial<ReturnType<typeof timing>> = {}) {
  const u = new Updates(join(dir, "update"), { now: () => fake.now }, { ...timing(), ...more });
  u.setPorts(fake);
  return u;
}

// Each step of a run is written to run.json with an fsync, on the test's own thread: a loaded machine (CI, or a busy
// devbox) takes seconds over a run, longer than bun's 5 s default.
setDefaultTimeout(30_000);

async function until(f: () => boolean) {
  for (const end = Date.now() + 20_000; Date.now() < end && !f(); ) await Bun.sleep(5);
  expect(f()).toBe(true);
}

/**
 * The edge release as GitHub serves it while edge republishes it: every read sees the next build, as one reader can get
 * one build's release.json, a cache's older SHA256SUMS and the next build's binary under the same names. Each build's
 * pinned copy (`<asset>-<first 16 hex digits of its SHA-256>`) stays as it was uploaded.
 */
function republishing(builds: [string, Uint8Array][]): Feed & { reads: string[] } {
  const asset = "fleetd-linux-x64";
  const reads: string[] = [];
  const bytesOf = (name: string): Uint8Array => {
    if (name === "rollout.json") throw new Error("GET `rollout.json`: 404 Not Found");
    const [version, bytes] = builds[Math.min(reads.length, builds.length - 1)]!;
    reads.push(name);
    const pinned = builds.find(([, b]) => name === `${asset}-${sha256Hex(b).slice(0, 16)}`);
    if (pinned) return pinned[1];
    const sum = sha256Hex(bytes);
    if (name === "release.json") return new TextEncoder().encode(JSON.stringify({ cliVersion: version, sha256: { [asset]: sum } }));
    if (name === "SHA256SUMS") return new TextEncoder().encode(`${sum}  ${asset}\n`);
    return name === asset ? bytes : new Uint8Array();
  };
  return { reads, get: async (name) => bytesOf(name), stream: async (name, sink) => sink(bytesOf(name)) };
}

test("a release republished mid-update installs the build its release.json named, checked against it", async () => {
  const dir = join(home.dir, "republished");
  const fake = new Fake(dir, []);
  const builds: [string, Uint8Array][] = [NEW, NEWER, "1.4.0"].map((v) => [v, new TextEncoder().encode(`fleetd ${v}`)]);
  fake.release = republishing(builds);
  const u = updatesIn(dir, fake);
  u.start(undefined, true);
  await until(() => fake.plans.length === 1 || u.status()?.finishedAt !== undefined);
  const hub = byMachine(u.status()!).get("")!;
  expect([hub.state, hub.stage, hub.message]).toEqual(["restarting", undefined, `restarting on ${NEW}`]);
  expect(fake.plans[0]!.to).toBe(NEW);
  expect(readFileSync(fake.exePath, "utf8")).toBe(`fleetd ${NEW}`);
});

test("a stale release.json naming an older build than the workspace's installs nothing", async () => {
  const dir = join(home.dir, "stale");
  const fake = new Fake(dir, []);
  fake.version = NEWER;
  const u = updatesIn(dir, fake);
  await u.prefetch();
  expect(u.ready()).toBeUndefined();
  u.start(undefined, true);
  await until(() => u.status()?.finishedAt !== undefined);
  const hub = byMachine(u.status()!).get("")!;
  expect(hub.state).toBe("current");
  expect(fake.plans).toEqual([]);
});

test("a node waits for its agents, at most the drain, and Update now doesn't wait", async () => {
  const dir = join(home.dir, "c");
  const fake = new Fake(dir, [{}]);
  fake.version = NEW;
  fake.holds = 2;
  const u = updatesIn(dir, fake);
  u.start(undefined, false);
  await until(() => byMachine(u.status()!).get("m0")!.message?.startsWith("waits for 2 agents to finish their step") === true);
  expect(byMachine(u.status()!).get("m0")!.agents).toBe(2);
  expect(fake.updated).toEqual([]);
  // Update now: it stops waiting.
  u.start(undefined, true);
  await until(() => byMachine(u.status()!).get("m0")!.state === "done");
});

test("the workspace's restart waits for a batch the merge train is landing, the drain at most", async () => {
  const hub = (u: Updates) => byMachine(u.status()!).get("")!;
  // The batch lands: the hub stages its build once it has.
  const landed = new Fake(join(home.dir, "landing"), []);
  landed.landings = 1;
  const u = updatesIn(join(home.dir, "landing"), landed);
  u.start(undefined, false);
  await until(() => hub(u).message === "waits for the merge train to finish landing a batch");
  expect(landed.plans).toEqual([]);
  expect(readFileSync(landed.exePath, "utf8")).toBe("old fleetd");
  landed.landings = 0;
  await until(() => landed.plans.length === 1);
  expect(hub(u).state).toBe("restarting");

  // A landing that never ends holds the update for the drain only.
  const stuck = new Fake(join(home.dir, "stuck"), []);
  stuck.landings = 1;
  const v = updatesIn(join(home.dir, "stuck"), stuck);
  v.start(undefined, false);
  await until(() => hub(v).message === "waits for the merge train to finish landing a batch");
  stuck.now += 50;
  await until(() => stuck.plans.length === 1);

  // Update now doesn't wait.
  const now = new Fake(join(home.dir, "now"), []);
  now.landings = 1;
  const w = updatesIn(join(home.dir, "now"), now);
  w.start(undefined, true);
  await until(() => now.plans.length === 1);
});

test("versions order by their numbers first, then within a channel only, and the watcher's health URL reaches the workspace", () => {
  expect([versionCmp("1.2.0", "1.10.0"), versionCmp("1.2.0-rc.2", "1.2.0"), versionCmp("0.0.0-edge.202611080900", "0.0.0-nightly.202611071200")]).toEqual([-1, -1, 1]);
  // Numbers first, across channels: 0.9.0 is newer than every 0.0.0-edge build (release.version-scheme).
  expect(versionCmp("0.0.0-edge.1", "1.0.0")).toBe(-1);
  expect(versionCmp("1.0.0-edge.1", "1.0.0-rc.1")).toBeUndefined();
  expect(versionCmp("0.0.0", "1.0.0")).toBeUndefined();
  expect([atLeast("1.2.0", "1.2.0"), atLeast("1.3.0", "1.2.0"), atLeast("0.0.0", "1.2.0")]).toEqual([true, true, false]);
  expect(["0.0.0.0", "100.104.0.7", "fd00::1", "[fd00::1]", "::", "[::]"].map((h) => healthUrl(h, 4790))).toEqual([
    "http://127.0.0.1:4790",
    "http://100.104.0.7:4790",
    "http://[fd00::1]:4790",
    "http://[fd00::1]:4790",
    "http://[::1]:4790",
    "http://[::1]:4790",
  ]);
});

/** A release with a rollout.json (D701): each build's file in its own release, `build-<number>`, pinned. */
function rolledOut(builds: { build: string; version: string; bytes: Uint8Array; passedAt?: string; pulledAt?: string; publishedAt?: string }[]) {
  const asset = "fleetd-linux-x64";
  const rollout = {
    builds: builds.map((b) => ({
      build: b.build,
      version: b.version,
      commit: "0".repeat(40),
      publishedAt: b.publishedAt ?? "2026-11-23T10:00:00Z",
      sha256: { [asset]: sha256Hex(b.bytes) },
      ...(b.passedAt ? { passedAt: b.passedAt } : {}),
      ...(b.pulledAt ? { pulledAt: b.pulledAt } : {}),
    })),
  };
  const reads: string[] = [];
  const edge: Feed = {
    get: async (name) => {
      reads.push(name);
      if (name === "rollout.json") return new TextEncoder().encode(JSON.stringify(rollout));
      throw new Error(`GET \`${name}\`: 404 Not Found`);
    },
  };
  const of = (build: string): Feed => {
    const b = builds.find((x) => x.build === build)!;
    const pin = `${asset}-${sha256Hex(b.bytes).slice(0, 16)}`;
    const bytesOf = (name: string) => {
      reads.push(`build-${build}/${name}`);
      if (name !== pin) throw new Error(`GET \`${name}\`: 404 Not Found`);
      return b.bytes;
    };
    return { get: async (name) => bytesOf(name), stream: async (name, sink) => sink(bytesOf(name)) };
  };
  return { edge, of, reads };
}

test("with a rollout, the workspace takes the newest build that reached its bucket, and its nodes get that build's own files", async () => {
  const dir = join(home.dir, "rollout");
  const fake = new Fake(dir, [{}]);
  const at = (h: number) => new Date(Date.parse("2026-11-23T12:00:00Z") - h * 3_600_000).toISOString();
  fake.now = Date.parse("2026-11-23T12:00:00Z");
  const two = new TextEncoder().encode("fleetd 2"), one = new TextEncoder().encode("fleetd 1");
  // The newest passed its first ring a minute ago (10% of hubs); the one before 4 hours ago (everyone).
  const r = rolledOut([
    { build: "2026.11.23.2", version: NEWER, bytes: two, passedAt: at(0.01) },
    { build: "2026.11.23.1", version: NEW, bytes: one, passedAt: at(4) },
  ]);
  fake.release = r.edge;
  fake.buildFeed = r.of;
  const u = updatesIn(dir, fake);
  // A bucket past 10: its id is made once and kept.
  let id = 0;
  const { bucketOf } = await import("../src/update/rollout.ts");
  while (bucketOf(`hub-${id}`) < 10) id++;
  require("node:fs").mkdirSync(join(dir, "update"), { recursive: true });
  writeFileSync(join(dir, "update", "rollout-id"), `hub-${id}\n`);
  u.start(undefined, true);
  await until(() => fake.plans.length === 1);
  expect(fake.plans[0]!.to).toBe(NEW);
  expect(readFileSync(fake.exePath, "utf8")).toBe("fleetd 1");
  expect(r.reads).toContain(`build-2026.11.23.1/fleetd-linux-x64-${sha256Hex(one).slice(0, 16)}`);
  writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
  fake.version = NEW;
  const after = updatesIn(dir, fake);
  await after.resume();
  expect(byMachine(after.status()!).get("m0")!.state).toBe("done");
  expect(fake.sent.at(-1)).toMatchObject({ version: NEW, build: "2026.11.23.1", sha256: { "fleetd-linux-x64": sha256Hex(one) } });
});

test("a pulled build sends the workspace, and its nodes, back to the build before it", async () => {
  const dir = join(home.dir, "pulled");
  const fake = new Fake(dir, [{ version: NEWER }]);
  fake.version = NEWER;
  fake.now = Date.parse("2026-11-23T12:00:00Z");
  const two = new TextEncoder().encode("fleetd 2"), one = new TextEncoder().encode("fleetd 1");
  const r = rolledOut([
    { build: "2026.11.23.2", version: NEWER, bytes: two, passedAt: "2026-11-23T06:00:00Z", pulledAt: "2026-11-23T11:00:00Z" },
    { build: "2026.11.23.1", version: NEW, bytes: one, passedAt: "2026-11-23T05:00:00Z" },
  ]);
  fake.release = r.edge;
  fake.buildFeed = r.of;
  const u = updatesIn(dir, fake);
  u.start(undefined, true);
  await until(() => fake.plans.length === 1);
  expect([fake.plans[0]!.from, fake.plans[0]!.to]).toEqual([NEWER, NEW]);
  writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
  fake.version = NEW;
  const after = updatesIn(dir, fake);
  await after.resume();
  // The node ran the pulled build, newer than the hub's now: it goes back too.
  expect(byMachine(after.status()!).get("m0")!.state).toBe("done");
  expect(fake.facts[0]!.version).toBe(NEW);
});

test("a workspace whose machines don't relink on the new build puts the build before back by itself", async () => {
  const dir = join(home.dir, "selfcheck");
  const fake = new Fake(dir, [{ name: "builder" }]);
  const u = updatesIn(dir, fake, { relink: 20 });
  u.start(undefined, true);
  await until(() => fake.plans.length === 1);
  const plan = fake.plans[0]!;
  writeFileSync(plan.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
  // The hub came up on NEW, healthy, but its machine never links again.
  fake.version = NEW;
  fake.facts[0]!.liveSince = undefined;
  const after = updatesIn(dir, fake, { relink: 20 });
  const clock = setInterval(() => (fake.now += 5), 1);
  await after.resume();
  clearInterval(clock);
  const run = after.status()!;
  expect(byMachine(run).get("")!).toMatchObject({
    state: "rolled_back",
    stage: "health",
    message: `${NEW} failed its self-check (builder didn't relink within 0 min), so ${OLD} was put back`,
  });
  expect(byMachine(run).get("m0")!.state).toBe("skipped");
  // The build before is in place again, and a watcher restarts the hub on it.
  expect(readFileSync(fake.exePath, "utf8")).toBe("old fleetd");
  expect(fake.plans[1]).toMatchObject({ from: NEW, to: OLD });
  // Back on the build before, automatic updates skip the build that failed until a newer one is out.
  fake.version = OLD;
  await after.prefetch();
  expect(after.autoSkips()).toBe(NEW);
});

test("a workspace and its machines on a day-numbered build (2026.11.23.x) update to 0.9.x, never back", async () => {
  const dir = join(home.dir, "to-0.9");
  const day = "0.0.0-edge.202611231632.1+1333328";
  const nine = "0.9.0+20261124.abc1234";
  const fake = new Fake(dir, [{ version: day }]);
  fake.version = day;
  fake.now = Date.parse("2026-11-24T12:00:00Z");
  const bytes = new TextEncoder().encode("fleetd 0.9.0"), old = new TextEncoder().encode("fleetd 2026.11.23.1");
  const r = rolledOut([
    { build: "0.9.0", version: nine, bytes, passedAt: "2026-11-24T05:00:00Z" },
    { build: "2026.11.23.1", version: day, bytes: old, passedAt: "2026-11-23T17:20:00Z" },
  ]);
  fake.release = r.edge;
  fake.buildFeed = r.of;
  const u = updatesIn(dir, fake);
  u.start(undefined, true);
  await until(() => fake.plans.length === 1);
  expect([fake.plans[0]!.from, fake.plans[0]!.to]).toEqual([day, nine]);
  writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: "runs 0.9.0" }));
  fake.version = nine;
  const after = updatesIn(dir, fake);
  await after.resume();
  expect(byMachine(after.status()!).get("m0")!.state).toBe("done");
  // Its fleetd reads only day-numbered build names: sent 0.9.0, the release's newest, without one.
  expect(fake.sent.at(-1)).toEqual({ version: nine, channel: "edge", flavour: "bun" });
  // On 0.9.0 now: the day-numbered build is older, so nothing to do.
  await after.prefetch();
  expect(after.ready()).toBeUndefined();
});

test("a node on a day-numbered build is never sent a 0.9.x build name it can't read: it takes the newest, or waits saying why", async () => {
  const day = "0.0.0-edge.202611231632.1+1333328";
  const nine = "0.9.0+20261124.abc1234";
  const bytes = new TextEncoder().encode("fleetd 0.9.0");
  for (const newest of [true, false]) {
    const dir = join(home.dir, `day-node-${newest}`);
    // It says it takes named builds (2026.11.23.x does), but only day-numbered ones.
    const fake = new Fake(dir, [{ version: day }]);
    fake.version = day;
    fake.now = Date.parse("2026-11-24T12:00:00Z");
    const r = rolledOut([
      ...(newest ? [] : [{ build: "0.9.1", version: "0.9.1+20261124.def5678", bytes: new TextEncoder().encode("fleetd 0.9.1") }]),
      { build: "0.9.0", version: nine, bytes, passedAt: "2026-11-24T05:00:00Z" },
    ]);
    fake.release = r.edge;
    fake.buildFeed = r.of;
    const u = updatesIn(dir, fake);
    u.start(undefined, true);
    await until(() => fake.plans.length === 1);
    writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: "runs 0.9.0" }));
    fake.version = nine;
    const after = updatesIn(dir, fake);
    await after.resume();
    if (newest) {
      // 0.9.0 is the release's newest: sent without its name, the node takes it from release.json as it always did.
      expect(byMachine(after.status()!).get("m0")!.state).toBe("done");
      expect(fake.sent.at(-1)).toEqual({ version: nine, channel: "edge", flavour: "bun" });
    } else {
      expect(fake.sent).toEqual([]);
      expect(byMachine(after.status()!).get("m0")!.message).toContain("only takes fleetd's newest build");
    }
  }
});
