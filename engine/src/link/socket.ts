// One machine's socket on /node/link, as the hub's hub/link/server.ts speaks it to an unchanged node: the
// challenge and the signed hello, enrollment or the enrolled key, the welcome, compression both ways for a node
// that asks, heartbeats down and up, the runner check, and every frame the node sends after that.
//
// What the hub keeps per socket stays per socket here (the nonce, the timers, the outbox, the deflate streams): a
// socket never leaves the instance that accepted it. What the hub keeps per machine is in rows (./rows.ts), and
// the hello's checks and the welcome's writes are one transaction as the team: a refused node leaves nothing
// behind, and a code is burned only with the link it bought. The silence timer is the socket's: when no frame came
// for 45 s the holder marks the machine offline and closes with 4008; a link whose instance died is marked by the
// `link.silence` job instead (./area.ts).
//
// A node's frames are handled one after another, and the handlers other areas register for a tag are awaited in
// that order, so what a machine said is written in the order it said it. They must be short: a frame's handler
// holds up the heartbeat behind it. Only a lead call runs beside the frames, as on the hub, and a batch of spans,
// once the frames before it are written.
import { PROTOCOL_VERSION } from "fleetd/contracts";
import { Deflater, Inflater, MIN_DEFLATE_BYTES } from "fleetd/hub/link/deflate";
import { BadFrames, FrameError, undecodable } from "fleetd/hub/link/frames";
import { isoMs } from "fleetd/hub/store/time";
import {
  CAP_LINK_DEFLATE,
  CLOSE,
  closeReason,
  HEARTBEAT_TIMEOUT_SECS,
  HUB_CAP_BROWSER_GONE,
  HUB_CAP_LINK_DEFLATE,
  HUB_CAP_OWN_ONLY,
  HUB_CAP_SESSION_ROUTE,
  HUB_CAP_TASK_PLACEMENT,
  HUB_CAP_TASK_SIZE,
  type HubFrame,
  type NodeBusy,
  type NodeFrame,
  type NodeHello,
  type NodeLoad,
  notEnrolledReason,
  protocolBehind,
  removedReason,
  REPLY_TAGS,
} from "fleetd/shared/node_link";
import { verifyEd25519 } from "fleetd/shared/upgrade_proof";
import { NODE_TO_HUB, type NodeToHubTag } from "fleetd/shared/wire_tags";
import { type AreaSocket, type CallRuns, type Channel, failure, limitRefusal, perInstance, refusal, sendText, type Service, type Tx } from "../area.ts";
import { computersAt, noteTraffic } from "../plugs.ts";
import { machineLinked } from "../plugs/frame.ts";
import { Turns, TurnsBy } from "../artifacts/turns.ts";
import { inTurns, type Turn } from "../db.ts";
import { queueNodeUpdate } from "../machines/node_update.ts";
import { tellSims } from "../machines/roles.ts";
import { hasPersonalComputers } from "../personal/store.ts";
import { executors } from "../tasks/executor/index.ts";
import { enrollNode, KEY_MISMATCH, nodeKey, removedKey, setFingerprint, Unauthorized } from "./enrol.ts";
import { LEAD_CALL_ONCE } from "../leads/once.ts";
import { links } from "./links.ts";
import { opened, type Proven, proven, release } from "./proof.ts";
import { applyRunner, heartbeat, markOffline, type RunnerInfo, slept, unlink, welcome } from "./rows.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { CAP_AGENTS_MAC, CAP_BROWSER_POLICY, CAP_OWN_MAC } from "fleetd/shared/screens_wire";
import { isAwake } from "../awake.ts";

// The Claude accounts' hand-off to the runner reaches the vault, which reaches this area back: it loads at its first use.
const claudeRunner = () => import("../vault/claude_runner.ts");
const secretSpread = () => import("../vault/secret_spread.ts");
const sharedKept = () => import("../share_links/kept.ts");

/**
 * The largest frame a node may send once inflated: a plain frame's (MAX_FRAME_BYTES, src/instance.ts).
 */
const MAX_INFLATED = 32 << 20;
/**
 * The lead calls one link may have under way; past them a call is refused at once. A machine's agents make a few at a
 * time each, and one that waits (on a person, a file's pieces) holds its place: room for many agents at once, and a
 * bound on what a node's burst holds (a chat_file collects up to 25 MiB).
 */
