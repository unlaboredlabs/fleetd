// The shape of an area: one of the hub's modules as this service serves it, in a directory of its own
// (src/<area>/, tests in test/<area>/). Its `area.ts` exports `area`, a plain object that says what the area serves;
// an instance is handed the list of them, which `/mcp`, the jobs loop and the route table read
// (src/registry.ts). Nothing here is a plugin system: an area is imported like any other file.
//
// Everything an area needs from the frame is imported from this file, and nothing else of the frame.
//
// An area keeps nothing in module-level variables: an instance's state dies with it, and the tests run two
// instances in one process. What must live per instance (open sockets, requests in flight) goes through
// `perInstance`.
import type { ServerWebSocket } from "bun";
import type { ErrorReason, ToolMap } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { HubToNodeTag, NodeToHubTag } from "fleetd/shared/wire_tags";
import type { ToolName } from "fleetd/tools";
import type { Caller } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Db, Tx } from "./db.ts";
import type { Job } from "./jobs.ts";
import type { Label } from "./sees.ts";

export { allows, allowsEverywhere, type Caller, isHuman, numberOf, projectExists, requireHuman, requireRole, unknownProject } from "./auth.ts";
export { afterCommit, type Db, isUuid, scopeOf, together, type Tx, upFront } from "./db.ts";
export { append, eventsFirst, type NewEvent } from "./events.ts";
/** A team's row over one of its limits (SQLSTATE FL001), as the refusal the frame answers; for an area that answers it itself (a machine's link). */
export { LIMIT_FIX, limitRefusal, peopleFix, refusal } from "./call.ts";
export { acquireLease, addJob, failingJobs, type Job, jobNow, keepingLease, messageKind, releaseLease, soonKind, WALK_BUDGET_MS, walked } from "./jobs.ts";
/** Who is looking, which decides the limited bots a transaction sees (src/viewer.ts). */
export { byBot, byConnector, byKey, byPerson, bySystem, type Ticked, type Viewer, viewer, viewing } from "./viewer.ts";
/** What a job, a route without a key, a peer path or a computer's frame sees (src/sees.ts), said where it is declared. */
export { type Label, seeing } from "./sees.ts";
/** An error as a log line carries it: its kind and message, never the whole object (a Postgres error's `detail` holds row values). */
export { failure } from "./log.ts";

/** The team's next number under `counter` (T12, D7): its row stays locked until the transaction ends. */
export async function next(tx: Tx, counter: string): Promise<number> {
  const [row] = await tx<{ n: string }[]>`select fleetd_next(${counter}) as n`;
  return Number(row?.n);
}

