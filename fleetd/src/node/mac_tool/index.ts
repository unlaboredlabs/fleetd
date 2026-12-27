// The agents' Mac on a node: on the agents' Mac itself (node.json
// `agentsMac`), the hub's `mac_call`s go to the host and their answers back as `mac_result`; on every other node, an
// agent's `fleetd mac` (the local call `mac`) goes to the client, from the agent's worktree.
//
// A Mac that runs agents (`ownMac`) is both: its agents' `mac` goes to the client, which the hub sends back to this
// same node's host (hub/machine_roles/mac.ts `macFor`), so they get its simulators and Xcode through the same steps,
// their jobs in their own worktrees. It makes its golden simulator only once an agent first asks for one.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { ToolError } from "../../shared/errors.ts";
import type { NodeAction, NodeActionResult } from "../../shared/node_link.ts";
import type { MacCallFrame } from "../../shared/screens_wire.ts";
import { CAP_AGENTS_MAC, CAP_MAC_TOOL, CAP_OWN_MAC, CAP_SCREEN_CONTROL } from "../../shared/screens_wire.ts";
import type { BrowserControlFrame, BrowserInputFrame, BrowserWatchFrame, ScreenControlFrame } from "../../shared/screens_wire.ts";
import type { HostCheck, SimModels } from "../../shared/contracts.ts";
import { hubCall, type Node, onHub, toHub } from "../browser/node.ts";
import { loadOrCreateBoxKey } from "../identity.ts";
import { type IosConfig, Simulators, supported as simulatorsHere } from "../device/ios/index.ts";
import { MacSims, SIM_IDLE } from "../device/ios/sims.ts";
import { CHECK_EVERY, MacPhone, PHONE_IDLE, phoneTools } from "../device/ios/phone.ts";
import { cameraReader, framesDir } from "../device/ios/phone_live.ts";
import { installNode, nodeBin } from "../agents_mac/tools.ts";
import { agentsMac, blocksSimulators } from "../agents_mac/index.ts";
import { SimScreens, simctlTools, type SimTools } from "../device/ios/sim_screen.ts";
import { iosDir, setDir } from "../device/ios/wrapper.ts";
import { macDir } from "../desktop/mac/agent_desktop.ts";
import { pinSelf } from "../self_exe.ts";
import { homeDir } from "../util.ts";
import { writeActivity, type Activity } from "./activity.ts";
import { type MacCall, MacClient, worktreeOf } from "./client.ts";
import { answerAsk, BUILD_ROOM, holdersPath, readHolders, reservedBytes, reserveMacBoot } from "./disk.ts";
import { eraseIdleSims, FLOOR, Host, LOW_FREE, pruneTaskSimulators, pruneUnavailableSims } from "./host.ts";
import { macBuilds } from "./protocol.ts";
import { programs } from "./leftovers.ts";
import { purgeIndex, workRoot } from "./spotlight.ts";
import { memTotal } from "../build_slots.ts";
import { binDir, installShim, launchEnv, refreshForwarders, removeForwarder } from "./shim.ts";

export { worktreeOf } from "./client.ts";

/** Whether this node is the agents' Mac (agents_mac/mod.rs `is_agents_mac`). */
export const isAgentsMac = (node: Node) => (node.config as { agentsMac?: boolean }).agentsMac === true;
/** Whether this node is a Mac that runs agents and lends them its own `mac` tool: any Mac but the agents' Mac and the
 * hub's runner. */
export const isOwnMac = (node: Node, platform = process.platform) => platform === "darwin" && !isAgentsMac(node) && node.config.runner !== true;

/** The folder the node started a session in, from its record; undefined where the node has no sessions. */
export function startedIn(node: Node, session: string): string | undefined {
  try {
    return node.area("sessions").sessionCwd(session);
  } catch {
    return undefined;
  }
}