const LEAD_CALLS_PER_LINK = 32;
/** The runner is asked again every fourth heartbeat, a minute apart. */
const RUNNER_CHECK_EVERY = 4;
/** WebSocket's "Internal Error": the service failed, not the node, which dials again as after any lost link. */
const INTERNAL_ERROR = 1011;
/** "Try Again Later": the team has as many sockets open as its limit; the node backs off and dials again. */
const TRY_LATER = 1013;
const NODE_TAGS: ReadonlySet<string> = new Set(NODE_TO_HUB);
/**
 * A frame this big (as JSON) may take seconds on a slow link: a heartbeat with `bulk` (its length) goes right before it,
 * so a node, which hears a frame only once it is whole and gives a quiet link up after 12 s, waits for it instead (the
 * hub's link `write`). Counted in UTF-8 bytes, what crosses the wire: a frame of non-ASCII text is longer than its
 * characters. fleetd/shared/node_link's LINK_BULK_BYTES is the same number; older nodes ignore the field.
 */
export const LINK_BULK_BYTES = 64 * 1024;
/**
 * The welcome's word for it ("I send a `bulk` heartbeat before a big frame"): a node gives a quiet link up at 12 s only
 * when its hub says so, and keeps 30 s otherwise. fleetd/shared/node_link's HUB_CAP_LINK_BULK is the same word.
 */
export const HUB_CAP_LINK_BULK = "link_bulk";

/**
 * The database turns of this instance's lead calls, as the jobs loop keeps its own: half the pool for every team's
 * calls and a quarter for one team's, so a machine's burst waits behind itself and leaves the pool to the others.
 */
const leadTurns = perInstance((service) => {
  const all = new Turns(Math.max(1, Math.floor(service.config.poolMax / 2)));
  const teams = new TurnsBy(Math.max(1, Math.floor(service.config.poolMax / 4)));
  return (team: string): Turn =>
    (open) =>
      teams.run(team, () => all.run(open));
});

/** A link refused: the code and reason its close carries. */
export class Refused extends Error {
  constructor(
    readonly code: number,
    readonly reason: string,
  ) {
    super(reason);
  }
}

type State = {
  /** The service's clock, for a heartbeat `write` sends of itself (LINK_BULK_BYTES). */
  now: () => number;
  /** Wire byte counter for host traffic telemetry. */
  onBytes: (kind: "screens" | "websockets", bytes: number) => void;
  nonce: string;
  phase: "hello" | "linked" | "closed";
  machineId?: string;
  linkId?: number;
  beats: number;
  runnerCheck?: symbol;
  badFrames: BadFrames;
  /** When its last frame came, for the row once the socket closes. */
  lastFrameMs: number;
  /** Frames going out, in order: a short one never overtakes one still deflating. */
  outbox: Promise<void>;
  deflater?: Deflater;
  inflater?: Inflater;
  helloTimer?: Timer;
  heartbeat?: Timer;
  silence?: Timer;
  detach?: () => void;
  ended?: Promise<void>;
  /** Its lead calls under way. */
  leadCalls: number;
  /** Its batches of spans, stored one after another beside its other frames. */
  spans: Promise<void>;
  /** Its upgrade's proof held (./proof.ts): its place outside the waiting ones, until it is welcomed or gone. */
  proven?: Proven;
};

const stateOf = (ws: AreaSocket) => ws.data.state as State;

/** A proven socket's place goes back once it is welcomed or gone: once. */
function unprove(state: State, service: Service): void {
  if (state.proven) release(service, state.proven);
  state.proven = undefined;
}

function write(ws: AreaSocket, frame: HubFrame | Record<string, unknown>): boolean {
  const state = stateOf(ws);
  if (state.phase === "closed") return false;
  const text = JSON.stringify(frame);
  // Its UTF-8 bytes are at least its length and at most three times it: only a frame that could be big is counted.
  if (text.length * 3 >= LINK_BULK_BYTES) {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes >= LINK_BULK_BYTES) write(ws, { t: "hb", at: isoMs(state.now()), bulk: bytes });
  }
  const deflater = state.deflater;
  if (!deflater) {
    state.onBytes("websockets", Buffer.byteLength(text, "utf8"));
    return sendText(ws, text) >= 0;
  }
  state.outbox = state.outbox.then(async () => {
    if (state.phase === "closed") return;
    const payload = text.length < MIN_DEFLATE_BYTES ? text : await deflater.deflate(text);
    state.onBytes("websockets", typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength);
    ws.send(payload);
  });
  return true;
}