/** What an instance hands every handler: the same for all its areas, and gone when it stops. */
export type Service = {
  readonly db: Db;
  readonly clock: Clock;
  readonly config: Config;
  /** This instance's row, and where the others dial it. */
  readonly instance: {
    readonly id: string;
    readonly name: string;
    readonly peerAddress: string;
    /** The port its HTTP serves on, once it does: the team's hosted sessions link to it. */
    readonly httpPort: number;
  };
  readonly registry: Registry;
  /** A tool call as `/mcp` makes it: its answer or its refusal; undefined for a tool that isn't served. */
  call(
    team: string,
    caller: Caller,
    tool: string,
    input: unknown,
    options?: { verify?: (tx: Tx) => Promise<Caller>; onCaller?: (caller: Caller) => void },
  ): Promise<{ value: unknown; isError: boolean; unauthorized?: true } | undefined>;
  /** POSTs JSON to another instance's peer path (`Area.peer`), within 2 s or `timeoutMs`; undefined when it didn't answer. */
  peer(address: string, path: string, body: unknown, timeoutMs?: number): Promise<Response | undefined>;
  /**
   * POSTs `body`, a stream that may stay open as long as the bytes flow, to another instance's peer path, with
   * `headers`: the answer streams back as it comes. Only `signal` ends it early; rejects when it can't reach it.
   */
  peerStream(address: string, path: string, headers: Record<string, string>, body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<Response>;
  /** The team's own address, `https://<team>.<base domain>`. */
  hubUrl(team: string): Promise<string>;
  /**
   * Closes every socket of the team this instance holds, the frame's and the areas', spread out as a drain is, with
   * 1008 and the refusal's message as the reason; and forgets the team's name, so its next request looks it up
   * again. How many it closes.
   */
  hangUp(team: string, refusal: Refusal): number;
  /** How many sockets this instance holds for each team, the frame's and the areas'. */
  openSockets(): ReadonlyMap<string, number>;
  /** How many sockets this instance holds in all: the areas', and the operator's probes. */
  sockets(): { team: number; probe: number };
  /** The number of the fleetd build this instance was made with (`0.9.267`), once looked up from rollout.json; undefined until then or unbuilt. */
  fleetdBuild?(): string | undefined;
  /** False when the instance was started with no timers (a test's): an area starts no loop of its own either. */
  readonly timers: boolean;
};

/** A job's run: inside its team's transaction. */
export type Run = { readonly tx: Tx; readonly team: string; readonly clock: Clock; readonly service: Service };
/** A tool call: inside the caller's team's transaction. */
export type Call = Run & { readonly caller: Caller };

/** A tool as its contract types it; the frame has decoded the input and checked the tool's role. */
export type Tool<N extends ToolName = ToolName> = (call: Call, input: ToolMap[N]["input"]) => Promise<ToolMap[N]["output"]>;
export type Outside<N extends ToolName = ToolName> = {
  readonly inside?: (input: ToolMap[N]["input"]) => Tool<N> | undefined;
  readonly outside: (call: Omit<Call, "tx">, input: ToolMap[N]["input"]) => Promise<ToolMap[N]["output"]>;
};
/**
 * A tool that must not hold a transaction while it works (it waits on a machine, or for an event): it gets no
 * `tx` and opens its own, short ones, with `call.service.db.transaction(call.team, …)`.
 */
export const outside = <N extends ToolName>(work: Outside<N>["outside"]): Outside<N> => ({ outside: work });

/**
 * A job kind's handler. Returning finishes the job in the same transaction; throwing rolls it back, and the job is
 * due again after a wait that doubles from its lease up to an hour, for as long as it exists (`job.attempts` counts
 * the tries in a row; src/jobs.ts). A kind that should give up caps its own tries. A job that repeats adds its next one.
 */
export type JobHandler = (run: Run, job: Job) => Promise<void>;
export type OutsideJob = {
  readonly outside: (run: Omit<Run, "tx">, job: Job) => Promise<void>;
  readonly key?: (job: Job) => string;
  readonly lane?: "background";
};
/**
 * A job kind whose work must not hold a transaction (it waits on GitHub, or a machine): it gets no `tx` and opens its
 * own, short ones. It runs beside its team's other jobs, not ahead of them, at most a few of a team at once per
 * instance. The frame renews its lease while it runs and finishes it in a transaction of its own once it returns; a
 * throw is a failed try as with any handler. What it wrote before a throw stays written, so a try must be safe to run
 * again. With `key`, two of one key (a machine, a change) never run at once, on any instance. With `lane: "background"`,
 * the job runs in an isolated lower-priority outside lane so slow external endpoints never starve product work.
 */
export const outsideJob = (work: OutsideJob["outside"], options: { key?: (job: Job) => string; lane?: "background" } = {}): OutsideJob => ({
  outside: work,
  ...(options.key ? { key: options.key } : {}),
  ...(options.lane ? { lane: options.lane } : {}),
});
export type AnyJob = JobHandler | OutsideJob;

/** An HTTP request an area's route takes. */
export type Asked = {
  readonly request: Request;
  readonly url: URL;
  /** The team in the address; empty on a host of no team (`Route.host`). */
  readonly team: string;
  /** With `auth: "key"`. */
  readonly caller?: Caller;
  /** What the path's `{name}` parts hold. */
  readonly params: Readonly<Record<string, string>>;
  /** Who asks: the address the front names, where the service has one (src/instance.ts `Front`), else the socket's own. */
  readonly remote: string;
  /** With `auth: "session"`: how long its signing in took (`Took`). */
  readonly took?: Took;
};
/**
 * A signed-in request's steps so far, for a connect's log line (src/app/channel.ts): when it began
 * (`performance.now()`), and the ms its session's read and its key's check took.
 */
export type Took = { at: number; session?: number; key: number };
/** What a socket of an area's route carries; `state` is the area's own. */
export type SocketData = Omit<Asked, "request" | "params"> & { readonly connection: string; state: unknown };
export type AreaSocket = ServerWebSocket<SocketData>;
/**
 * A text frame this long or longer goes compressed (permessage-deflate, RFC 7692) to a socket that agreed to it in its
 * upgrade: Chromium and Firefox (readsDeflate in src/http_front.ts), and the web app's page has no other way to get
 * frames compressed. Bun only agrees (src/instance.ts) and compresses nothing unless `send` is told to, frame by
 * frame. Each frame is compressed alone (no context kept between them), so a shorter one would come out about as long
 * as it went in.
 */
export const NATIVE_DEFLATE_BYTES = 256;
/** `ws.send` of a text frame: compressed when the socket agreed to it and the frame is long enough to gain. */
export const sendText = (ws: ServerWebSocket<unknown>, text: string): number => ws.send(text, text.length >= NATIVE_DEFLATE_BYTES);
/**
 * A WebSocket an area holds. The frame upgrades and tells of it; the area sends and closes by itself, and writes
 * its own `connections` row when it knows whose socket it is. A socket's messages run one after another.
 */
export type Channel = {
  /** Before the upgrade, with its request: a Response it answers is the answer, anything else is the socket's `state`. */
  upgrade?(asked: Asked, service: Service): Promise<unknown>;
  open(ws: AreaSocket, service: Service): void | Promise<void>;
  message(ws: AreaSocket, raw: string | Buffer, service: Service): void | Promise<void>;
  close(ws: AreaSocket, code: number, reason: string, service: Service): void;
  /** What a stopping instance closes a socket with that is still open after `Area.drain`; 1001 without. */
  readonly drainCode?: number;
  /**
   * A person's app: a stopping instance closes it as soon as the front router sends none here, before it waits for what
   * is under way (connections into private networks, model answers), as it only has to dial again. Without, last.
   */
  readonly person?: true;
  /**
   * What a socket of this kind is closed with when its team is deleted, or dials a deleted team's address: the close
   * its client stops on for good (a machine's 4001, an app's 4401). Without, 1008, which a client redials after.
   */
  readonly goneCode?: number;
  /**
   * Whether the socket counts against its team's open sockets now; absent, always. A socket whose credential comes
   * after the upgrade (an app's `auth` frame, a machine's hello) counts once it is signed in, so sockets with no key
   * can't use up a team's limit; until then it waits, under the instance's own caps per address (src/waiting.ts),
   * and each message it sends is at most WAITING_FRAME_BYTES. The area checks the team's limit again when it signs
   * the socket in.
   */
  counts?(ws: AreaSocket): boolean;
  /** With `counts`: whether the upgrade's state already holds the credential (a key in the upgrade), so it never waits. */
  signed?(state: unknown): boolean;
  /** Headers the upgrade's 101 carries, from its state: a subprotocol the other end chose (a share link's dev server). */
  headers?(state: unknown): Record<string, string> | undefined;
  /** Something came from the socket: any frame, or a WebSocket ping or pong, before the channel reads it. */
  heard?(ws: AreaSocket, service: Service): void;
};
export type Route = {
  readonly method: "GET" | "POST" | "ANY";
  /** As the hub writes it: `/pair`, `/hooks/{automation_id}/{secret}`. */
  readonly path: string;
  /**
   * `key`: the bearer must be a key of the team in the address, 401 otherwise. `team`: no key, only the team in
   * the address (what follows is the credential: a pairing code, a machine's signed hello). `none`: with `host`.
   * `session`: with `host` and `session`, which reads the team and a key of it from the request itself (the web
   * app's cookie); the frame then serves it as a `key` route of that team, its areas' `admit` included.
   */
  readonly auth: "key" | "team" | "none" | "session";
  /** A name under the base domain that is no team's (`accounts`): the route answers there, and only there. */
  readonly host?: string;
  /**
   * With `auth: "session"`: the team and its key, read from the request alone, or the Response that refuses it.
   * `holds` reads the session (a refusal, or undefined when it holds that team's key) while the frame checks the key.
   */
  readonly session?: (asked: Asked, service: Service) => { team: string; key: string; holds: Promise<Response | undefined> } | Response;
  // Its label's own fields (src/sees.ts): of a route without a key, or of one that is the workspace's work whoever asks.
} & (Label | { readonly sees?: undefined }) & ({ handle(asked: Asked, service: Service): Promise<Response> } | { readonly socket: Channel });

/** A message from a machine, by its tag. Whoever holds `/node/link` hands each to every area that takes its tag, with
 * the link it came on (`link`: a new number each time the machine links again). */
export type NodeHandler = (from: { readonly team: string; readonly machine: string; readonly link?: number; readonly runs?: CallRuns; readonly turn?: string[] }, frame: { readonly t: NodeToHubTag } & Record<string, unknown>, service: Service) => void | Promise<void>;
export type CallRuns = string[] | { run: string; updatedAt: string; order: string | null; binding: string };
/** A frame from an app, by its `t`. Whoever holds `/app` hands each to the one area that takes it. */
export type AppHandler = (
  /**
   * `send` is false once the app's socket is gone: a handler that streams to it stops there. `onClose` tells a handler
   * that keeps something for the socket when it closes (at once, when it has).
   */
  from: { readonly team: string; readonly caller: Caller; readonly connection: string; send(frame: unknown): boolean; onClose?(fn: () => void): void },
  frame: { readonly t: string } & Record<string, unknown>,
  service: Service,
) => void | Promise<void>;

/**
 * Why the frame doesn't serve a team: `status` for HTTP, the hub's ToolError code and words for whoever reads them
 * (`forbidden` while the team is held, `failed` over a limit), and with 429 when to try again.
 */
export type Refusal = { readonly status: 403 | 429; readonly code: "forbidden" | "failed"; readonly message: string; readonly fix: string; readonly reason?: ErrorReason; readonly retryAfterSeconds?: number };
/** Every socket of a team that was deleted closes with this one, by which `Service.hangUp` knows a delete from a hold. */
export const GONE: Refusal = { status: 403, code: "forbidden", message: "This workspace was deleted.", fix: "Sign in again: it is no longer on fleetd." };
/**
 * What the frame is about to do for a team: serve a request on its host (`socket` when it upgrades), or run its jobs.
 * A request is asked about twice: before its key is looked up (`signed` false), and again once the key is accepted
 * (`signed` true), so what is counted against a team is only what its own keys sent. A route whose credential is its
 * own (`auth: "team"`) is asked about once, unsigned. `said`: it is a person's own chat message, which the team's
 * requests a minute neither refuse nor count. A team whose jobs are refused is asked again of each job kind
 * (`jobKind`), and runs the kinds admitted: a workspace being moved in runs only its import.
 */
export type Ask = { readonly kind: "request"; readonly path: string; readonly socket: boolean; readonly signed: boolean; readonly said?: boolean } | { readonly kind: "job"; readonly jobKind?: string };
/**
 * Answered from memory, before any query: it runs on every request. A throw is logged and admits, so a bug in one
 * area doesn't shut every team out.
 */
export type Admit = (service: Service, team: string, ask: Ask) => Refusal | undefined;

type InsideTool = (call: Call, input: never) => Promise<unknown>;
export type AnyTool = InsideTool | {
  readonly inside?: (input: never) => InsideTool | undefined;
  readonly outside: (call: Omit<Call, "tx">, input: never) => Promise<unknown>;
};
export type Guard = (call: Call, tool: ToolName, input: unknown) => Promise<void>;
/**
 * What an observer made of a call before it ran (the hub's registry observers): `ok` once it went through, in the
 * call's own transaction for a tool that holds one; `refused` once it was refused as `forbidden`, in a transaction of
 * its own (the call's rolled back). A call that failed otherwise changed nothing and is told nothing.
 */
export type Observed = { ok(tx: Tx, output: unknown): Promise<void>; refused(tx: Tx): Promise<void> };
/** Watches the calls of `tools`: plans, in a transaction as the team, before the call runs (what it acts on, by name). */
export type Observer = { readonly tools: readonly ToolName[]; plan(call: Call, tool: ToolName, input: unknown): Promise<Observed | undefined> };
/** `forever()` lifts the peer server's idle cut-off (IDLE_SECONDS, src/instance.ts) from this request: a stream that may sit quiet for long. */
export type PeerHandler = (request: Request, service: Service, forever: () => void) => Promise<Response>;

export type Area = {
  /** The directory's name. */
  readonly name: string;
  readonly tools?: { readonly [N in ToolName]?: Tool<N> | Outside<N> };
  /**
   * Runs before every tool call, any area's, in the call's transaction (before an `outside` tool, in one of its
   * own): it throws the refusal. For what gates every tool, as the hub's registry does.
   */
  readonly guard?: Guard;
  /** Told of the calls of some tools, any area's, before and after (the audit log's). */
  readonly observe?: Observer;
  /**
   * Runs before the frame serves a team anything: a request on its host (the area routes', `/mcp`, the sockets'
   * upgrades) and, per team, its due jobs. A refusal ends the request with its status; a job waits.
   */
  readonly admit?: Admit;
  /** Job kinds, each named `<area>.<what>`. */
  readonly jobs?: Readonly<Record<string, AnyJob>>;
  readonly routes?: readonly Route[];
  readonly node?: { readonly [T in NodeToHubTag]?: NodeHandler };
  readonly app?: Readonly<Record<string, AppHandler>>;
  /** POST paths on the peer server (instance to instance, mutual TLS), each under `/<area>/`. */
  readonly peer?: Readonly<Record<string, PeerHandler>>;
  /** Its new ones, named `<UTC yyyymmddhhmm>_<area>_<what>`, as the file in migrations/; those of before are in ./migrations_history.ts. */
  readonly migrations?: readonly Migration[];
  /** The kinds this area sends down the machine link, and the hub's loops its jobs stand in for: a test reads them to find one that is missing. */
  readonly sends?: readonly HubToNodeTag[];
  readonly loops?: readonly string[];
  /**
   * What this release's code of the area does that an earlier one doesn't, listed on the instance's row (`abilities`):
   * a newer release writes what an instance without one would misread only once every live instance lists it.
   */
  readonly abilities?: readonly string[];
  /** Once, as the instance is built, before it takes a socket or a job: what it wires into other areas' per-instance state. */
  start?(service: Service): void;
  /** Once at the start too, after the schema is found as it should be and before a socket or a job is taken: what it throws is a refused start. */
  check?(service: Service): Promise<void>;
  /** Every 5 s, with the instance's own beat. One still under way is left to end: the next comes after it. */
  beat?(service: Service): void | Promise<void>;
  /**
   * Every 5 s too, beside `beat` and never waiting on it, nor on any other area's: a lease's renewal (a few rows), so
   * a beat that takes long (a team's box starting) never lets the lease run out under a live holder.
   */
  lease?(service: Service): void | Promise<void>;
  /** A stopping instance waits for it before it closes the sockets still open. */
  drain?(service: Service): void | Promise<void>;
  /** A team has new events (a notice); without a team, any may have (a fresh LISTEN, the slow re-read). `types` holds the event types in the notice when known. */
  events?(service: Service, team: string | undefined, types?: ReadonlySet<string>): void;
};
export type Migration = { readonly name: string; readonly sql: string };

/** Every area's declarations by what they answer to (src/registry.ts builds it, and refuses two areas on one name). */
export type Registry = {
  readonly areas: readonly Area[];
  readonly tools: ReadonlyMap<string, AnyTool>;
  readonly guards: readonly Guard[];
  /** Each observed tool's observers. */
  readonly observers: ReadonlyMap<string, readonly Observer[]>;
  readonly admits: readonly Admit[];
  readonly jobs: ReadonlyMap<string, AnyJob>;
  readonly routes: readonly Route[];
  readonly node: ReadonlyMap<string, readonly NodeHandler[]>;
  readonly app: ReadonlyMap<string, AppHandler>;
  readonly peer: ReadonlyMap<string, PeerHandler>;
  readonly sends: ReadonlySet<string>;
  readonly loops: ReadonlySet<string>;
  /** The names under the base domain that routes answer on, never a team's. */
  readonly hosts: ReadonlySet<string>;
};

/** State an area keeps per instance: made at the first ask, and another area reaches it the same way. */
export function perInstance<T>(make: (service: Service) => T): (service: Service) => T {
  const made = new WeakMap<Service, { state: T }>();
  return (service) => {
    let held = made.get(service);
    if (!held) made.set(service, (held = { state: make(service) }));
    return held.state;
  };
}

/**
 * When the i-th of n sockets closes after shutdown starts: 200 a second, or faster when that would take more than
 * 10 s. Those behind them reconnect to the other instances at that pace, not all at once.
 */
export const closeDelayMs = (i: number, n: number): number => Math.min(i * 5, (i * 10_000) / n);