// Agents' folders live in `~/work`, moved out of the Mac's search index (spotlight.ts `workRoot`).
// A Mac that runs agents keeps them under its node's home instead: `~/work` there is the person's own. So is Xcode's
// own DerivedData, which only the agents' Mac sweeps (`xcodeData`): on a person's Mac its builds are theirs.
export const host = (node: Node, given?: Host) =>
  node.area("mac_tool.host", (n) => {
    if (given) return given;
    if (!isAgentsMac(n)) {
      const h = new Host(join(n.home, "mac", "work"), loadOrCreateBoxKey(n.home));
      if (process.platform === "darwin") h.pruneTaskSims = (tasks, recorded, skip) => pruneTaskSimulators(tasks, recorded, skip);
      return h;
    }
    const h = new Host(process.platform === "darwin" ? workRoot(homeDir()) : join(homeDir(), "work"), loadOrCreateBoxKey(n.home));
    h.xcodeData = join(homeDir(), "Library", "Developer", "Xcode", "DerivedData");
    h.cacheHome = homeDir();
    h.holdersFile = holdersPath(n.home);
    h.extraHolders = [[setDir(n.home), "fleetd's simulators"]];
    if (process.platform === "darwin") {
      h.programs = programs;
      h.pruneUnavailableSims = () => pruneUnavailableSims();
      h.eraseIdleSims = (keep) => eraseIdleSims(keep);
      h.purgeIndex = purgeIndex;
      const caches = Bun.spawnSync(["/usr/bin/getconf", "DARWIN_USER_CACHE_DIR"]).stdout.toString().trim();
      if (caches) h.moduleCache = join(caches, "clang", "ModuleCache");
      h.pruneTaskSims = (tasks, recorded, skip) => pruneTaskSimulators(tasks, recorded, skip);
    }
    return h;
  });
export const client = (node: Node) =>
  node.area("mac_tool.client", (n) => new MacClient({ home: n.home, call: (op, args, opts) => hubCall(n, op, args, opts) }, () => [join(binDir(n.home), "mac")]));
/** The command agents' `mac` runs: this node's own binary, pinned once per node. */
export const self = (node: Node) => node.area("mac_tool.self", (n) => pinSelf(n.home));

export function start(node: Node): void {
  if (isAgentsMac(node)) {
    // As agents_mac/mod.rs `capabilities`: the agents' Mac, and its tool where the Mac is one (macOS).
    node.area("caps").contribute(() => [CAP_AGENTS_MAC, ...(process.platform === "darwin" ? [CAP_MAC_TOOL, CAP_SCREEN_CONTROL] : [])]);
    const h = host(node);
    // The agents' Mac lends iOS simulators while its tool is on (agents_mac.rs `ios_config`: opted in).
    const ios = { ...((node.config.ios ?? {}) as IosConfig), enabled: true };
    if (simulatorsHere() && !h.sims) startSims(node, h, new Simulators(node.home, ios), simSetting(node));
    if (process.platform === "darwin" && !h.phone) startPhone(node, h);
    answerCalls(node, h);
    startHousekeeping(node, h);
    return;
  }
  if (isOwnMac(node)) startOwnMac(node);
  // Every agent session here gets `mac` first on its PATH, and the forwarding agent-device while it holds a simulator.
  const pinned = self(node);
  void (async () => {
    await installShim(node.home, pinned);
    await refreshForwarders(node.home);
  })().catch((e) => console.warn(`${new Date().toISOString()} WARN the agents' \`mac\` command was not written {"error":${JSON.stringify(String(e))}}`));
  node.area("launch").contribute({
    env: (thread, path) => launchEnv(node.home, thread, path),
    ended: (thread) => removeForwarder(node.home, thread),
  });
  const c = client(node);
  node.area("local").on("mac", async (session, frame) => {
    try {
      if (!session) throw new ToolError("forbidden", "The agents' Mac is for agents' sessions, and this call comes from none.");
      const call = frame.call as unknown as MacCall;
      return { result: { op: "mac", ...(await c.call(session, await worktreeOf(String(frame.cwd ?? "/"), startedIn(node, session)), call)) } };
    } catch (e) {
      return { error: e instanceof ToolError ? e.toJSON() : { code: "failed", message: (e as Error).message } };
    }
  });
}

/** node.json's `mac.simulators`, where an older setup set it: the machine's screens settings come first. */
const simSetting = (node: Node) => {
  const setting = Number((node.config.mac as { simulators?: unknown } | undefined)?.simulators);
  return Number.isInteger(setting) && setting > 0 ? setting : undefined;
};