/** What waits to go out goes first, then what the link's end writes, then the close: the node dials again at once, and
 * its next link counts on from what this one wrote (./rows.ts `welcome`). */
function close(ws: AreaSocket, service: Service, code: number, reason: string): Promise<void> {
  const state = stateOf(ws);
  if (state.phase === "closed") return state.ended ?? Promise.resolve();
  if (code !== CLOSE.RESTART) console.info(`node link: refused code=${code} reason=${reason}`);
  const last = () => ended(ws, service);
  return state.outbox.then(last, last).then(() => ws.close(code, closeReason(reason)));
}

/** The socket is gone, or going: once, whoever notices first. */
function ended(ws: AreaSocket, service: Service): Promise<void> {
  const state = stateOf(ws);
  if (state.ended) return state.ended;
  state.ended = (async () => {
    const linked = state.phase === "linked";
    unprove(state, service);
    state.phase = "closed";
    clearTimeout(state.helloTimer);
    clearInterval(state.heartbeat);
    clearTimeout(state.silence);
    state.deflater?.close();
    state.inflater?.close();
    if (!linked) return;
    const { machineId, linkId, lastFrameMs } = state;
    // Before the detach, which ends its follows.
    const quiet = executors(service).quietHere(ws.data.team, machineId as string, linkId as number);
    state.detach?.();
    try {
      await service.db.transaction(ws.data.team, (tx) => unlink(tx, machineId as string, ws.data.connection, lastFrameMs, quiet));
    } catch (error) {
      console.error(`node link: a link's end wasn't written: ${failure(error)}`);
    }
  })();
  links(service).ending(state.ended);
  return state.ended;
}

function readHello(frame: Record<string, unknown>): NodeHello | undefined {
  const str = (v: unknown) => typeof v === "string";
  const optional = (v: unknown) => v === undefined || v === null || typeof v === "string";
  if (
    !str(frame.machineId) ||
    !/^[a-z0-9-]{1,32}$/.test(frame.machineId as string) ||
    !str(frame.name) ||
    !str(frame.nodeVersion) ||
    typeof frame.protocol !== "number" ||
    !str(frame.pubKey) ||
    frame.pubKey === "" ||
    !str(frame.sig) ||
    frame.sig === "" ||
    !optional(frame.enrollToken) ||
    !optional(frame.boxPubKey) ||
    !optional(frame.machineFingerprint) ||
    (frame.capabilities !== undefined && !(Array.isArray(frame.capabilities) && frame.capabilities.every(str)))
  ) {
    return undefined;
  }
  return frame as unknown as NodeHello;
}

/**
 * Enrolls the node with its code, or holds its key against the enrolled one. A code that names no machine settles
 * the id (./enrol.ts): the hello is rewritten to it, and the welcome tells the node. Whether it enrolled with a code
 * made for the agents' Mac.
 */
async function authenticate(tx: Tx, service: Service, hello: NodeHello): Promise<boolean> {
  const { machineId } = hello;
  const fingerprint = hello.machineFingerprint ?? undefined;
  if (hello.enrollToken) {
    try {
      const { machineId: settled, mac } = await enrollNode(tx, service.clock, hello.enrollToken, machineId, hello.pubKey, fingerprint);
      if (settled !== machineId) {
        if (hello.name === machineId) hello.name = settled;
        hello.machineId = settled;
      }
      return mac;
    } catch (error) {
      if (error instanceof Unauthorized) throw new Refused(CLOSE.UNAUTHORIZED, error.reason());
      throw error;
    }
  }
  // Held: a removal waits for this welcome, so it can't leave a machine written with no key.
  const key = await nodeKey(tx, machineId, true);
  if (!key) throw new Refused(CLOSE.UNAUTHORIZED, (await removedKey(tx, machineId, hello.pubKey)) ? removedReason(machineId) : notEnrolledReason(machineId));
  if (key.pubKey !== hello.pubKey) throw new Refused(CLOSE.UNAUTHORIZED, `${KEY_MISMATCH} ${machineId}`);
  // A node enrolled before fingerprints: its first hello since records its computer.
  if (fingerprint !== undefined && key.fingerprint === undefined) await setFingerprint(tx, machineId, fingerprint);
  return false;
}

