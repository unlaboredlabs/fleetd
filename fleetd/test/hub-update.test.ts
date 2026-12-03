// Ports the core of crates/fleetd/src/hub/update/tests.rs against fake ports: a fake release feed, fake nodes, no
// service manager and no release server.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { byMachine, defaultTiming, type Held, leadEnd, type LeadTurns, HUB_UPDATE_MACHINES_MAX, lastAutoOf, signal, type NodeActionResult, type NodeFacts, type NodeUpdate, type UpdatePorts, Updates } from "../src/hub/update/index.ts";
import { busyWords, healthUrl, updateSummary } from "../src/hub/update/ports.ts";
import type { HubUpdateData, UpdatePart, UpdateRun, UpdateState } from "../src/shared/contracts.ts";
import { type Feed, sha256Hex } from "../src/update/index.ts";
import { type Plan, WATCH_MAX_MS } from "../src/update/finish.ts";
import { atLeast, versionCmp } from "../src/update/version.ts";
import { PROTOCOL as HOSTED } from "../src/node/runner/host.ts";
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

test("the workspace stages its new build for the watcher, and the workspace that comes up updates the nodes", async () => {
  const dir = join(home.dir, "a");
  const fake = new Fake(dir, [{}, { liveSince: undefined }]);
  const u = updatesIn(dir, fake);
  const started = u.start(undefined, true);
  if (!("run" in started)) throw new Error("refused");
  expect(started.run.parts.map((p) => [p.part, p.machineId ?? null, p.state])).toEqual([
    ["hub", null, "downloading"],
    ["node", "m0", "waiting"],
    ["claude", "m0", "waiting"],
    ["node", "m1", "skipped"],
    ["claude", "m1", "skipped"],
  ]);
  await until(() => fake.plans.length === 1);
  const plan = fake.plans[0]!;
  expect(plan).toMatchObject({ from: OLD, to: NEW, health: { kind: "hub", url: "http://127.0.0.1:4795" }, waitSecs: 90, answered: null });
  // The new build is in place, the old one kept for a rollback, and the online node fetched it alongside.
  expect(readFileSync(fake.exePath, "utf8")).toBe("new fleetd");
  expect(readFileSync(plan.prev, "utf8")).toBe("old fleetd");
  expect(fake.fetched).toEqual(["m0"]);
  expect(byMachine(u.status()!).get("")!.state).toBe("restarting");
  // The watcher restarted the hub onto NEW: the process that comes up reads its verdict and goes on.
  writeFileSync(plan.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
  fake.version = NEW;
  const after = updatesIn(dir, fake);
  await after.resume();
  const run = after.status()!;
  expect(run.parts.map((p) => [p.part, p.machineId ?? null, p.state, p.message])).toEqual([
    ["hub", null, "done", `runs ${NEW}`],
    ["node", "m0", "done", `runs ${NEW}`],
    ["claude", "m0", "done", "Claude Code 2.1.314 installed"],
    ["node", "m1", "skipped", "offline: press Update again once it's online, or run `fleetd update` on it"],
    ["claude", "m1", "skipped", "offline: press Update again once it's online, or run `fleetd update` on it"],
  ]);
  expect(run.finishedAt).toBeDefined();
  expect(JSON.parse(readFileSync(join(dir, "update", "run.json"), "utf8")).id).toBe(run.id);
});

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

test("a workspace on the channel's build only updates its nodes; a node that refuses says why", async () => {
  const dir = join(home.dir, "b");
  const fake = new Fake(dir, [{}, {}]);
  fake.version = NEW;
  fake.answer = (m) => (m === "m1" ? { ok: false, message: "`fleetd-linux-x64`: checksum mismatch", stage: "checksum" } : { ok: true, message: "ok" });
  const u = updatesIn(dir, fake);
  u.start(undefined, false);
  await until(() => u.status()?.finishedAt !== undefined);
  const parts = byMachine(u.status()!);
  expect([parts.get("")!.state, parts.get("")!.message]).toEqual(["current", `already runs ${NEW}`]);
  expect([parts.get("m0")!.state, parts.get("m1")!.state, parts.get("m1")!.stage]).toEqual(["done", "failed", "checksum"]);
  expect(fake.plans).toEqual([]);
  // Retrying the machine that failed: it goes again, at the hub's build.
  fake.answer = () => ({ ok: true, message: "ok" });
  const again = u.retry("m1", true);
  expect("run" in again).toBe(true);
  await until(() => byMachine(u.status()!).get("m1")!.state === "done");
  expect(u.retry("m9", false)).toEqual({ kind: "nothing_to_retry" });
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

test("settings, the automatic update's due time, and its last result", () => {
  const dir = join(home.dir, "d");
  const fake = new Fake(dir, [{}]);
  const u = updatesIn(dir, fake);
  expect(u.settings()).toEqual({ auto: false, drainMinutes: 0, speed: "fast" });
  expect(u.setSettings(true, 500)).toEqual({ auto: true, drainMinutes: 240, speed: "fast" });
  expect(JSON.parse(readFileSync(join(dir, "update", "settings.json"), "utf8"))).toEqual({ auto: true, drainMinutes: 240 });
  // Update speed replaced the edge/stable channel: a hub set to stable reads as Steady, and a speed set replaces it.
  writeFileSync(join(dir, "update", "settings.json"), JSON.stringify({ auto: true, drainMinutes: 240, channel: "stable", ring: "first" }));
  expect(u.settings().speed).toBe("steady");
  expect(u.setSettings(undefined, undefined, "fast")).toEqual({ auto: true, drainMinutes: 240, speed: "fast" });
  expect(JSON.parse(readFileSync(join(dir, "update", "settings.json"), "utf8"))).toEqual({ auto: true, drainMinutes: 240, speed: "fast", ring: "first" });
  // Auto on, a node left behind: due now.
  fake.version = NEW;
  expect(u.autoAt()).toBe(fake.now);
  expect(
    lastAutoOf({
      id: "U1",
      channel: "edge",
      to: NEW,
      startedAt: "2026-11-08T10:00:00.000Z",
      parts: [
        { part: "hub", name: "the workspace", from: OLD, state: "done" },
        { part: "node", machineId: "m0", name: "lab", from: OLD, state: "failed", message: "didn't come back" },
        { part: "node", machineId: "m1", name: "mac", from: OLD, state: "skipped", message: "offline" },
      ],
    }),
  ).toEqual({ at: "2026-11-08T10:00:00.000Z", to: NEW, result: "partial", message: "lab: didn't come back (1 more didn't update)" });
  expect(existsSync(join(dir, "update", "run.json"))).toBe(false);
});

test("the apps hear updating, each machine coming back, and updated, once per change", async () => {
  const dir = join(home.dir, "h");
  const fake = new Fake(dir, [{ name: "builder" }, { name: "nas", liveSince: undefined }]);
  const u = updatesIn(dir, fake);
  expect(u.restartReason()).toBeUndefined();
  expect(u.signal()).toBeUndefined();
  u.start(undefined, false);
  await until(() => fake.plans.length === 1);
  await until(() => byMachine(u.status()!).get("")!.state === "restarting");
  // The sockets close saying an update restarts the hub.
  expect(u.restartReason()).toBe(`updating to ${NEW}`);
  const last = fake.announced.at(-1)!;
  expect([last.state, last.hub, last.from, last.to]).toEqual(["updating", "restarting", OLD, NEW]);
  expect(updateSummary(last)).toBe(`Updating fleetd to ${NEW}: the workspace restarts`);

  // The hub that comes up tells the apps again: its own state isn't the old process's.
  writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
  fake.version = NEW;
  const after = updatesIn(dir, fake);
  await after.resume();
  const run = after.status()!;
  expect(run.finishedAt).toBeDefined();
  const heard = fake.announced;
  const states = heard.map((d) => [d.state, d.hub, d.machines.map((m) => m.state)]);
  for (let i = 1; i < heard.length; i++) expect(heard[i]).not.toEqual(heard[i - 1]!);
  const done = heard.at(-1)!;
  expect(done).toEqual(signal(run));
  expect([done.state, done.from, done.to, done.finishedAt !== undefined]).toEqual(["updated", OLD, NEW, true]);
  expect(done.machines.map((m) => [m.name, m.state])).toEqual([
    ["builder", "done"],
    ["nas", "skipped"],
  ]);
  expect(updateSummary(done)).toBe(`Updated fleetd to ${NEW}`);
  // The machine is heard restarting once the hub is back.
  expect(states).toContainEqual(["updating", "done", ["restarting", "skipped"]]);
  expect(after.restartReason()).toBeUndefined();
  expect(after.signal()).toEqual(signal(run));
});

test("a finished run reads put back, failed, updated or current; past ten machines the rest are counted", () => {
  const node = (name: string, state: UpdateState, message = "said"): UpdatePart => ({ part: "node", machineId: name, name, from: OLD, state, message });
  const run = (hub: UpdateState, nodes: UpdatePart[]): UpdateRun => ({
    id: "U1",
    channel: "edge",
    to: NEW,
    startedAt: "2026-11-08T10:00:00.000Z",
    finishedAt: "2026-11-08T10:00:05.000Z",
    parts: [{ part: "hub", name: "the workspace", from: OLD, state: hub, message: "the new build didn't answer /healthz" }, ...nodes],
    auto: true,
  });
  const putBack = signal(run("rolled_back", []));
  expect([putBack.state, putBack.message]).toEqual(["put_back", "the new build didn't answer /healthz"]);
  expect(updateSummary(putBack)).toBe(`fleetd ${NEW} didn't come up healthy, so ${OLD} was put back`);
  expect(signal(run("failed", [])).state).toBe("failed");
  const updated = signal(run("done", [node("a", "failed")]));
  expect([updated.state, updated.message]).toEqual(["updated", undefined]);
  expect(signal(run("current", [node("a", "done")])).state).toBe("updated");
  const offline = node("b", "skipped", "offline: press Update again once it's online, or run `fleetd update` on it");
  expect(signal(run("current", [node("a", "current"), offline])).state).toBe("current");
  // An update that brought nothing to a machine left behind isn't "already runs it": the hub row says what failed.
  for (const missed of ["failed", "rolled_back", "skipped"] as const) {
    const behind = signal(run("current", [node("a", missed), offline]));
    expect([behind.state, behind.message]).toEqual(["failed", "a: said"]);
  }
  expect(signal(run("current", [node("a", "done"), node("b", "failed")])).state).toBe("updated");
  const going = run("restarting", []);
  delete going.finishedAt;
  expect(signal(going).state).toBe("updating");

  const many = Array.from({ length: 13 }, (_, i) => node(`m${String(i).padStart(2, "0")}`, "restarting"));
  const crowd = signal(run("done", many));
  expect(crowd.machines.length).toBe(HUB_UPDATE_MACHINES_MAX);
  expect(crowd.moreMachines).toBe(3);
  expect(JSON.stringify(crowd).length).toBeLessThan(2048);
  expect(updateSummary({ ...crowd, state: "updating", hub: "done" })).toBe(`Updating fleetd to ${NEW}: 10 machines restart`);
});

/** Automatic updates on, and a finished update to `to` that started `ago` ms before the fake's now. */
function autoAfter(dir: string, fake: Fake, ago: number, to = OLD) {
  require("node:fs").mkdirSync(join(dir, "update"), { recursive: true });
  const at = new Date(fake.now - ago).toISOString();
  const hub = { part: "hub", name: "the workspace", from: OLD, state: "current" };
  writeFileSync(join(dir, "update", "run.json"), JSON.stringify({ id: "U0", channel: "edge", to, startedAt: at, finishedAt: at, parts: [hub] }));
  const u = new Updates(join(dir, "update"), { now: () => fake.now }, { ...timing(), autoGap: defaultTiming().autoGap });
  u.setPorts(fake);
  u.setSettings(true, undefined);
  return u;
}

test("two builds within 10 minutes of an update install once, at the window's end, as the newer one", async () => {
  const gap = defaultTiming().autoGap;
  expect(gap).toBe(600_000);
  const dir = join(home.dir, "e");
  const fake = new Fake(dir, []);
  const start = fake.now;
  // A person's update opens the window as an automatic one does.
  const u = autoAfter(dir, fake, 0);
  // The first build, minutes after it.
  fake.now += 3 * 60_000;
  expect(await u.autoTick()).toBeUndefined();
  expect(u.ready()).toBe(NEW);
  const due = u.autoAt()!;
  expect(due).toBe(start + 600_000);
  // The second build replaces it.
  fake.published = [NEWER, new TextEncoder().encode("newer fleetd")];
  expect(await u.autoTick()).toBeUndefined();
  expect(u.ready()).toBe(NEWER);
  expect(u.autoAt()).toBe(due);
  expect(fake.plans).toEqual([]);

  fake.now += 7 * 60_000;
  const run = await u.autoTick();
  expect(run?.auto).toBe(true);
  await until(() => fake.plans.length === 1);
  expect(await u.autoTick()).toBeUndefined();
  expect(fake.plans.map((p) => p.to)).toEqual([NEWER]);
  expect(u.status()!.id).toBe(run!.id);
});

test("a build ready with no update in the last 10 minutes installs at the look that found it, every 2 minutes", async () => {
  expect(defaultTiming().prefetchEvery).toBe(120_000);
  const dir = join(home.dir, "f");
  const fake = new Fake(dir, []);
  const u = autoAfter(dir, fake, 11 * 60_000);
  expect(await u.autoTick()).toBeDefined();
});

test("the look wakes at the window's end for a build due, else every 2 minutes", async () => {
  const sleeps = async (u: Updates) => {
    const stop = new AbortController();
    const slept: number[] = [];
    // The loop's own signal: a fresh Updates over the same home, stopped after its first sleep.
    const v = new Updates(u.dir, { now: () => fake.now }, { ...timing(), prefetchEvery: 120_000, autoGap: 600_000 }, stop.signal);
    v.setPorts(fake);
    v.sleep = async (ms: number) => {
      slept.push(ms);
      stop.abort();
    };
    await v.prefetchLoop();
    return [slept, v.nextCheck()];
  };
  const dir = join(home.dir, "g");
  const fake = new Fake(dir, []);
  // An update 9 minutes ago and a build ready: due a minute from now.
  const u = autoAfter(dir, fake, 9 * 60_000);
  expect(await sleeps(u)).toEqual([[60_000], fake.now + 60_000]);
  // Nothing newer out: the next look, 2 minutes on.
  fake.published = [OLD, new TextEncoder().encode("old fleetd")];
  expect(await sleeps(u)).toEqual([[120_000], fake.now + 120_000]);
});

/** Starts an update to NEW and restarts the hub onto it: the hub that comes up, driving the nodes in the background. */
async function restarted(dir: string, fake: Fake) {
  // Long enough a drain that the tests' waits end by what they change, not by the deadline.
  const u = updatesIn(dir, fake, { drain: 20_000 });
  u.start(undefined, false);
  await until(() => fake.plans.length === 1);
  writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
  fake.version = NEW;
  const after = updatesIn(dir, fake, { drain: 20_000 });
  const resumed = after.resume();
  return { after, resumed };
}

test("hosted agents mid-step don't hold their node's update", async () => {
  const dir = join(home.dir, "i");
  const fake = new Fake(dir, [{ name: "builder" }]);
  fake.holds = 3;
  fake.hosted.set("m0", [HOSTED, 0]);
  const { after, resumed } = await restarted(dir, fake);
  await resumed;
  const part = byMachine(after.status()!).get("m0")!;
  expect(part.state).toBe("done");
  expect(part.agents).toBeUndefined();
  expect(fake.held).toEqual([]);
});

test("a bot mid-step or an approved command is waited for, its hosted agents not held", async () => {
  for (const [inbox, busy] of [
    [1, undefined],
    [0, "1 approved command"],
  ] as const) {
    const dir = join(home.dir, `j${inbox}`);
    const fake = new Fake(dir, [{ name: "builder", ...(busy ? { busy } : {}) }]);
    fake.hosted.set("m0", [HOSTED, inbox]);
    const { after, resumed } = await restarted(dir, fake);
    await until(() => byMachine(after.status()!).get("m0")!.installsBy !== undefined);
    const message = byMachine(after.status()!).get("m0")!.message!;
    expect(message.startsWith(busy ? `waits for ${busy}; installs by ` : "waits for 1 agent to finish its step; installs by ")).toBe(true);
    await Bun.sleep(30);
    expect(fake.updated).toEqual([]);
    expect(fake.held).toEqual([]);

    fake.hosted.set("m0", [HOSTED, 0]);
    delete fake.facts[0]!.busy;
    await resumed;
    expect(byMachine(after.status()!).get("m0")!.state).toBe("done");
  }
  expect(busyWords(1, 2, 1)).toBe("1 live session and 2 approved commands and 1 check");
  expect(busyWords(0, 0, 0)).toBeUndefined();
});

test("without scopes, or across a host protocol change, agents are held as before", async () => {
  for (const hosted of [undefined, HOSTED + 1]) {
    const dir = join(home.dir, `k${hosted ?? 0}`);
    const fake = new Fake(dir, [{ name: "builder" }]);
    fake.holds = 2;
    if (hosted !== undefined) fake.hosted.set("m0", [hosted, 0]);
    const { after, resumed } = await restarted(dir, fake);
    await until(() => byMachine(after.status()!).get("m0")!.agents === 2);
    await Bun.sleep(30);
    expect(fake.updated).toEqual([]);
    expect(fake.held.length).toBeGreaterThan(0);
    fake.holds = 0;
    await resumed;
    expect(byMachine(after.status()!).get("m0")!.state).toBe("done");
  }
});

// The update that installs the hub without cloud machines was planned by one with them: its cloud machines' parts,
// skipped as asleep, are of machines this hub no longer has. They neither show nor make the update partial.
test("a run an older workspace planned drops its cloud machines' asleep parts as it loads", () => {
  const dir = join(home.dir, "gone");
  require("node:fs").mkdirSync(join(dir, "update"), { recursive: true });
  const at = new Date(0).toISOString();
  const asleep = "asleep: it takes the workspace's build when it wakes";
  const parts = [
    { part: "hub", name: "the workspace", from: OLD, state: "done" },
    { part: "node", machineId: "m0", name: "builder", from: OLD, state: "done" },
    { part: "node", machineId: "boat-1", name: "boat-1", from: OLD, state: "skipped", message: asleep },
    { part: "claude", machineId: "boat-1", name: "boat-1", from: "2.1.310", state: "skipped", message: asleep },
  ];
  writeFileSync(join(dir, "update", "run.json"), JSON.stringify({ id: "U0", channel: "edge", to: NEW, startedAt: at, finishedAt: at, auto: true, parts }));
  const run = new Updates(join(dir, "update"), { now: () => 0 }, defaultTiming()).status()!;
  expect(run.parts.map((p) => p.machineId ?? p.part)).toEqual(["hub", "m0"]);
  expect(lastAutoOf(run)).toMatchObject({ result: "done" });
});

test("the workspace waits on a restarting node past its watcher's longest wait, so a build put back reads put back", () => {
  // A new node build that never links is put back only at the watcher's cap: a shorter wait here called it failed, and
  // automatic updates sent it the same build again 10 minutes later.
  expect(defaultTiming().nodeRestart).toBeGreaterThan(WATCH_MAX_MS);
});

test("a node waits 2 minutes at most by default", () => {
  expect(defaultTiming().drain).toBe(120_000);
  const dir = join(home.dir, "l");
  const u = new Updates(join(dir, "update"), { now: () => 0 }, defaultTiming());
  expect(u.settings().drainMinutes).toBe(2);
});

// 9 Nov: Rust nodes woke to the Bun hub of the same version, counted as current, and never switched. A node on the
// other flavour is behind whatever its version: the next update sends it the hub's build, flavour named, and it counts
// as current only once it runs Bun. A node that names no flavour (older than any hub that sends one) is taken at its
// version.
test("a Rust-reporting node is behind a Bun workspace of its version, and told to switch to Bun", async () => {
  const dir = join(home.dir, "flavour");
  const fake = new Fake(dir, [
    { name: "builder-2", version: NEW, flavour: "rust", claude: "2.1.314 (Claude Code)" },
    { name: "builder-3", version: NEW, claude: "2.1.314 (Claude Code)" },
  ]);
  fake.version = NEW;
  const u = updatesIn(dir, fake);
  u.setSettings(true, undefined);
  expect(u.autoAt()).toBe(fake.now);

  u.start(undefined, true);
  await until(() => u.status()?.finishedAt !== undefined);
  expect(fake.sent).toEqual([{ version: NEW, channel: "stable", flavour: "bun" }]);
  expect(fake.facts[0]!.flavour).toBe("bun");
  // No flavour said: current at the hub's version, never asked.
  expect(fake.updated).toEqual(["m0"]);
  expect(u.autoAt()).toBeUndefined();
});

// A node from before flavours (every live one when this shipped) ignores the hub's flavour, installs its own flavour of
// the hub's build and comes back naming it. That isn't a failed update put back: the run asks it again, and it switches
// in the same run.
test("a node from before flavours comes back as build_rust and switches to Bun in the same run", async () => {
  const dir = join(home.dir, "before-flavours");
  const fake = new Fake(dir, [{ name: "builder-2" }]);
  fake.ownFlavour.set("m0", "rust");
  const { after, resumed } = await restarted(dir, fake);
  await until(() => after.status()?.finishedAt !== undefined);
  expect(byMachine(after.status()!).get("m0")!.state).toBe("done");
  expect(fake.updated).toEqual(["m0", "m0"]);
  expect(fake.sent.map((u) => u.flavour)).toEqual(["bun", "bun"]);
  expect(fake.facts[0]!.flavour).toBe("bun");
  await resumed;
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

test("lead turns that fail twice with none ending well fail the self-check, but never the provider's failures, which the workspace notes", async () => {
  const turns = (completed: number, failed: number, provider = 0): LeadTurns => ({
    completed,
    failed,
    why: failed > 0 ? ["its claude exited"] : [],
    provider,
    providerWhy: provider > 0 ? ["a sign-in refused"] : [],
  });
  for (const [name, t, working, state, message] of [
    ["two-exited", turns(0, 2), 1, "rolled_back", `${NEW} failed its self-check (2 lead turns failed (its claude exited) and none ended well), so ${OLD} was put back`],
    ["one-ended", turns(1, 2), 1, "done", `runs ${NEW}`],
    ["running", turns(0, 0), 1, "done", `runs ${NEW}`],
    ["idle", turns(0, 0), 0, "done", `runs ${NEW}`],
    ["provider", turns(0, 0, 3), 0, "done", `runs ${NEW}; 3 lead turns failed for the provider's reasons (a sign-in refused), which a build can't cause`],
  ] as const) {
    const dir = join(home.dir, `lead-${name}`);
    const fake = new Fake(dir, []);
    fake.leadTurns = { mark: () => 0, since: () => t, working: () => working };
    const u = updatesIn(dir, fake, { leadCheck: 20 });
    u.start(undefined, true);
    await until(() => fake.plans.length === 1);
    writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
    fake.version = NEW;
    const after = updatesIn(dir, fake, { leadCheck: 20 });
    const clock = setInterval(() => (fake.now += 5), 1);
    await after.resume();
    clearInterval(clock);
    expect(byMachine(after.status()!).get("")).toMatchObject({ state, message });
  }
});

test("a lead's turn counts against a build unless its own error class is the provider's", () => {
  const failed = (cls: string, more: Record<string, unknown> = {}) => leadEnd("thread.failed", { error: { class: cls, message: "boom" }, ...more }, "m1");
  expect(leadEnd("thread.completed", {}, "m1")).toEqual({ end: "completed" });
  for (const cls of ["auth", "usage_limit", "rate_limit", "pool_exhausted", "overloaded"]) expect(failed(cls)?.end).toBe("provider");
  expect(failed("process_exited")).toEqual({ end: "failed", why: "its claude exited" });
  expect(failed("other")).toEqual({ end: "failed", why: "a fatal error" });
  expect(failed("network")?.end).toBe("failed");
  expect(failed("invalid_request")?.end).toBe("failed");
  // A stall counts whatever its error says; a person's stop doesn't count at all.
  expect(failed("overloaded", { reason: "stalled" })).toEqual({ end: "failed", why: "it stalled" });
  expect(leadEnd("thread.interrupted", { endCause: "requested" }, "m1")).toBeUndefined();
  expect(leadEnd("thread.interrupted", { endCause: "node_restarted" }, "m1")).toEqual({ end: "failed", why: "its machine's link dropped" });
});

test("the first ring's workspace (ring first) passes its self-check on a build and tells nobody: its run passes the build", async () => {
  const dir = join(home.dir, "ring");
  const fake = new Fake(dir, []);
  fake.version = "0.0.0-edge.202611231406.4+5877c50";
  const version = "0.9.4+20261124.5877c50";
  fake.published = [version, build];
  require("node:fs").mkdirSync(join(dir, "update"), { recursive: true });
  writeFileSync(join(dir, "update", "settings.json"), JSON.stringify({ ring: "first", reportTo: "unlaboredlabs/fleetd" }));
  const u = updatesIn(dir, fake);
  u.start(undefined, true);
  await until(() => fake.plans.length === 1);
  writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: "runs it" }));
  fake.version = version;
  const after = updatesIn(dir, fake);
  await after.resume();
  await until(() => after.status()?.finishedAt !== undefined);
  // What first-ring.ts judges: the run went to the build and the workspace's part is done.
  expect(after.status()).toMatchObject({ to: version, parts: [{ part: "hub", state: "done" }] });
});

test("after `fleetd update` put a build in place by hand, its nodes still get that build's own files from the rollout", async () => {
  const dir = join(home.dir, "by-hand");
  const fake = new Fake(dir, [{}]);
  fake.now = Date.parse("2026-11-23T12:00:00Z");
  const one = new TextEncoder().encode("fleetd 1");
  const r = rolledOut([{ build: "2026.11.23.1", version: NEW, bytes: one, passedAt: "2026-11-23T05:00:00Z" }]);
  fake.release = r.edge;
  fake.buildFeed = r.of;
  // The hub runs NEW already (installed by hand), and its target.json names an older pick.
  fake.version = NEW;
  require("node:fs").mkdirSync(join(dir, "update"), { recursive: true });
  writeFileSync(join(dir, "update", "target.json"), JSON.stringify({ version: OLD }));
  const u = updatesIn(dir, fake);
  u.start(undefined, true);
  await until(() => u.status()?.finishedAt !== undefined);
  expect(byMachine(u.status()!).get("m0")!.state).toBe("done");
  expect(fake.sent.at(-1)).toMatchObject({ version: NEW, build: "2026.11.23.1", sha256: { "fleetd-linux-x64": sha256Hex(one) } });
});

test("a node from before rollouts waits, saying why, while the workspace's build isn't the newest; it takes the newest", async () => {
  const dir = join(home.dir, "old-node");
  const fake = new Fake(dir, [{ name: "lab", canPickBuild: false }, { name: "new" }]);
  fake.now = Date.parse("2026-11-23T12:00:00Z");
  const two = new TextEncoder().encode("fleetd 2"), one = new TextEncoder().encode("fleetd 1");
  // The newest build hasn't reached this hub's bucket yet; the one before has.
  const r = rolledOut([
    { build: "2026.11.23.2", version: NEWER, bytes: two },
    { build: "2026.11.23.1", version: NEW, bytes: one, passedAt: "2026-11-23T05:00:00Z" },
  ]);
  fake.release = r.edge;
  fake.buildFeed = r.of;
  const u = updatesIn(dir, fake);
  u.start(undefined, true);
  await until(() => fake.plans.length === 1);
  writeFileSync(fake.plans[0]!.verdict, JSON.stringify({ state: "done", stage: null, message: `runs ${NEW}` }));
  fake.version = NEW;
  const after = updatesIn(dir, fake);
  await after.resume();
  const run = after.status()!;
  expect(byMachine(run).get("m0")).toMatchObject({
    state: "skipped",
    message: `its fleetd (${OLD}) only takes fleetd's newest build (${NEWER}), not the workspace's ${NEW} yet: it updates once the workspace runs the newest, or run \`fleetd update\` on lab now`,
  });
  expect(byMachine(run).get("m1")!.state).toBe("done");
  expect(fake.updated).toEqual(["m1"]);
  // Not asked again at each automatic look while the hub's build isn't the newest.
  await after.prefetch();
  expect(after.autoAt()).toBeUndefined();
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