/** The hub's `mac_call`s to the host, their answers back as `mac_result`. Its jobs' builds wait their turn for the
 * Mac's build slots (`buildSlots`). */
function answerCalls(node: Node, h: Host): void {
  h.linked = () => node.area("link").current !== undefined;
  try {
    h.builds = buildSlots(node.home, self(node));
  } catch (e) {
    console.warn(`${new Date().toISOString()} WARN the Mac's build slots were not set up: builds run at once {"error":${JSON.stringify(String(e))}}`);
  }
  onHub(node, "mac_call", (f) => {
    const frame = f as unknown as MacCallFrame;
    void h.answer(frame).then((answer) => toHub(node, { t: "mac_result", ...answer }));
  });
}

/**
 * A Mac that runs agents lends them its own tool: the hub sends its agents' steps back here (`own_mac`), their jobs
 * run in their worktrees, and its simulators make their golden at the first `mac sim start` (or a person's iPhone),
 * never just because the node started. agent-device runs on the node's PATH's Node.js, else on a pinned one it
 * installs then.
 */
function startOwnMac(node: Node): void {
  node.area("caps").contribute(() => [CAP_OWN_MAC, CAP_SCREEN_CONTROL]);
  const h = host(node);
  h.own = node.config.machineId;
  if (simulatorsHere()) {
    const ios = { ...((node.config.ios ?? {}) as IosConfig), enabled: true };
    startSims(node, h, new Simulators(node.home, ios, { lazy: true, beforePrepare: () => withNode(node.home) }), simSetting(node));
  }
  if (!h.phone) startPhone(node, h);
  answerCalls(node, h);
  startHousekeeping(node, h, false);
}

/** Node.js for agent-device: the node's own PATH's where it has one, else the pinned one (agents_mac/tools.ts),
 * installed once and put last on the node's PATH. */
const nodeReady = new Map<string, Promise<void>>();
function withNode(home: string): Promise<void> {
  let ready = nodeReady.get(home);
  if (!ready) {
    ready = (async () => {
      const pinned = nodeBin(home);
      if (!(process.env.PATH ?? "").split(":").includes(pinned)) process.env.PATH = `${process.env.PATH ?? "/usr/bin:/bin"}:${pinned}`;
      if (Bun.which("node")) return;
      try {
        await installNode(home);
      } catch (e) {
        console.warn(`${new Date().toISOString()} WARN Node.js for agent-device was not installed {"error":${JSON.stringify(String(e))}}`);
      }
    })();
    nodeReady.set(home, ready);
  }
  return ready;
}

/** Gives the host its simulators, ending those nobody used for SIM_IDLE while the node runs, and holding the set to the
 * Mac's budget (MacSims `enforce`). */