/** The handshake: hello checked against the challenge, then the machine written and welcomed. */
async function hello(ws: AreaSocket, service: Service, text: string): Promise<void> {
  const state = stateOf(ws);
  const { team, connection } = ws.data;
  clearTimeout(state.helloTimer);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Refused(CLOSE.BAD_FRAME, "expected a hello frame");
  }
  const raw = parsed as Record<string, unknown> | null;
  const said = raw && typeof raw === "object" && raw.t === "hello" ? readHello(raw) : undefined;
  if (!said) throw new Refused(CLOSE.BAD_FRAME, "expected a hello frame");
  if (said.protocol !== PROTOCOL_VERSION) throw new Refused(CLOSE.PROTOCOL_MISMATCH, protocolBehind(PROTOCOL_VERSION, said.protocol));
  // Checked before the token, so a bad signature cannot burn someone's enroll token.
  if (!verifyEd25519(said.pubKey, state.nonce, said.sig)) throw new Refused(CLOSE.UNAUTHORIZED, "signature does not verify against the hello's key");
  const hub = links(service);
  // A hello that reached an instance on its way out: the node dials again, to another one.
  if (hub.stopping) throw new Refused(CLOSE.RESTART, "workspace restarting");
  let hubId: string;
  let welcomed: Awaited<ReturnType<typeof welcome>>;
  let personalComputers = false;
  try {
    hubId = `fleetd-${new URL(await service.hubUrl(team)).host}`;
    welcomed = await service.db.transaction(team, async (tx) => {
      const forMac = await authenticate(tx, service, said);
      // Counted from its welcome on, not before (`counts`): the team's open sockets are asked again here, and a
      // refusal leaves nothing written, its code unburned.
      const limited = refusal(service, team, { kind: "request", path: "/node/link", socket: true, signed: true });
      if (limited) throw new Refused(TRY_LATER, limited.message);
      const welcomed = await welcome(tx, service.clock, service.instance.id, connection, said, forMac);
      // On an older build than this service was made with: its update is queued (src/machines/node_update.ts).
      await queueNodeUpdate(tx, service, team, said);
      personalComputers = await hasPersonalComputers(tx);
      return welcomed;
    });
  } catch (error) {
    if (error instanceof Refused) throw error;
    // A machine more than the team may have: final, with the limit's sentence. Its code stays
    // good, so the same line joins once a machine is removed or the limit is raised.
    const limited = limitRefusal(error);
    if (limited) throw new Refused(CLOSE.UNAUTHORIZED, `${limited.message} ${limited.fix}`);
    console.error(`node link: the welcome wasn't written: ${failure(error)}`);
    // Not 4001, which a node takes as final and stops dialling on: the database didn't answer, or this instance
    // stopped meanwhile, and the node's next dial may well pass.
    throw new Refused(hub.stopping ? CLOSE.RESTART : INTERNAL_ERROR, hub.stopping ? "workspace restarting" : "fleetd could not write the link; dial again");
  }
  const { machineId } = said;
  const { linkId, quiet, replaced } = welcomed;
  if (state.phase === "closed") {
    // It hung up while the welcome was written: the row must not name a socket that is gone.
    await service.db.transaction(team, (tx) => unlink(tx, machineId, connection, service.clock.now(), quiet));
    return;
  }
  state.phase = "linked";
  unprove(state, service);
  state.machineId = machineId;
  state.linkId = linkId;
  const places = computersAt.filled() ? [HUB_CAP_TASK_PLACEMENT, HUB_CAP_TASK_SIZE] : [HUB_CAP_OWN_ONLY, HUB_CAP_TASK_PLACEMENT];
  write(ws, { t: "welcome", hubId, machineId, protocol: PROTOCOL_VERSION, capabilities: [HUB_CAP_SESSION_ROUTE, HUB_CAP_LINK_DEFLATE, LEAD_CALL_ONCE, HUB_CAP_LINK_BULK, HUB_CAP_BROWSER_GONE, ...places], ...(personalComputers ? { personalComputers: true } : {}) });
  // Compressed both ways from here on, for a node that asked.
  if (said.capabilities?.includes(CAP_LINK_DEFLATE)) {
    state.deflater = new Deflater();
    state.inflater = new Inflater(MAX_INFLATED);
  }
  const unlinked = hub.attach({ team, machineId, linkId, write: (frame) => write(ws, frame), close: (code, reason) => close(ws, service, code, reason) });
  // The machine's sessions are read off this link from here on (src/tasks/executor/index.ts).
  const unread = executors(service).attach(team, machineId, linkId, quiet);
  state.detach = () => {
    unread();
    unlinked();
  };
  state.heartbeat = setInterval(() => write(ws, { t: "hb", at: isoMs(service.clock.now()) }), hub.timings.heartbeatMs);
  touch(ws, service);
  // Read after attaching, before the node can start another relay. Only this socket gets this snapshot.
  if (said.capabilities?.includes(CAP_BROWSER_POLICY)) {
    try {
      const { activeBrowserPolicies } = await import("../browser/hosting.ts");
      const active = await service.db.transaction(team, (tx) => activeBrowserPolicies(tx, machineId));
      write(ws, { t: "browser_policy", active });
    } catch (error) {
      console.warn(`node link: could not read browser policies for ${machineId}: ${failure(error)}`);
      throw new Refused(INTERNAL_ERROR, "fleetd could not read the browser policies; dial again");
    }
  }
  // An older link on another instance: that one closes it. Its next heartbeat would find out by itself.
  if (replaced && replaced.instanceId !== service.instance.id) void service.peer(replaced.address, "/link/replaced", { team, machineId, linkId });
  checkRunner(ws, service);
  // What it hears at once: the team's hosted providers' limits and keys, as the hub's sandbox loop sends them, and
  // whether the team's Tailscale gateway is on, as its tailnet loop tells it.
  machineLinked(service, team, machineId);
  // The team's Claude accounts, sealed again to the runner's key of this link, and to a computer of the team's that
  // lacks one (the hub's claude_accounts/runner.ts).
  void claudeRunner()
    .then(({ toMachines }) => toMachines({ service, team }, machineId))
    .catch((e: unknown) => console.warn(`node link: the Claude accounts weren't handed to ${machineId}: ${failure(e)}`));
  // The team's Gemini key and 1Password tokens, sealed on by a machine holding each (the hub's claude_accounts/spread.ts).
  void secretSpread()
    .then(({ spreadSecrets }) => spreadSecrets({ service, team }, machineId))
    .catch((e: unknown) => console.warn(`node link: the Gemini key and 1Password tokens weren't handed to ${machineId}: ${failure(e)}`));
  // A Mac that lends to agents hears how many simulators it runs at once and whether agents may borrow its iPhone, as
  // the hub's mac_tool tells it as it links, before any agent asks it for one.
  if (said.capabilities?.includes(CAP_OWN_MAC) || said.capabilities?.includes(CAP_AGENTS_MAC)) {
    void import("../machines/mac_ended.ts")
      .then(({ drainMacEnds }) => drainMacEnds(service, team, machineId))
      .catch((error: unknown) => console.warn(`node link: pending Mac removals not drained on ${machineId}: ${failure(error)}`));
    tellSims(service, team, machineId);
  }
  // The dev servers its agents' open links keep, as the hub tells a machine as it links (src/share_links/kept.ts).
  void sharedKept()
    .then(({ sendKept }) => sendKept(service, team, machineId))
    .catch((e: unknown) => console.warn(`node link: ${machineId} wasn't told what it keeps: ${failure(e)}`));
  console.info(`node link: welcomed machine_id=${machineId} link_id=${linkId}`);
}

