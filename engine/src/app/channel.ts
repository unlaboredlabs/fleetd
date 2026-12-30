// `/app`, the apps' live channel (the hub's app_ws/server.ts): the key (in the upgrade or an
// `auth` frame), `ready` with the protocol and the features served here, the `snapshot`, `events` after a cursor,
// any tool `call` through the registry /mcp uses, and `presence`. Other client messages are their areas'
// (`app` handlers in the registry); one no area serves is answered "not yet" once per connection.
//
// What the hub keeps in memory, and what it is here:
// - Each appended event, pushed to every streaming connection from the process that appended it. Here events are
//   rows numbered per team, and an append's NOTIFY only wakes: each instance reads its own streaming sockets' rows
//   after their cursors, under the team, in order. A connection never skips a number, and a socket that resumes
//   on another instance with its cursor gets exactly what came after it.
// - A slow connection's backlog, read once its socket drains. Here a socket with too much unsent stops reading,
//   and the next beat reads on from its cursor: nothing is held for it but the cursor.
// - Listeners that check open connections' keys when one is revoked. Here a revocation commits with an event; its
//   notice makes every instance check the keys of its sockets of that team, and the beat checks every 15 s too.
// - The presence intervals per key: a row per key (src/app/presence.ts).
// - Which bots a socket's person may see: each connection keeps the limited ones hidden from it (`hidden`), read anew
//   with every page of events and every check of its key. An event about one of them is passed over. When they change
//   (`project.access`, or a check that finds it), the socket is sent a fresh snapshot, the bot in it or gone.
// - Frames to a connection: the socket stays on its instance; `sendToApps` finds the team's app connections in
//   `connections` and hands what is for another instance's socket over the peer path, where that instance checks
//   the socket's team itself.
import { randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { type HubEvent, type ProjectChatState, type ProjectRef, type ProjectSummary, PROTOCOL_VERSION, type SlotState } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { HELD_TIME, REVIEW_SPLIT, unheldInput, unheldOutput, unsplitInput, unsplitOutput } from "fleetd/hub/time/review_split";
import { isoMs } from "fleetd/hub/store/time";
import { Deflater, Inflater, MIN_DEFLATE_BYTES } from "fleetd/hub/link/deflate";
import { internalError, ToolError } from "fleetd/shared/errors";
import { allows, type Caller, type Db, isHuman, sendText, together, type Took, type Tx } from "../area.ts";
import { LAST_USED_EVERY_MS, sha256, stripBearer, touchKey, verify, verifyIn } from "../keys/index.ts";
import { waitingFor } from "../chat/cards.ts";
import { aboutBots, type About, shows } from "../event_bots.ts";
import { type Hidden, hiddenFrom, hiddenHere, hiddenOf, NOTHING } from "../hidden.ts";
import { botKey, byKey, bySystem, viewerText, viewing } from "../viewer.ts";
import { sharedEvents } from "../chat/memory_events.ts";
import { record } from "./presence.ts";
import { snapshot } from "./snapshot.ts";
import { words } from "../plugs.ts";
import { DEAD_SECONDS } from "../liveness.ts";
import { builtFrom } from "../plugs/frame.ts";
import { ridOf } from "../status/timings.ts";
import { NOT_IN_WORKSPACE } from "fleetd/hub/auth/key_rules";

/** Close code for a connection whose key was refused. */
export const CLOSE_UNAUTHORIZED = 4401;
/** "Internal error": the key couldn't be checked (the database didn't answer); the app reconnects and tries again. */
const CLOSE_TRY_AGAIN = 1011;
/** "Policy violation": a socket that sent no key in time. The app dials again, as after any close but 4401. */
const CLOSE_NO_KEY = 1008;
/** How long a socket may stay open before it signs in. The apps send their key at once. */
export const AUTH_DEADLINE_MS = 10_000;
/**
 * "Try again later": the team has as many sockets open as its limit, or the socket stopped reading what was pushed
 * to it; the app dials again later.
 */
const CLOSE_TRY_LATER = 1013;
/** Calls one connection may have running at once; more wait for one of them to finish (MAX_CALLS_WAITING). */
export const MAX_CALLS_IN_FLIGHT = 32;
/**
 * Calls one connection may have waiting for a running one to finish; past that they are refused, so what a socket keeps
 * waiting stays small. An app that sends all its calls at once still gets every answer: a bot's settings read twice for
 * each of its repos.
 */
export const MAX_CALLS_WAITING = 256;
const MAX_PENDING_INPUTS = 256;
/**
 * After this long without a frame to the app, it is pinged, so an idle NAT keeps the flow; and after this long with
 * nothing heard from it, so it answers.
 */
const KEEPALIVE_MS = 25_000;
/**
 * Nothing heard from a socket for this long (no frame, no ping, no pong), and it is closed with CLOSE_QUIET. It was
 * pinged every KEEPALIVE_MS meanwhile, and every client answers a ping at once: a browser even in a hidden tab, where
 * the web app's own ping (every 15 s) slows to one a minute; the desktop app also pings every 15 s, the phone app
 * asks something after 15 s of quiet. So only a dead link gets here: one whose client is gone while a proxy's end
 * still holds it open, being sent to all along and counted against its team's sockets.
 * A phone the system suspended is one too, and dials a fresh link when it comes back to the front.
 */
const QUIET_CLOSE_MS = 90_000;
/** A socket closed for its silence: any client dials again, as after any close but 4401. */
const CLOSE_QUIET = 4408;
/** How often the keys of a team's sockets are checked with no notice to wake it. */
export const KEY_RECHECK_MS = 15_000;
/** How often a streaming socket reads on from its cursor with no notice to wake it (a notice may be lost). */
export const REREAD_MS = 30_000;
/** Bytes one connection may have waiting for its socket before it stops reading events. */
export const MAX_QUEUED_BYTES = 8 << 20;
/** Events read at a time. */
const PAGE = 100;

/**
 * The client messages served here beyond the base set (`ready`'s `features`; the apps gate on them and treat what
 * isn't listed as an older hub's). An area that serves one of the hub's APP_FEATURES adds its name here.
 */
export const FEATURES: readonly string[] = ["presence", "deflate", "browser_sessions", "screen_open", "browser_navigate", "screen_thumbs", "frame_acks", "vault", "vault_team", "artifacts", "agent_messages", "chat_find_pins", "chat_mentions", "chat_activity", "h264_frames", "browser_rtc", "settings_quick", "secret_skip", "ai_chips", "ai_setups", "ai_connections", "tool_options", "personal_computer", "names", "workspace_find", "file_versions", "questions_dismiss", "chat_unread", "inbox"];
/** What a client asks for in `features` to get frames compressed (the hub's APP_DEFLATE). */
const DEFLATE = "deflate";
/** The most a compressed frame from an app may inflate to (the hub's MAX_INFLATED). */
const MAX_INFLATED = 64 << 20;
/** "Invalid frame payload data": a compressed frame that doesn't inflate. */
const CLOSE_BAD_DATA = 1007;
export const FEATURES_HEADER = "x-fleetd-features";

/** The client messages the hub's areas answer, by type: said "not yet" when no area here serves one. */
const OWNERS: Record<string, string> = {
  chat: "src/hub/chat",
  browser_watch: "src/hub/browser",
  browser_frame_ack: "src/hub/browser",
  browser_input: "src/hub/browser",
  screen_thumbs: "src/hub/browser",
};

/** A `live` frame that changes nothing but the board (LiveFrame: `slots` present when the board changed): ./slots.ts. */
export const slotsFrame = (clock: Clock, slots: SlotState) => ({ t: "live", at: isoMs(clock.now()), full: false, lanes: [], slots });

/** The board without the rows of the bots hidden from its reader. */
const withoutHidden = (board: SlotState, hidden: Hidden): SlotState =>
  hidden.bots.size === 0 ? board : { ...board, perProject: board.perProject.filter((p) => !hidden.bots.has(botKey(p.projectRef))) };

/** A refusal as the registry answers it (ToolError's JSON). */
type Refusal = { code: string; message: string; fix?: string; reason?: string };
/** The reason a socket closes with (4401) for a refused key, as the hub's `closeReason`: that its person was removed, else only that it was refused. */
const closeReason = (refusal: Pick<Refusal, "message">): string => (refusal.message === NOT_IN_WORKSPACE ? NOT_IN_WORKSPACE : "unauthorized");
/** A tool's answer as the registry gives it: the output, a refusal, or undefined for a tool not served. */
export type CallOutcome = { output: unknown } | { error: Refusal; unauthorized?: true } | undefined;

/** What an area's handler of an app message gets: who sent it, and how to answer that socket. */
export type From = { team: string; caller: Caller; connection: string; send: (frame: unknown) => boolean; onClose: (fn: () => void) => void; /** Whether the socket's person sees the bot, as last read: asked for each frame about it that is sent later. */ sees?: (bot: ProjectRef) => boolean };

export type Deps = {
  db: Db;
  clock: Clock;
  /**
   * The registry /mcp uses: decode, role, the guards, the handler, in the team's transaction. An app's call comes with
   * its request id (`rid`), under which it is timed (src/status/timings.ts).
   */
  call(
    team: string,
    caller: Caller,
    tool: string,
    input: unknown,
    /** `queuedMs`: how long it waited for a free one of its socket's MAX_CALLS_IN_FLIGHT, counted in its time. */
    options?: { verify?: (tx: Tx) => Promise<Caller>; onCaller?: (caller: Caller) => void; rid?: string; queuedMs?: number },
  ): Promise<CallOutcome>;
  /** Whether a tool is served (the snapshot asks for fleetd_status when it is). */
  serves(tool: string): boolean;
  /** The area that answers app messages of type `t`, if one does. */
  handler(t: string): ((from: From, frame: Record<string, unknown>) => unknown) | undefined;
  /** POST `body` to `path` on the instance at `address` (2 s); undefined when it doesn't answer. */
  peer(address: string, path: string, body: unknown): Promise<unknown>;
  instanceId: string;
  /**
   * The team's limits, asked as for a request its key signed (`Ask.signed`): once when a socket signs in (it opens
   * one of the team's sockets) and for each `call` (one of its requests a minute, but for what a person says in a
   * chat: `said`). The refusal, if any.
   */
  admit(team: string, socket: boolean, said?: boolean): Refusal | undefined;
  /** The workspace version sent in `ready` (the fleetd build once known); this service's own (`builtFrom`) when absent or unknown. */
  version?(): string | undefined;
  /** Optional byte counter for host traffic telemetry. */
  onBytes?(kind: "screens" | "websockets", bytes: number): void;
  /** Optional analytics block included on `ready` for the apps; omitted when analytics are off. */
  analytics?(team: string, caller: Caller): Promise<{ host: string; token: string; distinctId: string; workspaceId: string; test?: true; internal?: true } | undefined>;
};

/**
 * What the upgrade found: the key it carried, checked, and the features asked for. `cookie`: the key came from the web
 * app's session, which the page never holds, so its `auth` with an empty key is the one the upgrade answered.
 */
export type Early = { key: string; caller: Caller; features: string[]; cookie?: true; took?: Took } | undefined;

/** One /app connection: ws.data.state. */
export type Conn = {
  ws: ServerWebSocket<unknown>;
  team: string;
  connection: string;
  /** The key's hash and who it is, once it authed. */
  keyHash: string | undefined;
  /** Its `connections` row is written, or being written (`listing`): another instance's frames find it. */
  listed: boolean;
  /** The row's write, which goes beside `ready` and what follows it, not before; it closes the socket if it fails. */
  listing: Promise<void>;
  /** What the upgrade's key set going (ready, snapshot): every frame waits for it. */
  opening: Promise<void>;
  /** Whether the app reads a review's time split in two (fleetd/hub/time/review_split). */
  reviewSplit: boolean;
  /** Whether the app reads `change.held` apart from `change.queue` (fleetd/hub/time/review_split). */
  heldTime: boolean;
  /** With `deflate`: what it sends (frames go out in order, once compressed) and what it reads. */
  deflater: Deflater | undefined;
  inflater: Inflater | undefined;
  outbox: Promise<void>;
  inputs: Promise<void>;
  pendingInputs: number;
  inputBytes: number;
  /** It stopped reading events with too much unsent: the beat reads on once the socket has taken it. */
  paused: boolean;
  caller: Caller | undefined;
  /** The limited bots its person doesn't see, and when the reading that says so began; undefined until one has. */
  hidden: Hidden | undefined;
  hiddenAt: number;
  /** What was hidden in the snapshot it was sent last (`Hidden.text`), and how many are being read for it. */
  snapped: string | undefined;
  snapping: number;
  early: "none" | "auth" | "snapshot";
  /** Its key came from the web app's session: an `auth` with an empty key is answered by it (Early's `cookie`). */
  cookie: boolean;
  /** The event stream: the last event looked at (sent or not visible). */
  stream: { cursor: number } | undefined;
  pumping: "no" | "once" | "again";
  /** Its calls running, and those past MAX_CALLS_IN_FLIGHT waiting their turn, in the order they came. */
  calls: number;
  waiting: (() => void)[];
  lastSent: number;
  closed: boolean;
  /** What an area's handler asked to be told when the socket closes (`From.onClose`). */
  closers: Set<() => void>;
  /** Per-type "not yet" said once. */
  told: Set<string>;
  /** Closes the socket if it hasn't signed in by then. */
  deadline: Timer | undefined;
  /** When it opened (the clock's ms), for its close's line. */
  openedAt: number;
  /** When anything last came from it (a frame, a ping, a pong), and when it was last pinged. */
  heardAt: number;
  pingedAt: number;
};

export function errorFrame(error: ToolError | Refusal, id?: string): Record<string, unknown> {
  const frame: Record<string, unknown> = { t: "error" };
  if (id !== undefined) frame.id = id;
  Object.assign(frame, error instanceof ToolError ? error.toJSON() : error);
  return frame;
}

const validCallId = (id: unknown): id is string => typeof id === "string" && id.length >= 1 && id.length <= 64;
const isProjectRef = (v: unknown) =>
  !!v &&
  typeof v === "object" &&
  typeof (v as { machineId?: unknown }).machineId === "string" &&
  /^[a-z0-9-]{1,32}$/.test((v as { machineId: string }).machineId) &&
  typeof (v as { projectId?: unknown }).projectId === "string" &&
  (v as { projectId: string }).projectId !== "";

/** The client frame, checked for what its type needs (the hub's `readMessage`); no message for one that doesn't. */
function read(text: string, served: (t: string) => boolean): { message?: Record<string, unknown>; id?: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return {};
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const m = v as Record<string, unknown>;
  const id = validCallId(m.id) ? m.id : undefined;
  const ok = (() => {
    switch (m.t) {
      case "auth":
        return typeof m.key === "string" && (m.features === undefined || (Array.isArray(m.features) && m.features.every((f) => typeof f === "string")));
      case "snapshot":
        return true;
      case "events":
        return typeof m.cursor === "number" && Number.isInteger(m.cursor) && m.cursor >= 0;
      case "call":
        return validCallId(m.id) && typeof m.tool === "string";
      case "presence":
        return typeof m.focused === "boolean" && typeof m.input === "boolean" && (m.project === undefined || isProjectRef(m.project));
      case "live":
        return typeof m.board === "boolean";
      default:
        return typeof m.t === "string" && (m.t in OWNERS || served(m.t));
    }
  })();
  return ok ? { message: m, ...(id === undefined ? {} : { id }) } : id === undefined ? {} : { id };
}

/** Another person's sidebar order, pins, read marks, sections, inbox and personal computers are theirs alone (the hub's app_ws/visible.ts). */
export function someoneElses(caller: Caller, event: HubEvent): boolean {
  if (event.type !== "sidebar.order" && event.type !== "chat.pins" && event.type !== "chat.reads" && event.type !== "chat.sections" && event.type !== "inbox.changed" && event.type !== "personal_computer.changed") return false;
  const whose = (event.data as { personId?: unknown } | undefined)?.personId;
  const me = caller.kind === "human" ? caller.person?.personId : undefined;
  return typeof whose !== "string" || !/^p_[a-z2-7]{8}$/.test(whose) || me === undefined || whose !== me;
}

/**
 * Whether `caller` reads `event`: its machine readable, and not another person's sidebar. An event of no machine (a
 * workspace decision, a change of its people) is read by a key that reads some machine: one with no grant (such as an
 * outside connector's key) is signed in to `/app` as any key of the team is, and is told none.
 */
export function visible(caller: Caller, event: HubEvent): boolean {
  return allows(caller, "read", event.machineId) && !someoneElses(caller, event);
}

/** The seq of the newest event the team ever appended; 0 for none. */
export async function head(tx: Tx): Promise<number> {
  const [row] = await tx<{ value: string }[]>`select value from counters where name = 'events'`;
  return Number(row?.value ?? 0);
}

/** One page of the team's events after `cursor`, as a single query (usable inside `Db.one` or a transaction). */
type EventRow = { seq: string; type: string; data: Omit<HubEvent, "seq">; limited: boolean };

/** `limited`: the team limits some bot to chosen people. */
const pageQuery = (tx: Tx, cursor: number, limit = PAGE) =>
  tx<EventRow[]>`select seq, type, data, exists (select 1 from bot_limits) as limited from events where seq > ${cursor} order by seq limit ${limit}`;

/** Events are read once for all of a team's sockets, and each is told what its own person sees. */
const forSockets = bySystem("one page of events for every socket of the workspace, checked for each");

const mapEvents = (rows: EventRow[]): HubEvent[] =>
  rows.map((row) => ({ ...row.data, type: row.type, seq: Number(row.seq) }) as HubEvent);

/** Whether a NOTIFY event-type set may affect a key's validity, its role or the bots it sees. */
const isAuthEvent = (types: ReadonlySet<string> | undefined): boolean => {
  if (types === undefined) return true;
  if (types.has("people.changed") || types.has("project.access")) return true;
  for (const t of types) if (t.startsWith("key.")) return true;
  return false;
};

/**
 * A signed-in connect's one log line: its steps in ms, `ready` and the snapshot from the request's start. Ids only:
 * no key, no name.
 */
function connectLine(conn: Conn, took: Took, insert: number, ready: number, snapshot: number): string {
  const ms = (n: number) => `${Math.round(n)} ms`;
  const session = took.session === undefined ? "" : `session ${ms(took.session)}, `;
  return `app connect: team ${conn.team} connection ${conn.connection}: ${session}key ${ms(took.key)}, ready at ${ms(ready - took.at)}, insert ${ms(insert)}, snapshot at ${ms(snapshot - took.at)}`;
}

/**
 * A signed-in socket's close, one line beside its connect's: its code as this instance got it and its age. 1006 is a
 * connection that ended with no close frame, from the client or a proxy on the way. Ids
 * only: no reason, which the client writes.
 */
function closeLine(conn: Pick<Conn, "team" | "connection" | "openedAt">, code: number, now: number): string {
  return `app close: team ${conn.team} connection ${conn.connection}: code ${code} after ${Math.round((now - conn.openedAt) / 100) / 10} s`;
}

/** Whether the socket's person sees `bot`; not until it was read. */
const seesBot = (conn: Conn, bot: ProjectRef): boolean => conn.hidden !== undefined && !conn.hidden.bots.has(botKey(bot));

const complain = (what: string, error: unknown) => console.error(`app ${what}: ${error instanceof Error ? error.message : String(error)}`);

/** An instance's app channel: its sockets by team, and what reads and writes them. */
export class AppChannel {
  private readonly teams = new Map<string, Set<Conn>>();
  /** The slot board each socket was last sent, as text: a recheck sends one only where it differs (./slots.ts). */
  private readonly slotsSent = new WeakMap<Conn, string>();
  private readonly checked = new Map<string, number>();
  /** Shared team-level event pump state so N streaming sockets on one team share one DB read per wake. */
  private readonly teamPumping = new Map<string, "once" | "again">();
  /** Per-key last-used write throttle: team → (keyId → clock ms of last touch). */
  private readonly lastTouched = new Map<string, Map<string, number>>();
  /** In-flight background `touchKey` writes, drained on shutdown. */
  private readonly touches = new Set<Promise<void>>();
  private lastReread = 0;
  private draining = false;

  constructor(private readonly deps: Deps) {}

  // ── The upgrade and the socket ─────────────────────────────────────────────────────────────────────────────

  /** The key the upgrade carries, checked in the team: a refused one is only ignored (the `auth` frame decides). */
  async upgrade(team: string, request: Request): Promise<Early> {
    const at = performance.now();
    const header = request.headers.get("authorization") ?? "";
    const key = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (key === "") return undefined;
    const features = (request.headers.get(FEATURES_HEADER) ?? "").split(",").map((f) => f.trim()).filter((f) => f !== "");
    try {
      const caller = await verifyIn(this.deps.db, team, sha256(stripBearer(key)), this.deps.clock.now());
      return { key, caller, features, took: { at, key: performance.now() - at } };
    } catch (error) {
      if (!(error instanceof ToolError)) complain("key check", error);
      return undefined;
    }
  }

  open(ws: ServerWebSocket<unknown>, team: string, early: Early): Conn {
    const conn: Conn = {
      ws,
      team,
      connection: randomUUID(),
      keyHash: undefined,
      listed: false,
      listing: Promise.resolve(),
      opening: Promise.resolve(),
      deflater: undefined,
      reviewSplit: false,
      heldTime: false,
      inflater: undefined,
      outbox: Promise.resolve(),
      inputs: Promise.resolve(),
      pendingInputs: 0,
      inputBytes: 0,
      paused: false,
      caller: undefined,
      hidden: undefined,
      hiddenAt: 0,
      snapped: undefined,
      snapping: 0,
      early: "none",
      cookie: early?.cookie === true,
      stream: undefined,
      pumping: "no",
      calls: 0,
      waiting: [],
      lastSent: this.deps.clock.now(),
      closed: false,
      closers: new Set(),
      told: new Set(),
      deadline: undefined,
      openedAt: this.deps.clock.now(),
      heardAt: this.deps.clock.now(),
      pingedAt: this.deps.clock.now(),
    };
    this.teams.set(team, (this.teams.get(team) ?? new Set()).add(conn));
    if (!early) {
      conn.deadline = setTimeout(() => {
        if (conn.keyHash === undefined) this.close(conn, CLOSE_NO_KEY, "no key");
      }, AUTH_DEADLINE_MS);
    }
    if (early) {
      // The client's own `auth` and `snapshot` that follow are answered by these.
      conn.early = "auth";
      conn.opening = this.ready(conn, early.key, early.caller, early.features)
        .then(async (admitted) => {
          if (!admitted) return;
          const ready = performance.now();
          let insert = 0;
          let snapshot = 0;
          await Promise.all([conn.listing.then(() => (insert = performance.now() - ready)), this.snapshot(conn).then(() => (snapshot = performance.now()))]);
          if (early.took) console.log(connectLine(conn, early.took, insert, ready, snapshot));
        })
        .catch((error) => {
          complain("socket", error);
          this.close(conn, CLOSE_TRY_AGAIN, "try again");
        });
    }
    return conn;
  }

  async message(conn: Conn, raw: string | Buffer): Promise<void> {
    await conn.opening;
    if (conn.closed) return;
    this.deps.onBytes?.("websockets", typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength);
    let text: string;
    if (typeof raw === "string" || !conn.inflater) text = typeof raw === "string" ? raw : raw.toString("utf8");
    else {
      try {
        text = await conn.inflater.inflate(raw);
      } catch (error) {
        console.warn(`an app connection sent a frame that does not inflate: ${error instanceof Error ? error.message : String(error)}`);
        return this.close(conn, CLOSE_BAD_DATA, "a compressed frame does not inflate");
      }
    }
    const { message, id } = read(text, (t) => this.deps.handler(t) !== undefined);
    if (!message) {
      this.send(conn, errorFrame(new ToolError("invalid", "Unknown or malformed message.", "Send {t:auth|snapshot|events}."), id));
      return;
    }
    if (conn.pendingInputs && message.t !== "browser_input" && message.t !== "browser_frame_ack") {
      await conn.inputs;
      if (conn.closed) return;
    }
    // The upgrade's key answered the client's first `auth` with this key, and the `snapshot` right after it.
    const early = conn.early;
    conn.early = "none";
    if (early === "auth" && message.t === "auth" && (conn.keyHash === sha256(stripBearer(message.key as string)) || (conn.cookie && message.key === ""))) {
      conn.early = "snapshot";
      return;
    }
    if (early === "snapshot" && message.t === "snapshot") return;
    if (message.t === "auth") {
      try {
        const key = message.key as string;
        const caller = await verifyIn(this.deps.db, conn.team, sha256(stripBearer(key)), this.deps.clock.now());
        await this.ready(conn, key, caller, (message.features as string[] | undefined) ?? []);
      } catch (error) {
        // Only a refused key gets its error frame and 4401. A key that couldn't be checked (the database or the
        // pooler didn't answer) gets a bare 1011 and nothing before it: the apps stop for good on 4401, and on any
        // error frame before `ready`, but dial again after this.
        if (error instanceof ToolError) {
          this.send(conn, errorFrame(error));
          this.close(conn, CLOSE_UNAUTHORIZED, closeReason(error));
        } else {
          complain("key check", error);
          this.close(conn, CLOSE_TRY_AGAIN, "try again");
        }
      }
      return;
    }
    if (!conn.caller || conn.keyHash === undefined) {
      this.send(conn, errorFrame(new ToolError("forbidden", "Not authenticated.", "Send {t:auth,key} first."), message.t === "call" ? id : undefined));
      return;
    }
    const caller = conn.caller;
    switch (message.t) {
      case "snapshot":
        if (!this.counted(conn)) return;
        return await this.snapshot(conn, true);
      case "events": {
        const cursor = message.cursor as number;
        if (!this.counted(conn)) return;
        // Verify the key and read head in one read-only transaction (one round trip instead of two transactions).
        const hash = conn.keyHash;
        const now = this.deps.clock.now();
        let top: number;
        let fresh: Caller;
        try {
          const [who, seq] = await this.deps.db.transaction(conn.team, (tx) => together(verify(tx, hash, now, false), head(tx)));
          fresh = who;
          this.checkedAs(conn, hash, fresh);
          top = seq;
        } catch (error) {
          if (error instanceof ToolError) {
            this.send(conn, errorFrame(error));
            return this.close(conn, CLOSE_UNAUTHORIZED, closeReason(error));
          }
          // No stream without its start: the app dials again and asks again.
          complain("events", error);
          return this.close(conn, CLOSE_TRY_AGAIN, "try again");
        }
        this.maybeTouch(conn.team, fresh.keyId, now);
        conn.stream = { cursor: Math.min(cursor, top) };
        void this.pumpTeam(conn.team);
        return;
      }
      case "call":
        return this.call(conn, caller, message.id as string, message.tool as string, message.input, ridOf(message.rid));
      case "presence": {
        const hash = conn.keyHash;
        const now = this.deps.clock.now();
        try {
          const fresh = await viewing(byKey(caller), () => this.deps.db.transaction(conn.team, async (tx) => {
            const who = await verify(tx, hash, now, false);
            await record(tx, who, message.focused as boolean, message.input as boolean, message.project as never, now);
            return who;
          }));
          this.checkedAs(conn, hash, fresh);
          this.maybeTouch(conn.team, fresh.keyId, now);
        } catch (error) {
          if (error instanceof ToolError) {
            this.send(conn, errorFrame(error));
            return this.close(conn, CLOSE_UNAUTHORIZED, closeReason(error));
          }
          complain("presence", error);
        }
        return;
      }
    }
    const t = message.t as string;
    const handler = this.deps.handler(t);
    if (handler) {
      // High-frequency streaming input/ack frames rely on NOTIFY + beat key recheck; other frames verify live.
      if (t !== "browser_frame_ack" && t !== "browser_input" && !(await this.keyHolds(conn))) return;
      const dispatch = async () => {
        if (conn.closed || !conn.caller) return;
        try {
          const onClose = (fn: () => void) => (conn.closed ? fn() : void conn.closers.add(fn));
          const sees = (bot: ProjectRef) => seesBot(conn, bot);
          await handler({ team: conn.team, caller: conn.caller, connection: conn.connection, send: (frame) => this.send(conn, frame), onClose, sees }, message);
        } catch (error) {
          complain(t, error);
        }
      };
      if (t === "browser_input") {
        const bytes = Buffer.byteLength(text);
        if (conn.pendingInputs >= MAX_PENDING_INPUTS || conn.inputBytes + bytes > MAX_QUEUED_BYTES) return this.close(conn, CLOSE_TRY_LATER, "too much screen input");
        conn.pendingInputs++;
        conn.inputBytes += bytes;
        conn.inputs = conn.inputs.then(dispatch).finally(() => {
          conn.pendingInputs--;
          conn.inputBytes -= bytes;
        });
        return;
      }
      return await dispatch();
    }
    if (conn.told.has(t)) return;
    conn.told.add(t);
    this.send(conn, errorFrame(new ToolError("failed", `fleetd doesn't do this yet: ${OWNERS[t] ?? "src/hub/app_ws"} (app message ${t})`)));
  }

  /** Something came from the socket: a frame, a ping or a pong (the instance tells, whatever the frame). */
  heard(conn: Conn): void {
    conn.heardAt = this.deps.clock.now();
  }

  /** The socket closed, by either side: said in a line when it had signed in, then as `closed`. */
  gone(conn: Conn, code: number): void {
    if (conn.keyHash !== undefined) console.log(closeLine(conn, code, this.deps.clock.now()));
    this.closed(conn);
  }

  closed(conn: Conn): void {
    if (conn.closed) return;
    conn.closed = true;
    clearTimeout(conn.deadline);
    for (const fn of conn.closers) {
      try {
        fn();
      } catch (error) {
        complain("socket", error);
      }
    }
    conn.closers.clear();
    conn.waiting.length = 0;
    const set = this.teams.get(conn.team);
    set?.delete(conn);
    if (set?.size === 0) {
      this.teams.delete(conn.team);
      this.checked.delete(conn.team);
      this.lastTouched.delete(conn.team);
    }
    // Once what was queued has gone out.
    const { deflater, inflater } = conn;
    if (deflater || inflater) {
      void conn.outbox.then(() => {
        deflater?.close();
        inflater?.close();
      });
    }
    // A stopping instance's rows go with its own.
    if (!conn.listed || this.draining) return;
    this.deps.db.one(conn.team, (tx) => tx`delete from connections where connection_id = ${conn.connection}`).catch((error) => complain("socket", error));
  }

  // ── Frames out ─────────────────────────────────────────────────────────────────────────────────────────────

  /** Sends one frame; false when the connection is gone. */
  send(conn: Conn, frame: unknown): boolean {
    if (conn.closed) return false;
    conn.lastSent = this.deps.clock.now();
    // What fleetd says in it goes in the words a team may read, whatever made it (src/plugs.ts `words`).
    const text = words().frame(typeof frame === "string" ? frame : JSON.stringify(frame));
    const t = typeof frame === "object" && frame !== null ? (frame as { t?: unknown }).t : undefined;
    const kind = t === "browser_frame" || t === "screen_thumb" ? "screens" : "websockets";
    const deflater = conn.deflater;
    if (!deflater) {
      // The web app's page, or an app that didn't ask for `deflate`: the socket's own compression, if it agreed to it.
      this.deps.onBytes?.(kind, Buffer.byteLength(text));
      sendText(conn.ws, text);
      return true;
    }
    // In order, once compressed; a short frame goes as Text, as the hub sends it.
    conn.outbox = conn.outbox
      .then(async () => {
        if (conn.ws.readyState !== WebSocket.OPEN) return;
        const payload = text.length < MIN_DEFLATE_BYTES ? text : await deflater.deflate(text);
        this.deps.onBytes?.(kind, typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength);
        conn.ws.send(payload);
      })
      .catch((error) => complain("deflate", error));
    return true;
  }

  /**
   * A frame pushed to the app as it happens (chat text, a live frame), not one it asked for: a socket with more than
   * MAX_QUEUED_BYTES unsent has stopped reading, and closes 1013 so the app dials again and reads afresh.
   */
  private push(conn: Conn, text: string): boolean {
    if (conn.closed) return false;
    if (conn.ws.getBufferedAmount() > MAX_QUEUED_BYTES) {
      console.warn("an app connection stopped reading what was sent: closed it, the app reconnects and reads again");
      this.close(conn, CLOSE_TRY_LATER, "it stopped reading what the workspace sent");
      return false;
    }
    return this.send(conn, text);
  }

  /** One of the team's requests a minute, as a call to /mcp is: false (an error sent) over the limit. */
  private counted(conn: Conn, id?: string, said = false): boolean {
    const limited = this.deps.admit(conn.team, false, said);
    if (!limited) return true;
    const { code, message, fix, reason } = limited;
    this.send(conn, errorFrame({ code, message, fix, ...(reason === undefined ? {} : { reason }) }, id));
    return false;
  }

  private close(conn: Conn, code: number, reason: string): void {
    if (conn.closed) return;
    const ws = conn.ws;
    // Frames still being compressed go out first.
    if (conn.deflater) void conn.outbox.then(() => ws.close(code, reason));
    else ws.close(code, reason);
    this.closed(conn);
  }

  /**
   * Signs the socket in as `caller`, or signs it in again with another key. False when the team's limits refuse it
   * one more socket: closed with 1013, nothing sent before it, so the app tries again later.
   */
  private async ready(conn: Conn, key: string, caller: Caller, features: readonly string[]): Promise<boolean> {
    // Closed at its deadline while its key was checked: it signs in to nothing, and spends nothing.
    if (conn.closed) return false;
    if (conn.keyHash === undefined) {
      const refused = this.deps.admit(conn.team, true);
      if (refused) {
        this.close(conn, CLOSE_TRY_LATER, refused.message.slice(0, 120));
        return false;
      }
      clearTimeout(conn.deadline);
    }
    const analytics = this.deps.analytics ? await this.deps.analytics(conn.team, caller).catch(() => undefined) : undefined;
    if (conn.closed) return false;
    conn.keyHash = sha256(stripBearer(key));
    // Signed in again as someone else: what was read for the one before says nothing.
    if (conn.caller && viewerText(byKey(conn.caller)) !== viewerText(byKey(caller))) {
      conn.hidden = conn.snapped = undefined;
      conn.hiddenAt = performance.now();
    }
    conn.caller = caller;
    const touchedAt = caller.lastUsedAt ? Date.parse(caller.lastUsedAt) : Number.NaN;
    this.recordTouch(conn.team, caller.keyId, Number.isFinite(touchedAt) ? touchedAt : this.deps.clock.now());
    this.send(conn, {
      t: "ready",
      protocol: PROTOCOL_VERSION,
      version: this.deps.version?.() ?? builtFrom().version,
      features: FEATURES,
      ...(caller.person ? { me: caller.person.personId } : {}),
      ...(analytics ? { analytics } : {}),
    });
    conn.reviewSplit ||= features.includes(REVIEW_SPLIT);
    conn.heldTime ||= features.includes(HELD_TIME);
    // `ready` goes as Text; with `deflate` asked for, what follows may go compressed, and come so.
    if (!conn.deflater && features.includes(DEFLATE)) {
      conn.deflater = new Deflater();
      conn.inflater = new Inflater(MAX_INFLATED);
    }
    // Listed once authed, so another instance's frames for it find it: written beside `ready` and what follows, as
    // nothing the app asks for needs it. One that can't be written closes 1011, and the app dials again.
    if (!conn.listed) {
      conn.listed = true;
      conn.listing = this.list(conn, caller).catch((error) => {
        complain("socket", error);
        this.close(conn, CLOSE_TRY_AGAIN, "try again");
      });
    }
    return true;
  }

  private async list(conn: Conn, caller: Caller): Promise<void> {
    const at = performance.now();
    const [row] = await viewing(byKey(caller), () => this.deps.db.one(conn.team, (tx) => tx<{ hidden: string }[]>`insert into connections (connection_id, instance_id, kind, subject)
      values (${conn.connection}, ${this.deps.instanceId}, 'app', ${caller.keyId}) returning current_setting('fleetd.hidden') as hidden`));
    this.look(conn, caller, hiddenOf(row!.hidden), at);
    // Closed while it was written: closed() found no row to delete.
    if (conn.closed) await this.deps.db.one(conn.team, (tx) => tx`delete from connections where connection_id = ${conn.connection}`);
  }

  /** Records that `keyId`'s `last_used_ms` is already up to date as of `at`. */
  private recordTouch(team: string, keyId: string, at: number): void {
    let byKey = this.lastTouched.get(team);
    if (!byKey) this.lastTouched.set(team, (byKey = new Map()));
    const prev = byKey.get(keyId);
    if (prev === undefined || at > prev) byKey.set(keyId, at);
  }

  /**
   * Moves `keyId`'s `last_used_ms` in a separate short write outside any call transaction, throttled to at most one
   * write per key per `LAST_USED_EVERY_MS` so concurrent calls on the same key never wait on each other's key row.
   */
  private maybeTouch(team: string, keyId: string, now: number): void {
    if (this.draining) return;
    let byKey = this.lastTouched.get(team);
    const prev = byKey?.get(keyId);
    if (prev !== undefined && now - prev < LAST_USED_EVERY_MS) return;
    if (!byKey) this.lastTouched.set(team, (byKey = new Map()));
    // Mark before dispatching so concurrent calls on the same key never emit duplicate writes.
    byKey.set(keyId, now);
    const run = touchKey(this.deps.db, team, keyId, now)
      .catch((error) => {
        if (!this.draining && this.lastTouched.get(team) === byKey && byKey.get(keyId) === now) {
          if (prev === undefined) byKey.delete(keyId);
          else byKey.set(keyId, prev);
        }
        if (!this.draining) complain("key touch", error);
      })
      .finally(() => {
        this.touches.delete(run);
      });
    this.touches.add(run);
  }

  /** Verification options passed into `deps.call` so the key is checked read-only inside the call's own transaction. */
  private verifyOptions(conn: Conn, onVerified?: (caller: Caller) => void): { verify?: (tx: Tx) => Promise<Caller>; onCaller?: (caller: Caller) => void } | undefined {
    const hash = conn.keyHash;
    if (hash === undefined) return undefined;
    const now = this.deps.clock.now();
    return {
      verify: (tx: Tx) => verify(tx, hash, now, false),
      onCaller: (fresh: Caller) => {
        this.checkedAs(conn, hash, fresh);
        onVerified?.(fresh);
      },
    };
  }

  /** Whose the socket is, as a check of the key of `hash` read it. One signed in again with another key meanwhile stays that key's. */
  private checkedAs(conn: Conn, hash: string, fresh: Caller): void {
    if (conn.keyHash === hash) conn.caller = fresh;
  }

  /** The key as it is now: false (the refusal sent, the socket closed) when it was refused since it authed. */
  private async keyHolds(conn: Conn): Promise<boolean> {
    if (conn.keyHash === undefined) return true;
    const hash = conn.keyHash;
    const now = this.deps.clock.now();
    try {
      const fresh = await verifyIn(this.deps.db, conn.team, hash, now, false);
      this.checkedAs(conn, hash, fresh);
      this.maybeTouch(conn.team, fresh.keyId, now);
      return true;
    } catch (error) {
      if (!(error instanceof ToolError)) {
        complain("key check", error);
        return true;
      }
      this.send(conn, errorFrame(error));
      this.close(conn, CLOSE_UNAUTHORIZED, closeReason(error));
      return false;
    }
  }

  /**
   * What is hidden from `caller`, the socket's own, as a reading that began `at` found it; the newest one counts. A
   * streaming socket whose last snapshot showed other bots is sent a fresh one.
   */
  private look(conn: Conn, caller: Caller, hidden: Hidden, at: number): void {
    if (conn.closed || !conn.caller || at < conn.hiddenAt || viewerText(byKey(conn.caller)) !== viewerText(byKey(caller))) return;
    conn.hidden = hidden;
    conn.hiddenAt = at;
    this.settle(conn);
  }

  /** Sends a streaming socket a snapshot when its last one showed other bots than its person sees now. One that fails is made again at the next check. */
  private settle(conn: Conn): void {
    if (!conn.stream || conn.closed || conn.snapping > 0 || conn.hidden === undefined || (conn.snapped ?? NOTHING.text) === conn.hidden.text) return;
    void this.snapshot(conn, true);
  }

  private async snapshot(conn: Conn, checkKey = false): Promise<void> {
    conn.snapping++;
    let sent = false;
    try {
      sent = await viewing(byKey(conn.caller as Caller), () => this.snapshotNow(conn, checkKey));
    } catch (error) {
      complain("snapshot", error);
    } finally {
      conn.snapping--;
    }
    if (sent) this.settle(conn);
  }

  /** The snapshot as its socket's person sees it: whether it was sent. */
  private async snapshotNow(conn: Conn, checkKey: boolean): Promise<boolean> {
    const caller = conn.caller as Caller;
    const hash = conn.keyHash;
    const now = this.deps.clock.now();
    const at = performance.now();
    let verified: Caller | undefined;
    // Read in the snapshot's own transaction: exactly what it left out.
    let hidden: Hidden | undefined;
    const check = async (tx: Tx): Promise<Caller> => {
      const [who, here] = await together(checkKey && hash !== undefined ? verify(tx, hash, now, false) : Promise.resolve(caller), hiddenHere(tx));
      hidden = here;
      return who;
    };
    const onCaller = (fresh: Caller) => {
      if (!checkKey || hash === undefined) return;
      this.checkedAs(conn, hash, fresh);
      verified = fresh;
    };
    let status: CallOutcome;
    if (this.deps.serves("fleetd_status")) status = await this.deps.call(conn.team, caller, "fleetd_status", {}, { verify: check, onCaller });
    else {
      try {
        status = {
          output: await this.deps.db.transaction(conn.team, async (tx) => {
            const fresh = await check(tx);
            onCaller(fresh);
            return await snapshot(tx, fresh);
          }),
        };
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        this.send(conn, errorFrame(error));
        this.close(conn, CLOSE_UNAUTHORIZED, closeReason(error));
        return false;
      }
    }
    if (!status) return false;
    if (!("output" in status)) {
      this.send(conn, errorFrame(status.error));
      if (status.unauthorized) this.close(conn, CLOSE_UNAUTHORIZED, closeReason(status.error));
      else if (verified) this.maybeTouch(conn.team, verified.keyId, this.deps.clock.now());
      return false;
    }
    if (hidden) this.look(conn, caller, hidden, at);
    const read = hidden?.text;
    let s: Record<string, unknown>;
    let cut: Hidden | undefined;
    do {
      // Signed in with another key meanwhile: this was made for the one before, and the app asks for its own.
      if (conn.closed || conn.keyHash !== hash) return false;
      cut = conn.hidden;
      if (cut === undefined) {
        if (!hidden) console.error("app snapshot: what is hidden from its reader wasn't read, so it isn't sent");
        return false;
      }
      s = await this.without(conn, cut, status.output as Record<string, unknown>);
      // Taken off a bot since: what is newest counts, and `settle` reads again.
    } while (conn.keyHash !== hash || conn.hidden?.text !== cut.text);
    this.send(conn, { t: "snapshot", machines: s.machines, projects: s.projects, attention: s.attention, cursor: s.cursor, slots: s.slots, chats: s.chats });
    conn.snapped = read;
    // The apps read the live frame's board over the snapshot's: one pushed before (./slots.ts) gives way to this.
    if (s.slots) {
      this.send(conn, slotsFrame(this.deps.clock, s.slots as SlotState));
      this.slotsSent.set(conn, JSON.stringify(s.slots));
    }
    if (verified) this.maybeTouch(conn.team, verified.keyId, this.deps.clock.now());
    return true;
  }

  /** A snapshot without the bots hidden from its socket, whoever made it; the snapshot itself when none is. */
  private async without(conn: Conn, hidden: Hidden, s: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (hidden.bots.size === 0) return s;
    const attention = (s.attention ?? []) as HubEvent[];
    const about = attention.length === 0 ? undefined : await viewing(forSockets, () => this.deps.db.transaction(conn.team, (tx) => aboutBots(tx, attention)));
    const left = <T extends { projectRef: ProjectRef }>(list: T[] | undefined) => list?.filter((item) => !hidden.bots.has(botKey(item.projectRef)));
    return {
      ...s,
      projects: ((s.projects ?? []) as ProjectSummary[]).filter((p) => !hidden.bots.has(botKey(p))),
      attention: attention.filter((event) => shows(about?.get(event.seq), hidden)),
      ...(s.chats === undefined ? {} : { chats: left(s.chats as ProjectChatState[]) }),
      ...(s.slots === undefined ? {} : { slots: withoutHidden(s.slots as SlotState, hidden) }),
    };
  }

  /**
   * One tool call, checked as /mcp checks it and timed under `rid`; the answer `result` or `error`, with the call's id.
   * Past MAX_CALLS_IN_FLIGHT it waits for a running one to finish, and past MAX_CALLS_WAITING it is refused.
   */
  private call(conn: Conn, caller: Caller, id: string, tool: string, input: unknown, rid: string): void {
    const full = conn.calls >= MAX_CALLS_IN_FLIGHT;
    if (full && conn.waiting.length >= MAX_CALLS_WAITING) {
      const most = MAX_CALLS_IN_FLIGHT + MAX_CALLS_WAITING;
      this.send(conn, errorFrame(new ToolError("invalid", `Over ${most} calls sent and not yet answered.`, "Wait for a result before sending more calls."), id));
      return;
    }
    if (!this.counted(conn, id, tool === "chat_send" && isHuman(caller))) return;
    if (!full) return this.run(conn, caller, id, tool, input, rid, 0);
    const came = performance.now();
    conn.waiting.push(() => this.run(conn, caller, id, tool, input, rid, performance.now() - came));
  }

  /** A call that finished: the next one waiting starts. */
  private finished(conn: Conn): void {
    conn.calls--;
    if (!conn.closed) conn.waiting.shift()?.();
  }

  private run(conn: Conn, caller: Caller, id: string, tool: string, input: unknown, rid: string, queuedMs: number): void {
    conn.calls++;
    let verified: Caller | undefined;
    const verifyOpts = this.verifyOptions(conn, (fresh) => {
      verified = fresh;
    });
    void (async () => {
      let frame: Record<string, unknown>;
      let refused: Refusal | undefined;
      try {
        let asked = conn.reviewSplit ? input : unsplitInput(tool, input);
        if (!conn.heldTime) asked = unheldInput(tool, asked);
        const outcome = await this.deps.call(conn.team, caller, tool, asked, { ...verifyOpts, rid, queuedMs });
        if (outcome === undefined) {
          if (!(await this.keyHolds(conn))) {
            this.finished(conn);
            return;
          }
          frame = errorFrame(new ToolError("not_found", `No tool ${tool}.`, "Use a tool name from fleetd's MCP tool list."), id);
        } else if ("output" in outcome) {
          let output = conn.reviewSplit ? outcome.output : unsplitOutput(tool, outcome.output);
          if (!conn.heldTime) output = unheldOutput(tool, output);
          frame = { t: "result", id, output };
        } else {
          if (outcome.unauthorized === true) refused = outcome.error;
          frame = errorFrame(outcome.error, refused ? undefined : id);
        }
      } catch (error) {
        complain(`call ${tool}`, error);
        frame = errorFrame(internalError(), id);
      }
      this.send(conn, frame);
      if (refused) this.close(conn, CLOSE_UNAUTHORIZED, closeReason(refused));
      else if (verified) this.maybeTouch(conn.team, verified.keyId, this.deps.clock.now());
      this.finished(conn);
    })();
  }

  // ── Events ─────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The team's events after `cursor`, and what each of `callers` may be told of them: `hiddenTo` answers undefined for
   * one it wasn't read for. While the team limits no bot this is the one read of the page.
   */
  private async page(team: string, cursor: number, callers: Caller[]) {
    const at = performance.now();
    const rows = await viewing(forSockets, () => this.deps.db.one(team, (tx) => pageQuery(tx, cursor)));
    const events = mapEvents(rows);
    if (rows[0]?.limited !== true) {
      const shared = await sharedEvents(events, (load) => this.deps.db.transaction(team, load));
      return { at, events, shared, about: new Map<number, About>(), hiddenTo: (_: Caller): Hidden | undefined => NOTHING };
    }
    const [found, about, shared] = await viewing(forSockets, () => this.deps.db.transaction(team, (tx) =>
      together(hiddenFrom(tx, callers.map(byKey)), aboutBots(tx, events), sharedEvents(events, (load) => load(tx)))));
    return { at, events, shared, about, hiddenTo: (caller: Caller) => found(byKey(caller)) };
  }

  /** Sends one connection what came after its cursor, page by page, one read at a time (used for lagging catchup). */
  private async pump(conn: Conn): Promise<void> {
    if (conn.pumping !== "no") {
      conn.pumping = "again";
      return;
    }
    try {
      do {
        conn.pumping = "once";
        for (;;) {
          const stream = conn.stream;
          const caller = conn.caller;
          if (!stream || !caller || conn.closed) return;
          // Too far behind: it stops here, and the beat reads on from its cursor once the socket has taken it.
          if (conn.ws.getBufferedAmount() > MAX_QUEUED_BYTES) {
            conn.paused = true;
            return;
          }
          conn.paused = false;
          const { at, events, shared, about, hiddenTo } = await this.page(conn.team, stream.cursor, [caller]);
          if (conn.closed) return;
          // A newer `events` request replaced the stream meanwhile: this page was the old one's, and the loop reads
          // the new one's from its own cursor (its own pump found this one running and left the reading to it).
          if (conn.stream !== stream) continue;
          const hidden = hiddenTo(conn.caller ?? caller);
          if (!hidden) continue;
          for (const event of shared) if (event.seq > stream.cursor && visible(caller, event) && shows(about.get(event.seq), hidden)) this.send(conn, { t: "event", ...waitingFor(caller, event) });
          const last = events.at(-1);
          if (last) stream.cursor = Math.max(stream.cursor, last.seq);
          if (last) this.look(conn, caller, hidden, at);
          if (events.length < PAGE) break;
        }
      } while ((conn.pumping as Conn["pumping"]) === "again");
    } catch (error) {
      complain("events", error);
    } finally {
      conn.pumping = "no";
    }
  }

  /**
   * Shared team event pump: all caught-up streaming sockets of `team` share ONE `SELECT ... FROM events` round trip
   * per wake instead of opening N transactions for N sockets; any socket lagging more than PAGE behind pumps on its own.
   */
  private async pumpTeam(team: string): Promise<void> {
    const state = this.teamPumping.get(team);
    if (state !== undefined) {
      this.teamPumping.set(team, "again");
      return;
    }
    try {
      do {
        this.teamPumping.set(team, "once");
        for (;;) {
          const set = this.teams.get(team);
          if (!set || set.size === 0) return;
          const active: { conn: Conn; stream: { cursor: number }; caller: Caller }[] = [];
          for (const conn of set) {
            if (!conn.stream || !conn.caller || conn.closed) continue;
            if (conn.ws.getBufferedAmount() > MAX_QUEUED_BYTES) {
              conn.paused = true;
              continue;
            }
            conn.paused = false;
            active.push({ conn, stream: conn.stream, caller: conn.caller });
          }
          if (active.length === 0) break;
          let maxCursor = active[0]!.stream.cursor;
          for (const a of active) if (a.stream.cursor > maxCursor) maxCursor = a.stream.cursor;
          const group: typeof active = [];
          for (const a of active) {
            if (maxCursor - a.stream.cursor < PAGE) group.push(a);
            else void this.pump(a.conn);
          }
          if (group.length === 0) break;
          let minCursor = group[0]!.stream.cursor;
          for (const a of group) if (a.stream.cursor < minCursor) minCursor = a.stream.cursor;
          const { at, events, shared, about, hiddenTo } = await this.page(team, minCursor, group.map((a) => a.caller));
          if (events.length === 0) break;
          const lastSeq = events[events.length - 1]!.seq;
          for (const { conn, stream } of group) {
            if (conn.closed || conn.stream !== stream || !conn.caller) continue;
            const caller = conn.caller;
            const hidden = hiddenTo(caller);
            if (!hidden) {
              // Signed in as someone else meanwhile: what they see is read with a page of their own.
              void this.pump(conn);
              continue;
            }
            for (const event of shared) {
              if (event.seq > stream.cursor && visible(caller, event) && shows(about.get(event.seq), hidden)) this.send(conn, { t: "event", ...waitingFor(caller, event) });
            }
            if (lastSeq > stream.cursor) stream.cursor = lastSeq;
            this.look(conn, caller, hidden, at);
          }
          if (events.length < PAGE) break;
        }
      } while (this.teamPumping.get(team) === "again");
    } catch (error) {
      complain("events", error);
    } finally {
      this.teamPumping.delete(team);
    }
  }

  /** NOTIFY said the team has new events (undefined: any team, after a reconnect): read them, check keys on auth events. */
  async events(team: string | undefined, types?: ReadonlySet<string>): Promise<void> {
    const teams = team === undefined ? [...this.teams.keys()] : this.teams.has(team) ? [team] : [];
    const checkKeys = team === undefined || isAuthEvent(types);
    await Promise.all(
      teams.map(async (t) => {
        const set = this.teams.get(t);
        if (set && [...set].some((c) => c.stream !== undefined)) void this.pumpTeam(t);
        // Only check keys on revocation/people events (or reconnect): normal chat/task events skip the DB round trip.
        if (checkKeys) await this.recheck(t);
      }),
    );
  }

  /**
   * Checks the keys of the team's sockets as they are now: one revoked, or whose person was removed, on whichever
   * instance, closes with its refusal and 4401; the others go on as their key reads now, so a narrowed role or grant
   * holds for the events streamed next too. What is hidden from each is read with them, so a `project.access` that was
   * lost holds here too.
   */
  async recheck(team: string): Promise<void> {
    const held = [...(this.teams.get(team) ?? [])].filter((conn) => conn.keyHash !== undefined);
    if (held.length === 0) return void this.checked.delete(team);
    this.checked.set(team, this.deps.clock.now());
    try {
      const now = this.deps.clock.now();
      const unique = [...new Set(held.map((conn) => conn.keyHash as string))];
      const at = performance.now();
      const callers = held.flatMap((conn) => (conn.caller ? [byKey(conn.caller)] : []));
      const [hidden, found] = await viewing(forSockets, () => this.deps.db.transaction(team, async (tx) => {
        const [hidden, ...results] = await together(
          hiddenFrom(tx, callers),
          ...unique.map((hash) => verify(tx, hash, now, false).catch((error: unknown) => (error instanceof ToolError ? error : Promise.reject(error)))),
        );
        return [hidden, new Map(unique.map((hash, i) => [hash, results[i] as Caller | ToolError]))] as const;
      }));
      for (const conn of held) {
        const now = found.get(conn.keyHash as string);
        if (now === undefined || conn.closed) continue;
        if (!(now instanceof ToolError)) {
          conn.caller = now;
          const theirs = hidden(byKey(now));
          if (theirs) this.look(conn, now, theirs, at);
          continue;
        }
        this.send(conn, errorFrame(now));
        this.close(conn, CLOSE_UNAUTHORIZED, closeReason(now));
      }
    } catch (error) {
      complain("key check", error);
    }
  }

  /**
   * Every 5 s: closes the sockets nothing came from in QUIET_CLOSE_MS, pings idle and quiet ones, checks keys every
   * 15 s, reads on for streams every 30 s or once they drained.
   */
  async beat(): Promise<void> {
    const now = this.deps.clock.now();
    const reread = now - this.lastReread >= REREAD_MS;
    if (reread) this.lastReread = now;
    for (const [team, byKey] of this.lastTouched) {
      for (const [keyId, at] of byKey) if (now - at >= LAST_USED_EVERY_MS) byKey.delete(keyId);
      if (byKey.size === 0) this.lastTouched.delete(team);
    }
    await Promise.all(
      [...this.teams.keys()].map(async (team) => {
        let shouldPump = false;
        for (const conn of this.teams.get(team) ?? []) {
          const quiet = now - conn.heardAt;
          if (quiet >= QUIET_CLOSE_MS) {
            this.close(conn, CLOSE_QUIET, "nothing heard");
            continue;
          }
          // Sent to all along, a socket is still pinged when it is quiet: what it answers is how it shows it is there.
          if (now - conn.lastSent >= KEEPALIVE_MS || (quiet >= KEEPALIVE_MS && now - conn.pingedAt >= KEEPALIVE_MS)) {
            conn.lastSent = now;
            conn.pingedAt = now;
            conn.ws.ping();
          }
          // Every 30 s in case a notice was lost, and at once for a socket that stopped reading and has taken it all.
          if (conn.stream && (reread || (conn.paused && conn.ws.getBufferedAmount() <= MAX_QUEUED_BYTES))) shouldPump = true;
        }
        if (shouldPump) void this.pumpTeam(team);
        if (now - (this.checked.get(team) ?? 0) >= KEY_RECHECK_MS) await this.recheck(team);
      }),
    );
  }

  /**
   * The instance stops. Its app sockets are the frame's to close, with 1001 (APP_CLOSE_RESTART), spread out with the
   * rest and counted in its log; here they only stop writing rows, which go with the instance's own.
   */
  drain(): Promise<void> {
    this.draining = true;
    return Promise.allSettled(this.touches).then(() => {});
  }

  // ── Frames for sockets anywhere ────────────────────────────────────────────────────────────────────────────

  /** Whether this instance holds an app socket of `team`. */
  holds(team: string): boolean {
    return (this.teams.get(team)?.size ?? 0) > 0;
  }

  /** The teams this instance holds an app socket of. */
  held(): string[] {
    return [...this.teams.keys()];
  }

  /**
   * The slot board to each of this instance's signed-in app sockets of `team`, its caller's own (./slots.ts): how many
   * took it, each without the bots hidden from it. `changed`: only to a socket whose last board was another, as a recheck sends it.
   */
  deliverSlots(team: string, boardOf: (caller: Caller) => SlotState, changed = false): number {
    let sent = 0;
    for (const conn of this.teams.get(team) ?? []) {
      // What is hidden from it isn't read yet: its snapshot, on its way, brings the board.
      if (!conn.caller || !conn.hidden) continue;
      const board = withoutHidden(boardOf(conn.caller), conn.hidden);
      const text = JSON.stringify(board);
      if (changed && this.slotsSent.get(conn) === text) continue;
      if (this.push(conn, JSON.stringify(slotsFrame(this.deps.clock, board)))) {
        this.slotsSent.set(conn, text);
        sent++;
      }
    }
    return sent;
  }

  /**
   * Delivers `frame` to this instance's app sockets of `team` (those of `connections` when given): how many. With the
   * bot it is about, only to those whose person sees it.
   */
  deliver(team: string, frame: unknown, connections?: string[], bot?: ProjectRef): number {
    const text = JSON.stringify(frame);
    let sent = 0;
    for (const conn of this.teams.get(team) ?? []) {
      if (!conn.caller || (connections && !connections.includes(conn.connection)) || (bot && !seesBot(conn, bot))) continue;
      if (this.push(conn, text)) sent++;
    }
    return sent;
  }

  /**
   * Sends `frame` (chat text, a live frame) to the team's app sockets on every instance, or to `connections` only:
   * this instance's directly, another's over the peer path. How many sockets took it. Another instance's socket is
   * found by its `connections` row, which is written just after its `ready` (`ready`), not before.
   * A frame about a bot names it (`bot`), and goes only to those whose person sees it: each instance checks its own.
   */
  async sendToApps(team: string, frame: unknown, connections?: string[], bot?: ProjectRef): Promise<number> {
    const rows = await this.deps.db.one(team, (tx) => tx<{ connection_id: string; instance_id: string; address: string }[]>`
      select c.connection_id, c.instance_id, i.address from connections c join instances i using (instance_id)
      where c.kind = 'app' and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`);
    const elsewhere = new Map<string, string[]>();
    for (const row of rows) {
      if (row.instance_id === this.deps.instanceId || (connections && !connections.includes(row.connection_id))) continue;
      elsewhere.set(row.address, [...(elsewhere.get(row.address) ?? []), row.connection_id]);
    }
    let sent = this.deliver(team, frame, connections, bot);
    const answers = await Promise.all([...elsewhere].map(([address, ids]) => this.deps.peer(address, "/app/send", { team, frame, connections: ids, ...(bot === undefined ? {} : { bot }) })));
    for (const answer of answers) sent += Number((answer as { sent?: unknown } | undefined)?.sent ?? 0) || 0;
    return sent;
  }
}