export function startSims(node: Node, h: Host, simulators: Simulators, setting?: number): MacSims {
  const sims = new MacSims(node.home, simulators, setting);
  h.sims = sims;
  sims.cap = h.simCap;
  sims.space = { free: () => h.free(), make: (needed) => h.makeSimRoom(needed), holders: () => readHolders(holdersPath(node.home)) };
  // Don't refill a released simulator with another while the Mac is trying to free disk space.
  if (isAgentsMac(node)) {
    const setup = agentsMac(node)!;
    setup.onHealth = (current) => simulators.setBlock(blocksSimulators(current));
    simulators.setBlock(blocksSimulators(setup.health()));
    sims.diskRoom = () => h.free() >= LOW_FREE;
    sims.diskFull = () => h.free() < FLOOR;
    simulators.reserveBoot = (ahead) => {
      if (ahead && sims.queue.names(Date.now()).length) return undefined;
      return reserveMacBoot(node.home, () => h.free(), ahead ? "ahead" : "requested");
    };
  }
  sims.screens = simScreens(node, simctlTools(simulators.clones, join(iosDir(node.home), "shots")));
  const screens = sims.screens;
  node.area("link").onEnded(() => screens.disconnect());
  // A screen's video starting is kept at once: a node that dies without its stop still leaves it to the next.
  screens.changed = () => sims.save();
  // The simulators the node before left held are their agents' again, screens too, before the sweep below looks for
  // recordings a stopped node left; the pool starts once they are known.
  void sims.adopt();
  // A person's input and controls keep the simulator they use, as an agent's steps do.
  screens.used = (agent) => sims.touch(agent);
  // The Mac's iPhone records its lends in the same folder: the sweep leaves them while they go on.
  screens.others = () => h.phone?.screens?.recording() ?? [];
  void screens.housekeep();
  sweeps.set(
    h,
    setInterval(() => {
      sims.endIdle(SIM_IDLE);
      // No more simulators booted in the node's set than the Mac's budget: a warm clone over it, or one none of fleetd's.
      sims.enforce().catch((e: unknown) => console.warn(`${new Date().toISOString()} WARN the Mac's simulators were not held to its budget {"error":${JSON.stringify(String(e))}}`));
      void screens.housekeep();
    }, 60_000),
  );
  // The doctor's iOS row (load.rs `ios`): no Xcode, no Node.js, the golden being made or why it failed, or ready.
  // The simulators a person may start here (screen_open kind ios), read again every MODELS_EVERY.
  let models: SimModels | undefined;
  let modelsAt = 0;
  const readModels = () => {
    if (Date.now() - modelsAt < MODELS_EVERY) return;
    modelsAt = Date.now();
    sims.models().then(
      (m) => (models = m),
      () => (modelsAt = 0),
    );
  };
  node.area("hb").contribute((hb) => {
    const ios = simulators.health();
    if (hb.load && ios) (hb.load as Record<string, unknown>).ios = ios;
    if (!hb.load || !simulators.offered()) return;
    readModels();
    // A Mac that runs agents is ready for a person's iPhone before its golden is made: their start waits for it.
    hb.load.hosts = [...(hb.load.hosts ?? []), iosHost(simulators.startable(), models && { ...models, live: sims.inUse(), max: sims.budget() })];
  });
  return sims;
}

/** How often the Mac reads its simulator models again (a new Xcode or runtime). */
export const MODELS_EVERY = 300_000;

/** The Mac's `ios` line: people start simulators here once its golden is made and it has read its models. */
export function iosHost(usable: boolean, models: SimModels | undefined): HostCheck {
  if (usable && models && models.models.length > 0) {
    return { host: "ios", ready: true, detail: `${models.models.length} iPhone and iPad models`, idleMinutes: 30, sims: models };
  }
  return { host: "ios", ready: false, off: "installing", detail: "the Mac's simulators are getting ready", idleMinutes: 30, ...(models ? { sims: models } : {}) };
}
const sweeps = new WeakMap<Host, Timer>();

/**
 * Each simulator's screen (sim_screen.ts): reported to the hub in its agent's name, and the hub's live view and
 * takeover for its ids; every other id goes on to the handler before (the Mac screen's, the browser broker's).
 */
function simScreens(node: Node, tools: SimTools): SimScreens {
  const screens = new SimScreens(
    node.home,
    { hub: (thread, cwd, op, args) => hubCall(node, op, args, { threadId: thread, cwd }), send: (frame) => toHub(node, frame) },
    tools,
  );
  const link = node.area("link");
  const ours = (f: unknown) => screens.byId(String((f as { sessionId?: unknown }).sessionId)) !== undefined;
  for (const [tag, mine] of [
    ["browser_watch", (f: unknown) => screens.watch(f as BrowserWatchFrame)],
    ["browser_input", (f: unknown) => screens.input(f as BrowserInputFrame)],
    ["browser_control", (f: unknown) => screens.control(f as BrowserControlFrame)],
    [
      "screen_control",
      (f: unknown) => void screens.screenControl(f as ScreenControlFrame).then((answer) => toHub(node, { t: "screen_control_result", ...answer })),
    ],
  ] as const) {
    const before = link.handler(tag);
    link.on(tag, (frame, ctx) => {
      if (ours(frame)) mine(frame);
      else if (before) before(frame, ctx);
      // A control for a screen the Mac doesn't have: the hub hears so at once.
      else if (tag === "screen_control") toHub(node, { t: "screen_control_result", ...noScreen(frame as unknown as ScreenControlFrame) });
    });
  }
  node.area("hb").contribute((hb) => {
    hb.steps.push(...screens.steps.list());
  });
  return screens;
}