/** Any frame restarts the link's silence timer. */
function touch(ws: AreaSocket, service: Service): void {
  const state = stateOf(ws);
  state.lastFrameMs = service.clock.now();
  clearTimeout(state.silence);
  state.silence = setTimeout(() => void silent(ws, service), links(service).timings.silenceMs);
}

async function silent(ws: AreaSocket, service: Service): Promise<void> {
  const { machineId, linkId } = stateOf(ws);
  try {
    await service.db.transaction(ws.data.team, (tx) => markOffline(tx, service.clock, machineId as string, linkId));
  } catch (error) {
    console.error(`node link: a silent machine wasn't marked offline: ${failure(error)}`);
  }
  await close(ws, service, CLOSE.HEARTBEAT_TIMEOUT, `no frame for ${HEARTBEAT_TIMEOUT_SECS} s`);
  console.info(`node link: machine offline machine_id=${machineId}`);
}

/** Asks the node how its runner is, and announces the machine online or degraded by the answer. */
function checkRunner(ws: AreaSocket, service: Service): void {
  const { team } = ws.data;
  const state = stateOf(ws);
  const { machineId, linkId } = state;
  if (!machineId || linkId === undefined || state.runnerCheck) return;
  const probe = Symbol();
  state.runnerCheck = probe;
  const hub = links(service);
  hub
    .commandsOf(team)
    .checkRunner(machineId, hub.timings.runnerMs / 1000)
    .then((check) => service.db.transaction(team, async (tx) => {
      if (state.runnerCheck === probe) await applyRunner(tx, service.clock, machineId, linkId, check);
    }))
    .catch((error) => {
      if (state.runnerCheck === probe && state.phase === "linked") console.warn(`node link: runner check on ${machineId} failed: ${failure(error)}`);
    })
    .finally(() => {
      if (state.runnerCheck === probe) delete state.runnerCheck;
    });
}

/** Every area's handlers for the frame's tag, in the registry's order, each awaited: a failing one is logged alone. */
async function dispatch(ws: AreaSocket, service: Service, frame: NodeFrame, runs?: CallRuns, turn?: string[]): Promise<void> {
  const state = stateOf(ws);
  const from = { team: ws.data.team, machine: state.machineId as string, ...(runs ? { runs } : {}), ...(turn ? { turn } : {}), ...(state.linkId === undefined ? {} : { link: state.linkId }) };
  for (const handle of service.registry.node.get(frame.t) ?? []) {
    try {
      await handle(from, frame as never, service);
    } catch (error) {
      console.error(`node link: ${frame.t} handler failed: ${failure(error)}`);
    }
  }
}

async function decodedFrame(ws: AreaSocket, service: Service, text: string, wireBytes: number): Promise<void> {
  const state = stateOf(ws);
  const { team } = ws.data;
  const machineId = state.machineId as string;
  const linkId = state.linkId as number;
  const hub = links(service);
  let frame: NodeFrame;
  try {
    frame = JSON.parse(text) as NodeFrame;
  } catch (error) {
    state.onBytes("websockets", wireBytes);
    throw new FrameError((error as Error).message);
  }
  const tag = frame && typeof frame === "object" && !Array.isArray(frame) ? frame.t : undefined;
  state.onBytes(tag === "browser_frame" ? "screens" : "websockets", wireBytes);
  if (typeof tag !== "string" || !NODE_TAGS.has(tag)) {
    // An older node's word on a preview it still runs: previews are gone from the hub.
    if (typeof tag === "string" && tag.startsWith("preview_")) return;
    throw new FrameError(typeof tag === "string" ? `unknown variant \`${tag}\`` : "missing field `t`");
  }
  // A replaced link must not keep the machine alive.
  if (hub.local(team, machineId)?.linkId !== linkId) return;
  touch(ws, service);
  switch (tag as NodeToHubTag) {
    case "hello":
      throw new Refused(CLOSE.BAD_FRAME, "hello after welcome");
    case "hb": {
      // The `hosted` machine of an idle team (src/awake.ts) runs nothing and says nothing new: its bare beat keeps its
      // link alive (`touch` above) and writes nothing, nor do the areas' (what computers used, the status sources').
      // One that says a load (a computer open on its holder) is always written.
      if (machineId === RUNNER_ID && !isAwake(service, team) && (frame as { load?: unknown }).load == null) return;
      const beat = await service.db.transaction(team, (tx) => heartbeat(tx, service.clock, machineId, linkId, frame as { load?: NodeLoad; busy?: NodeBusy; at?: unknown }));
      // A newer link on another instance, whose word to this one was lost.
      if (beat === "replaced") throw new Refused(CLOSE.REPLACED, "a newer link for this machine took over");
      if (beat === "revoked") throw new Refused(CLOSE.UNAUTHORIZED, removedReason(machineId));
      if (++state.beats % RUNNER_CHECK_EVERY === 0) checkRunner(ws, service);
      break;
    }
    case "slept": {
      const fromMs = Number(frame.fromMs);
      const toMs = Number(frame.toMs);
      if (!(Number.isInteger(fromMs) && Number.isInteger(toMs) && fromMs >= 0)) throw new FrameError("fromMs and toMs must be counts");
      if (toMs <= fromMs) throw new FrameError("toMs must be after fromMs");
      await service.db.transaction(team, (tx) => slept(tx, service.clock, machineId, fromMs, toMs));
      break;
    }
    case "machine_event": {
      const event = frame.event as (RunnerInfo & { type?: string }) | undefined;
      // The runner the node pushes (a probe, a login that expired or came back) while the link lives.
      if (event?.type === "runner_info") {
        delete state.runnerCheck;
        await service.db.transaction(team, (tx) => applyRunner(tx, service.clock, machineId, linkId, { info: event }));
      }
      break;
    }
    case "spans":
      // Beside the frames, once those before it are written: a batch takes a few round trips a span to
      // store, under the team's time writer, and a node sends its whole outbox at once when it links; its sessions'
      // news and its beats go on meanwhile.
      // Its batches still go one after another, so each continues the cursor the one before left.
      state.spans = state.spans.then(() => dispatch(ws, service, frame)).catch((error: unknown) => console.error(`node link: spans not stored: ${failure(error)}`));
      return;
    case "lead_call": {
      // The frame's own fields; the call itself is decoded by whoever answers it.
      if (typeof frame.id !== "string" || frame.id === "") throw new FrameError("missing field `id`");
      if (typeof frame.cwd !== "string") throw new FrameError("missing field `cwd`");
      if (!frame.call || typeof frame.call !== "object" || Array.isArray(frame.call)) throw new FrameError("missing field `call`");
      const refuse = (message: string, fix: string, code = "failed") => void write(ws, { t: "lead_result", id: frame.id, error: { code, message, fix } });
      // Not run, so trying it again can't run it twice.
      if (hub.stopping) return refuse("fleetd is restarting, so this call didn't run", "try it again in a few seconds");
      if (!service.registry.node.has("lead_call")) return refuse("this workspace doesn't answer this call yet", "carry on without this call and say so in your result");
      if (state.leadCalls >= LEAD_CALLS_PER_LINK) return refuse(`this machine has ${LEAD_CALLS_PER_LINK} calls under way, the most at once`, "too many calls at once: try it again shortly");
      // One of the team's requests a minute, as an /app call is.
      const limited = refusal(service, team, { kind: "request", path: "/node/link", socket: false, signed: true });
      if (limited) return refuse(limited.message, limited.fix, limited.code);
      // Beside the frames: a slow call must not hold up heartbeats or other calls. Its transactions wait for the
      // team's turns (leadTurns). A machine removed since its hello is answered nothing more, though its link is
      // still open until it hears.
      // Snapshot the turn before waiting for a database slot, node-key lookup or call deduplication: it
      // comes from the machine stream on this very link, not from the frame.
      const op = (frame.call as { op?: unknown } | undefined)?.op;
      const runs = typeof frame.threadId === "string" ? executors(service).runsAtCall(team, { machineId, threadId: frame.threadId }, linkId, op) : [];
      const turn = typeof frame.threadId === "string" ? executors(service).turnAtCall(team, { machineId, threadId: frame.threadId }, linkId) : [];
      state.leadCalls++;
      void inTurns(leadTurns(service)(team), async () => {
        try {
          if (!(await service.db.transaction(team, (tx) => nodeKey(tx, machineId)))) return refuse(`${machineId} was removed from this workspace`, "carry on without this call and say so in your result");
          await dispatch(ws, service, frame, await runs, await turn);
        } catch (error) {
          console.error(`node link: a lead call wasn't run: ${failure(error)}`);
          refuse("fleetd could not run this call", "try it again in a few seconds");
        }
      }).finally(() => state.leadCalls--);
      return;
    }
    default:
      // A reply a request waits for is that request's alone.
      if (REPLY_TAGS.has(tag) && hub.commandsOf(team).resolve(machineId, frame)) return;
  }
  await dispatch(ws, service, frame);
}