/**
 * Gives the host the Mac's real iPhone (phone.ts): off until the hub says the Mac's switch is on (`mac_sims`' `phone`,
 * each `mac_call`'s), then read every CHECK_EVERY, its lends' screens shown and taken over as the simulators' are, a
 * lend nobody stepped in for PHONE_IDLE ended, and what the Mac sees of it sent with each heartbeat.
 */
export function startPhone(node: Node, h: Host): MacPhone {
  const phone = new MacPhone(node.home);
  h.phone = phone;
  const frames = framesDir(node.home);
  phone.camera = cameraReader(frames);
  phone.screens = simScreens(node, phoneTools(phone, join(iosDir(node.home), "shots"), frames));
  phone.screens.used = (agent) => phone.touch(agent);
  phoneTimers.set(
    h,
    setInterval(() => {
      if (!phone.on) return;
      void phone.look().catch((e: unknown) => console.warn(`${new Date().toISOString()} WARN the Mac didn't read its iPhone {"error":${JSON.stringify(String(e))}}`));
      phone.endIdle(PHONE_IDLE);
    }, CHECK_EVERY),
  );
  node.area("hb").contribute((hb) => {
    if (hb.load && phone.on) (hb.load as Record<string, unknown>).phone = phone.report();
  });
  return phone;
}
const phoneTimers = new WeakMap<Host, Timer>();

/**
 * `node_action` mac_phone: a person's act from the Phone tab (I'm using it, Hand back, End). Its message is JSON: what
 * happened (`next`) and the phone as the Mac sees it now (`report`), which the hub shows before the next heartbeat.
 */
export function phoneAct(node: Node, action: NodeAction): NodeActionResult {
  const phone = host(node).phone;
  const act = action.act;
  if (!phone || !act) return { id: action.id, ok: false, message: JSON.stringify({ next: "This Mac has no iPhone to lend." }) };
  try {
    let next: string;
    if (act.act === "use") next = phone.use(act.key, act.name, act.projectId);
    else if (act.act === "hand_back") next = phone.handBack(act.key, act.name) ? "You handed the iPhone back." : "You had nothing to hand back.";
    else {
      const holder = phone.holder;
      next = holder && phone.end(holder.agent, `${act.name} ended the lend`) ? "The lend ended: the next in line has the iPhone." : "Nobody holds the iPhone.";
    }
    return { id: action.id, ok: true, message: JSON.stringify({ next, report: phone.report() }) };
  } catch (e) {
    return { id: action.id, ok: false, message: JSON.stringify({ next: (e as Error).message }) };
  }
}

/** The answer to a control for a screen this node doesn't have. */
export const noScreen = (frame: ScreenControlFrame) => ({
  id: frame.id,
  error: { code: "not_found" as const, message: `Screen ${frame.sessionId} isn't live here any more.` },
});

/** The command a build on the Mac waits in (host.ts XCODEBUILD): a heavy-run slot of the Mac's own (heavy_slots.ts),
 * as many as `macBuilds` sizes from its cores and memory, under `<node home>/heavy-slots`. */
export function buildSlots(home: string, exe: string[], cores = availableParallelism(), mem = memTotal()): { slot: string; jobs: number } {
  const { slots, jobs } = macBuilds(cores, mem);
  const quoted = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  const slot = join(home, "mac", "build-slot");
  mkdirSync(dirname(slot), { recursive: true });
  const script = `#!/bin/sh\n# fleetd's: a build on the Mac waits its turn for one of its ${slots} build slots.\nexec ${exe.map(quoted).join(" ")} heavy-slot --slots ${slots} ${quoted(home)} "$@"\n`;
  if (!existsSync(slot) || readFileSync(slot, "utf8") !== script) writeFileSync(slot, script, { mode: 0o755 });
  return { slot, jobs };
}