/**
 * One frame after the welcome. A frame that doesn't decode is refused alone: logged by its tag, id, size and why
 * (never its contents), a lead call answered with an error so its agent isn't left waiting, and the link carries
 * on, unless more than twenty came within a minute.
 */
async function linkedFrame(ws: AreaSocket, service: Service, text: string, wireBytes: number): Promise<void> {
  const state = stateOf(ws);
  try {
    await decodedFrame(ws, service, text, wireBytes);
  } catch (error) {
    if (!(error instanceof FrameError)) throw error;
    const bad = undecodable(text, error.message);
    const where = `machine_id=${state.machineId} link_id=${state.linkId} tag=${bad.tag} bytes=${Buffer.byteLength(text)} error=${bad.error}`;
    if (!state.badFrames.take(service.clock.now())) {
      console.warn(`node link: too many frames that do not decode; closing the link ${where}`);
      throw new Refused(CLOSE.BAD_FRAME, "too many frames that do not decode");
    }
    console.warn(`node link: a frame does not decode; refused it alone ${where}`);
    if (bad.tag === "lead_call" && bad.id !== undefined) {
      write(ws, {
        t: "lead_result",
        id: bad.id,
        error: {
          code: "invalid",
          message: `fleetd could not read this call: ${bad.error}`,
          fix: "this machine and the workspace may run different fleetd versions: carry on without this call and say so in your result",
        },
      });
    }
  }
}