/** How often the Mac looks for old folders and builds, and for a disk short of room (host.ts `housekeep`): a cold
 * iOS build writes gigabytes in minutes. */
export const SWEEP_EVERY = 10 * 60_000;
/** How often the Mac looks for a change to the menu bar's activity. */
export const ACTIVITY_EVERY = 2_000;
const housekeeping = new WeakMap<Host, Timer[]>();

/** The Mac's own upkeep while the node runs (host.rs `Host::start`): old folders and builds swept, and caches freed
 * while the disk is short, now and every SWEEP_EVERY; what agents do on it written for the menu bar whenever it
 * changes (activity.rs). */
function startHousekeeping(node: Node, h: Host, macScreen = true): void {
  // The jobs a node before started are their agents' again (they outlive it); its Mac screen sessions' folders go
  // (they don't).
  h.adoptJobs();
  if (macScreen) rmSync(join(macDir(node.home), "sessions"), { recursive: true, force: true });
  // One sweep at a time (host.ts `housekeep`): a slow one (a big build's folder, a mirror's gc) is never started again under itself.
  const clean = () => {
    h.housekeep()
      .then((gone) => gone.length > 0 && console.info(`${new Date().toISOString()} INFO the Mac swept ${gone.join(", ")}`))
      .catch((e) => console.warn(`${new Date().toISOString()} WARN the Mac's agent folders were not swept {"error":${JSON.stringify(String(e))}}`));
  };
  const ask = () =>
    void answerAsk(node.home, () => h.makeRoom(BUILD_ROOM + reservedBytes(node.home))).catch((e: unknown) => console.warn(`${new Date().toISOString()} WARN the Mac made no room for a build {"error":${JSON.stringify(String(e))}}`));
  // A node that stopped mid-sweep left its answer unfinished.
  rmSync(join(node.home, "mac", "room-asked"), { force: true });
  let last: Activity | undefined;
  const write = () => (last = writeActivity(node.home, h.activity(), last));
  clean();
  write();
  housekeeping.set(h, [setInterval(clean, SWEEP_EVERY), setInterval(write, ACTIVITY_EVERY), setInterval(ask, ACTIVITY_EVERY)]);
}

/** `mac_ended`: report candidates first; only a fresh confirmation for one task can remove its folder. */
export async function ended(node: Node, action: NodeAction): Promise<NodeActionResult> {
  if (action.waitsChecked !== true) return { id: action.id, ok: false, message: "Mac folders kept: the workspace didn't check for waiting tasks" };
  const tasks = action.tasks ?? [];
  const ciBuilds = action.ciBuilds ?? [];
  if (action.confirmed !== true) {
    const readyTasks = await host(node).prepareEnded(tasks, Date.now(), ciBuilds, action.leftBehind === true);
    const message = `the Mac checked ${tasks.length} ended tasks and ${ciBuilds.length} remote CI waits, ${readyTasks.length} folders ready for confirmation`;
    console.info(`${new Date().toISOString()} INFO ${message}`);
    return { id: action.id, ok: true, message, readyTasks };
  }
  if (tasks.length + ciBuilds.length !== 1) return { id: action.id, ok: false, message: "Confirm one task at a time" };
  if (ciBuilds.length) {
    const removed = await host(node).ended(ciBuilds[0]!, Date.now(), true);
    return { id: action.id, ok: true, message: removed.length ? "removed idle DerivedData" : "kept build" };
  }
  const gone = await host(node).ended(tasks[0]!);
  return { id: action.id, ok: true, message: gone.length === 0 ? "no ended task's folder here" : `removed ${gone.join(", ")}` };
}

/** The jobs and simulators the Mac lent run on past its node, for the next node to take over. */
export async function stop(node: Node): Promise<void> {
  if (!isAgentsMac(node) && !isOwnMac(node)) return;
  const h = host(node);
  h.stop();
  const setup = agentsMac(node);
  if (setup) delete setup.onHealth;
  clearInterval(sweeps.get(h));
  for (const t of housekeeping.get(h) ?? []) clearInterval(t);
  clearInterval(phoneTimers.get(h));
  await h.sims?.stop();
  await h.phone?.shutdown();
}