export const socket: Channel = {
  // What the frame closes a link with that is still open after the drain.
  drainCode: CLOSE.RESTART,
  // A deleted team's machine stops for good, as at an unknown key (src/instance.ts `goneLink`).
  goneCode: CLOSE.UNAUTHORIZED,
  // A link counts against its team once welcomed: only then is it known to be the team's.
  counts: (ws) => (ws.data.state as State | undefined)?.phase === "linked",
  // An enrolled machine's proof in the upgrade spares it the waiting places; without one it waits for its hello.
  upgrade: async (asked, service) => ({ proven: await proven(asked, service) }),
  signed: (state) => (state as { proven?: Proven }).proven !== undefined,

  open(ws, service) {
    const place = (ws.data.state as { proven?: Proven } | undefined)?.proven;
    if (place) opened(place);
    const state: State = {
      ...(place ? { proven: place } : {}),
      nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      phase: "hello",
      beats: 0,
      leadCalls: 0,
      spans: Promise.resolve(),
      badFrames: new BadFrames(),
      lastFrameMs: service.clock.now(),
      outbox: Promise.resolve(),
      now: () => service.clock.now(),
      onBytes: (kind, bytes) => noteTraffic(service, kind, bytes),
    };
    ws.data.state = state;
    write(ws, { t: "challenge", nonce: state.nonce });
    const { helloMs } = links(service).timings;
    state.helloTimer = setTimeout(() => void close(ws, service, CLOSE.BAD_FRAME, `no hello within ${Math.floor(helloMs / 1000)} s`), helloMs);
  },

  async message(ws, raw, service) {
    const state = stateOf(ws);
    if (state.phase === "closed") return;
    try {
      const wireBytes = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
      let text: string;
      if (typeof raw === "string" || !state.inflater) text = typeof raw === "string" ? raw : raw.toString("utf8");
      else {
        try {
          text = await state.inflater.inflate(raw);
        } catch (error) {
          throw new Refused(CLOSE.BAD_FRAME, (error as Error).message);
        }
      }
      if (state.phase === "hello") {
        state.onBytes("websockets", wireBytes);
        await hello(ws, service, text);
      } else if (state.phase === "linked") await linkedFrame(ws, service, text, wireBytes);
    } catch (error) {
      if (error instanceof Refused) return void close(ws, service, error.code, error.reason);
      console.error(`node link: frame failed: ${failure(error)}`);
    }
  },

  close(ws, _code, _reason, service) {
    void ended(ws, service);
  },
};
