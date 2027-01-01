// One instance of the service. It keeps nothing of its own but its open sockets: what the hub holds in memory is
// rows here (src/jobs.ts, the connections list, events), so any instance can serve any request, and one can go
// away at any moment.
//
// - A request's team is the one in its address (<team>.<base-domain>), and its key must be a key of that team: the
//   key is looked up inside the team's own transaction, where another team's key doesn't exist.
// - Every instance keeps a row in `instances`, refreshed every 5 s until it exits, on its liveness connection
//   (src/db.ts `live`), which no other work holds up. One not seen for DEAD_SECONDS is dead to the others: they
//   delete its row, and its connections rows go with it. A name has one row: an instance never takes the name of one
//   that is still refreshing its row. One that knows it is the only one (`Options.alone`) leaves out what is there for
//   the others.
// - `connections` says which instance holds which socket. A frame for a socket held elsewhere is handed to that
//   instance over TLS (src/tls.ts, the areas' peer paths), which checks the socket's team itself.
// - Events are rows numbered per team. NOTIFY wakes the instances (src/events.ts), which tell the areas (`events`);
//   each area reads the rows under the team, and the slow timer tells them again in case a notice was lost.
//
// - What it serves is what the areas it is handed declare (src/area.ts, src/registry.ts): their tools on /mcp
//   (src/mcp.ts), their routes and sockets, their jobs (src/jobs.ts), their paths on the peer server, and their hooks
//   at the beat, at new events and at the drain. The frame holds the team's address, the key and the request's transaction.
//
// Every socket but the operator's probes is an area's (`/app` the app area's, `/node/link` the link's): the
// frame upgrades it, counts it against its team and closes it at the end. One whose credential comes after the
// upgrade waits until it shows it, under this instance's caps per address and in all (src/waiting.ts), not the team's.
//
// The operator's host (ops.<base domain>) is private code's (src/plugs/frame.ts `operatorHost`), draining or not. The frame
// holds its probe sockets: plain sockets with no team that say which instance took them, for counting how sockets
// split and drain.
import { randomUUID } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import { type Clock, systemClock } from "fleetd/shared/clock";
import { setSettingsFlavour } from "fleetd/shared/settings_path";
import { type Area, type AreaSocket, type Asked, type Channel, closeDelayMs, GONE, type Migration, type Refusal, type Route, type Service, type SocketData as AreaData, type Took } from "./area.ts";
import type { Caller } from "./auth.ts";
import { callTool, limitRefusal, refusal, refusedResponse } from "./call.ts";
import type { Config } from "./config.ts";
import { connect, unnamedLine, upFront } from "./db.ts";
import { type Listener, listen, MANAGED_FAILURE } from "./events.ts";
import { callerIn } from "./keys/index.ts";
import { freeClaims, jobsLoop } from "./jobs.ts";
import { awakeBeat } from "./awake.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { mcp } from "./mcp.ts";
import { pending } from "./migrate.ts";
import { abilities, answersDone, builtFrom, deployHeld, everyHost, noteError, operatorHost, teamsHeld, wasDeleted } from "./plugs/frame.ts";
import { registry as registryOf, routeFor } from "./registry.ts";
import { peerViewer, routeViewer, viewerHeader } from "./sees.ts";
import { roleProblems } from "./schema_check.ts";
import { PREVIEW_HOST, PREVIEW_WAIT_SECONDS, previewName } from "./share_links/host.ts";
import { identity, PEER_NAME } from "./tls.ts";
import { type HttpFront, SOCKET_ADDRESS, startHttpFront } from "./http_front.ts";
import { type PinBuild, pinBuild } from "./fleetd_build.ts";
import { HSTS, teamOrigin, WEB_HOST, webOrigin } from "./web/origin.ts";
import { plainPage } from "./web/page.ts";
import { byKey, type Viewer, viewing } from "./viewer.ts";
import { Waiting, WAITING_FRAME_BYTES, type WaitingCaps } from "./waiting.ts";
import { BEAT_MS, DEAD_SECONDS } from "./liveness.ts";
import { updateTotals } from "./app/errors.ts";

export { BEAT_MS, DEAD_SECONDS };
/** How long a starting instance gives the holder of its name to refresh its row: a beat, and some. */
export const NAME_HELD_MS = BEAT_MS + 2_000;

/** An instance whose own row was older than this at its refresh was away itself, and sweeps no other's then. */
export const AWAY_SECONDS = (2 * BEAT_MS) / 1000;
export const REREAD_MS = 30_000;
/** How often an instance looks for due jobs while active; backs off to JOBS_IDLE_MAX_MS when idle and resets on any event or job wake. */
export const JOBS_MS = 1_000;
export const JOBS_IDLE_MAX_MS = 10_000;
/** Next jobs poll delay: resets to JOBS_MS after activity, doubles up to JOBS_IDLE_MAX_MS across empty rounds. */
export const nextJobsDelayMs = (currentMs: number, active: boolean): number => (active ? JOBS_MS : Math.min(currentMs * 2, JOBS_IDLE_MAX_MS));
/** How long a team's name is taken for its id without looking again. */
const TEAM_NAME_MS = 60_000;
/**
 * A WebSocket message's limit. Bun takes one per server, and holds a message whole before it is handed on, so a
 * socket can make the instance hold this much before anyone looks at it. The hub's 128 MiB is for its browser relay,
 * which isn't served here.
 */
export const MAX_FRAME_BYTES = 32 << 20;
/** "Message Too Big": a waiting socket's message over WAITING_FRAME_BYTES. */
const CLOSE_TOO_BIG = 1009;
/** A dial to a peer, and its answer. */
export const PEER_TIMEOUT_MS = 2_000;
/**
 * How long a stop waits for the requests under way to be answered: within the half minute a proxy in front of it
 * usually leaves them, so a longer wait would have no one to answer.
 */
const ANSWER_MS = 28_000;
/** Alone, leave time for a client's first packet to be retransmitted without spending the service manager's whole stop timeout. */
const FIRST_BODY_BYTE_MS = 2_000;
/** GET /version reads the instances' rows at most this often. */
const VERSION_KEPT_MS = 10_000;
/**
 * How long a request may stay silent on either server before Bun cuts its socket. Bun's own 10 s cuts a request with
 * no body (a GET, a POST like a move's Undo) whose handler is still at work, and it is never answered. Longer
 * than an edge proxy usually waits for an answer, so no handler is cut under its client; a dead socket still closes
 * within it. WebSockets keep their own (`websocket.idleTimeout`).
 */
export const IDLE_SECONDS = 120;
/** A route's handler that takes longer says so in the log, with its team's id and the host, so the operator can see it ran once. */
export const SLOW_REQUEST_MS = 10_000;

export { closeDelayMs };

/** The operator's probe socket: no team, no row. */
type ProbeData = { probe: true };
type Probe = ServerWebSocket<ProbeData>;
/** A socket of an area's route (src/area.ts): the area's own to speak on, the frame's to count and to close at the end. */
/**
 * `front`: it came in through the front (`Front`), so it may be closed for the front to send its next dial elsewhere.
 * The service's own sockets to its loopback never did: closed, they would only come back here.
 */
type HeldData = AreaData & { channel: Channel; looks: Viewer | undefined; chain: Promise<void>; waiting?: string; front?: true };
type Held = ServerWebSocket<HeldData>;

export type Instance = {
  readonly id: string;
  readonly httpPort: number;
  /** As the other instances dial it. */
  readonly peerAddress: string;
  /** What the areas' handlers are handed: a test reaches an area's state on this instance through it. */
  readonly service: Service;
  /** What the 5 s timer does: refresh the row, sweep the dead, then each area's `beat` not still under way from the one before. */
  beat(): Promise<void>;
  /** What the 1 s timer does: run the due jobs, once. How many ran to their end. */
  jobs(): Promise<number>;
  /** What the slow timer does: replace an old LISTEN connection, re-read events. */
  tick(): Promise<void>;
  /**
   * SIGTERM: say so in the row, serve on until the front has gone elsewhere (`leave`), then close people's app sockets (1001), spread out; once the connections and jobs under way have
   * ended, accept nothing new, wait for the areas' `drain`, close machine links (1012) and what else is open (1001) spread out, remove the row. The row is refreshed until then: the others don't take a stopping instance for dead while its sockets close.
   */
  stop(): Promise<void>;
};

/** A socket that came in through the front, signed in: its team, and `redial`, which closes it as a drain does unless it is closed by now or the instance stops. True when it did. */
export type FrontSocket = { team: string | undefined; redial(why: string): boolean };

/**
 * What stands before the instances and picks one for each request, where there is such a thing. Whoever starts the
 * service knows it, and says here how the service works with it. Without one no header says who asks (each request is
 * its own connection's), no answer is marked and no socket is moved: any instance serves any request.
 */
export type Front = {
  /** The caller's address as the front names it, for a request that came in through it; undefined for one that came past it. */
  caller(request: Request): string | undefined;
  /** Every request, as it comes in. */
  asked?(service: Service, request: Request): void;
  /** Every answer, as it goes out; an upgrade to a WebSocket has none. */
  answered?(service: Service, answer: Response): void;
  /** A socket of the team's that came in through it is here, signed in. */
  arrived?(service: Service, team: string): void;
  /** Beside each beat, one at a time and never holding it up: the sockets that came in through it, to send on those that belong elsewhere. */
  beat?(service: Service, sockets: () => FrontSocket[]): Promise<void>;
};

export type Options = {
  clock?: Clock;
  /** False: no timers, the caller calls beat(), tick() and jobs() (tests). */
  timers?: boolean;
  /** The areas it serves. */
  areas: readonly Area[];
  /** The migrations the database must have for them. */
  migrations: readonly Migration[];
  /** What goes into the instances' own certificate beside the shared key (src/tls.ts `identity`), the same for them all. */
  peerSalt?: string;
  /** NAME_HELD_MS, shorter in tests. */
  nameHeldMs?: number;
  /** Called once the instance has stopped by itself: another instance holds its name. */
  lost?: () => void;
  /** The caps on sockets waiting for their credential (src/waiting.ts), other in tests. */
  waiting?: WaitingCaps;
  /** What stands before the instances (`Front`); without one, nothing does. */
  front?: Front;
  /** What a stop waits for before it refuses requests: the front sending none here. Without it, nothing. */
  leave?: () => Promise<unknown>;
  /**
   * This process alone runs on the database, and no session of an earlier one is left there. Only a caller that makes
   * sure of both may say so, as one does that has just got the database from `startDatabase` (src/self_hosted/database.ts:
   * one process per folder, and a Postgres of its own at each start). Nothing here checks it: were it wrong, two would run
   * the same jobs. So it is no setting a person can turn on. The stop then waits for no other instance (no `leave`, all
   * sockets closed at once), and the start takes every earlier instance's row and claimed jobs without waiting for either.
   */
  alone?: true;
  /** The lookup of the fleetd build this instance was made with (src/fleetd_build.ts), other in tests. */
  pinBuild?: PinBuild;
};

const complain = (what: string, error: unknown) => console.error(`${what}: ${error instanceof Error ? error.message : String(error)}`);
const text = (status: number, body: string, headers?: Record<string, string>) => new Response(body, { status, ...(headers ? { headers } : {}) });
/** fleetd's site, where the base domain itself and www go. */
export const SITE = "https://fleetd.sh";
/** What a page the person opened answers when the service failed under it: never a bare "try again". */
const snag = (config: Config) =>
  plainPage(500, "Something went wrong", "fleetd couldn't finish this just now. Try again in a minute.", ["Back to fleetd", webOrigin(config)]);

export async function start(config: Config, options: Options): Promise<Instance> {
  // The lines fleetd's code writes for a team served here (a refusal's fix, a lead's line) name its Settings' admin
  // group as the apps show it, Settings › Team, not the Settings › Hub of a hub that serves one alone.
  setSettingsFlavour("team");
  const clock = options.clock ?? systemClock;
  const db = connect(config.databaseUrl, { clock, max: config.poolMax, prepare: config.prepare, direct: config.directUrl });
  const id = randomUUID();
  const registry = registryOf(options.areas);
  const tls = identity(config.peerKey, undefined, options.peerSalt);
  const probeSockets = new Set<Probe>();
  const held = new Set<Held>();
  const waiting = new Waiting(options.waiting);
  let draining = false;
  let stopped: Promise<void> | undefined;
  let listener: Listener | undefined;
  let http: Server<ProbeData | HeldData> | undefined;
  let front: HttpFront | undefined;
  let peers: Server<undefined> | undefined;
  let peerAddress = "";
  const timers: Timer[] = [];

  // ── Teams and keys ───────────────────────────────────────────────────────────────────────────────────────────
  /** A name's team, for a minute: a deleted team's name can be taken again. */
  const teams = new Map<string, { id: string; at: number }>();
  async function teamOf(name: string): Promise<string | undefined> {
    const known = teams.get(name);
    if (known && clock.now() - known.at < TEAM_NAME_MS) return known.id;
    const [row] = await db.sql<{ team_id: string }[]>`select team_id from teams where name = ${name}`;
    if (row) teams.set(name, { id: row.team_id, at: clock.now() });
    else teams.delete(name);
    return row?.team_id;
  }
  /**
   * The team in the address, and whether the areas admit what it asks (`Area.admit`): every request on a team's host
   * comes through here, before its key is looked up. Undefined for a name that is no team's.
   */
  async function enter(name: string, path: string, socket: boolean): Promise<{ team: string } | { refused: Response } | undefined> {
    const team = await teamOf(name);
    if (team === undefined) return undefined;
    const refused = refusal(service, team, { kind: "request", path, socket, signed: false });
    return refused ? { refused: refusedResponse(refused) } : { team };
  }
  /** Once the request's key is accepted, the areas are asked again (`Ask.signed`): the refusal, if any. */
  function signedIn(team: string, path: string, socket: boolean): Response | undefined {
    const refused = refusal(service, team, { kind: "request", path, socket, signed: true });
    return refused && refusedResponse(refused);
  }
  /** A local build's web app answers at a loopback address of its own (WEB_APP_ORIGIN): its host is the web app's. */
  const webHost = config.webOrigin === undefined ? undefined : new URL(config.webOrigin).host;
  /** The name before the base domain in the request's host: a team's, `ops`, or `app` (the web app's). */
  function label(request: Request): string | undefined {
    const sent = (request.headers.get("host") ?? "").toLowerCase();
    if (webHost !== undefined && sent === webHost) return WEB_HOST;
    const host = sent.replace(/:\d+$/, "");
    const suffix = `.${config.baseDomain}`;
    const name = host.endsWith(suffix) ? host.slice(0, -suffix.length) : "";
    return name && !name.includes(".") ? name : undefined;
  }
  /** A 401's pointer to the team's protected-resource metadata, and whether the key sent was refused (RFC 6750 3). */
  const signInPointer = (name: string, request: Request) =>
    `Bearer resource_metadata="${teamOrigin(config, name)}/.well-known/oauth-protected-resource/mcp"${request.headers.has("authorization") ? ', error="invalid_token"' : ""}`;
  const bearer = (request: Request) => request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  /** The key that signs a tool call, which must be a key of the team in the address, with what it allows. */
  async function caller(request: Request, team: string): Promise<{ team: string; caller: Caller } | undefined> {
    const key = bearer(request);
    if (!key) return undefined;
    // Its last-used time moves in the same statement (src/keys).
    const found = await callerIn(db, team, key, clock.now());
    return found && { team, caller: found };
  }

  // ── What the areas are handed ────────────────────────────────────────────────────────────────────────────────
  // An unbuilt checkout (tests, a dev run) looks nothing up.
  const built = builtFrom();
  const pinned = options.pinBuild ?? pinBuild(built.version === "dev" ? "dev" : built.fleetd, () => clock.now());
  const names = new Map<string, string>();
  const service: Service = {
    timers: options.timers !== false,
    db,
    clock,
    config,
    instance: {
      id,
      name: config.name,
      get peerAddress() {
        return peerAddress;
      },
      get httpPort() {
        return front?.port ?? 0;
      },
    },
    registry,
    call: (team, who, tool, input, options) => callTool(service, team, who, tool, input, options),
    peer: (address, path, body, timeoutMs = PEER_TIMEOUT_MS) =>
      fetch(`https://${address}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...viewerHeader() },
        body: JSON.stringify(body),
        tls: { ...tls, serverName: PEER_NAME },
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => undefined),
    peerStream: (address, path, headers, body, signal) =>
      fetch(`https://${address}${path}`, {
        method: "POST",
        headers: { ...headers, ...viewerHeader() },
        body,
        duplex: "half",
        tls: { ...tls, serverName: PEER_NAME },
        timeout: false,
        ...(signal ? { signal } : {}),
      } as RequestInit),
    async hubUrl(team) {
      let name = names.get(team);
      if (!name) {
        const [row] = await db.sql<{ name: string }[]>`select name from teams where team_id = ${team}`;
        if (!row) throw new Error("no such team");
        names.set(team, (name = row.name));
      }
      return `https://${name}.${config.baseDomain}`;
    },
    hangUp: hangUpTeam,
    openSockets() {
      const counts = new Map<string, number>();
      const add = (team: string) => counts.set(team, (counts.get(team) ?? 0) + 1);
      for (const ws of held) if (ws.data.team && (ws.data.channel.counts?.(ws as AreaSocket) ?? true)) add(ws.data.team);
      return counts;
    },
    sockets: () => ({ team: held.size, probe: probeSockets.size }),
    fleetdBuild: () => pinned.get(),
  };
  for (const area of registry.areas) area.start?.(service);
  /** An area's hook must not take the instance down with it. */
  const hooks = (what: "drain") =>
    Promise.all(
      registry.areas.map(async (area) => {
        try {
          await area[what]?.(service);
          if (area.name === "hosted" || area.name === "tailnet") await db.live((sql) => sql`select pg_notify('fleetd_events', ${`released-${area.name}`})`);
        } catch (error) {
          complain(`${area.name} ${what}`, error);
        }
      }),
    );
  function eventsFor(team: string | undefined, types?: ReadonlySet<string>): void {
    // A team whose jobs wait (one being moved in, one held) runs nothing on its events either: its followers
    // pick up from their cursors at its next event once it runs again. Without this, an import's batches of events
    // would wake projectors on every instance, contending on the writer locks the next batch waits on.
    if (team !== undefined && refusal(service, team, { kind: "job" })) return;
    for (const area of registry.areas) {
      try {
        area.events?.(service, team, types);
      } catch (error) {
        complain(`${area.name} events`, error);
      }
    }
  }

  // ── Sockets ──────────────────────────────────────────────────────────────────────────────────────────────────
  /** Machines redial at once on 1012 (the link's `drainCode`); iOS's WebSocket refuses that code, so apps get 1001. */
  const hangUpCode = (ws: Probe | Held) => ("channel" in ws.data ? (ws.data.channel.drainCode ?? 1001) : 1001);
  const hangUp = (ws: Probe | Held, reason: string) => ws.close(hangUpCode(ws), reason);
  function hangUpTeam(team: string, refused: Refusal): number {
    for (const [name, known] of teams) if (known.id === team) teams.delete(name);
    names.delete(team);
    // A close reason is at most 123 bytes.
    let reason = refused.message;
    while (Buffer.byteLength(reason) > 123) reason = reason.slice(0, -1);
    const theirs = [...held].filter((ws) => ws.data.team === team);
    // 1008, not the hub's 4401: on 4401 an app and a machine stop for good, and a team held now is resumed later. A
    // deleted team's apps and machines stop for good (`Channel.goneCode`, `gone`).
    const code = (ws: Held) => (refused === GONE ? (ws.data.channel.goneCode ?? 1008) : 1008);
    theirs.forEach((ws, i) => void Bun.sleep(closeDelayMs(i, theirs.length)).then(() => ws.close(code(ws), reason)));
    return theirs.length;
  }
  /**
   * A socket to a deleted team's address (src/plugs/frame.ts `wasDeleted`): closed at once with why and `code`, the close its
   * client stops on for good, never a "not found" it redials forever.
   */
  const gone = (code: number): Channel => ({
    open: (ws) => ws.close(code, GONE.message),
    message: () => {},
    close: () => {},
  });
  /** An area's socket: its open, then its messages, one after another; its close at once. A failed open closes it. */
  function chain(ws: Held, step: () => void | Promise<void>, opening = false): void {
    ws.data.chain = ws.data.chain
      .then(() => viewing(ws.data.looks, step))
      .catch((error) => {
        complain("socket", error);
        if (opening) ws.close(1011, "try again");
      })
      .then(() => settle(ws));
  }
  /** Something came from the socket's other end: its channel is told, as whoever opened it. */
  const heardFrom = (ws: Held): void => viewing(ws.data.looks, () => ws.data.channel.heard?.(ws as AreaSocket, service));
  /** A signed-in socket that came in through the front is here: the front is told. */
  function arrived(ws: Held): void {
    if (ws.data.front && ws.data.team) options.front?.arrived?.(service, ws.data.team);
  }
  /** A waiting socket that has signed in since (its channel counts it now) gives its place back; once, as does its close. */
  function settle(ws: Held, closing = false): void {
    const place = ws.data.waiting;
    if (place === undefined || !(closing || ws.data.channel.counts?.(ws as AreaSocket))) return;
    ws.data.waiting = undefined;
    waiting.give(place);
    if (!closing) arrived(ws);
  }

  // What this instance runs, for anyone (GET /version on any host): its commit, the fleetd commit it was made
  // with and, once the background lookup found it, that commit's fleetd build number (fleetd_build.ts), and whether
  // every live instance runs its commit. Settled means a deploy is through, or was taken back. fleetd's staged rollout reads the
  // fleetd commit only then. While a green commit is held for a
  // while (src/plugs/frame.ts `deployHeld`), `held` names it and when it is deployed, so the old commit's settled reads as no
  // deploy of it; gone once it goes. Read from the database at most once per VERSION_KEPT_MS.
  let settled: { at: number; value: Promise<boolean>; held: Promise<{ sha: string; at: string } | undefined> } | undefined;
  async function version(): Promise<Response> {
    const now = clock.now();
    if (!settled || now - settled.at >= VERSION_KEPT_MS) {
      const value = db.sql<{ version: string }[]>`
        select distinct version from instances where seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`.then((rows) => rows.length === 1 && rows[0]?.version === built.version);
      // A held deploy that can't be read leaves /version as it was: only the instances' rows answer whether it settled.
      const held = deployHeld(service).catch(() => undefined);
      settled = { at: now, value, held };
      value.catch(() => settled?.value === value && (settled = undefined));
    }
    const all = await settled.value.catch(() => undefined);
    if (all === undefined) return text(503, "try again");
    const build = pinned.get();
    const held = await settled.held;
    return Response.json(
      { cloud: built.version, fleetd: built.fleetd, ...(build === undefined ? {} : { version: build }), settled: all, ...(held === undefined ? {} : { held }) },
      { headers: { "cache-control": "no-store" } },
    );
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────────────────────────────────────────
  const tools = mcp(service);
  /**
   * Who asks: the address the front names (`Front.caller`); with no front, and for what reaches this instance past
   * it, the address of the client's own socket, as the listener in front of Bun.serve passes it on (src/http_front.ts).
   */
  const remoteOf = (request: Request, server: Server<ProbeData | HeldData>) =>
    options.front?.caller(request) ?? request.headers.get(SOCKET_ADDRESS) ?? server.requestIP(request)?.address ?? "";
  /**
   * A `session` route's team and key, as the route reads them from the request: the session's row and the
   * key in the team's transaction are read together, one round trip; then the team's areas are asked as for any
   * request on its host.
   */
  async function session(route: Route, params: Record<string, string>, request: Request, url: URL, remote: string): Promise<{ team: string; caller: Caller; took: Took } | Response> {
    const at = performance.now();
    const found = (route.session as NonNullable<Route["session"]>)({ request, url, team: "", params, remote }, service);
    if (found instanceof Response) return found;
    const took: Took = { at, session: 0, key: 0 };
    const [held, who] = await Promise.all([
      found.holds.finally(() => (took.session = performance.now() - at)),
      callerIn(db, found.team, found.key, clock.now()).finally(() => (took.key = performance.now() - at)),
    ]);
    if (held) return held;
    const refused = refusal(service, found.team, { kind: "request", path: url.pathname, socket: "socket" in route, signed: false });
    if (refused) return refusedResponse(refused);
    if (!who) return Response.json({ code: "unauthorized", message: "This browser is signed out of that workspace.", fix: "Sign in again." }, { status: 401 });
    return { team: found.team, caller: who, took };
  }
  /** An area's route: the team in the address and the key as the route asks, then its handler or its socket. */
  async function answer(route: Route, params: Record<string, string>, name: string, request: Request, url: URL, server: Server<ProbeData | HeldData>): Promise<Response | undefined> {
    if (draining) return text(503, "stopping");
    const remote = remoteOf(request, server);
    const signed = route.auth === "session" ? await session(route, params, request, url, remote) : undefined;
    if (signed instanceof Response) return signed;
    const entered = signed ?? (route.auth === "none" ? { team: "" } : await enter(name, url.pathname, "socket" in route));
    if (entered === undefined) {
      const goneCode = "socket" in route ? route.socket.goneCode : undefined;
      if (goneCode !== undefined && (await wasDeleted(service, name))) {
        const data: HeldData = { url, team: "", remote, connection: randomUUID(), state: undefined, channel: gone(goneCode), looks: undefined, chain: Promise.resolve() };
        return server.upgrade(request, { data }) ? undefined : text(426, "upgrade to a WebSocket");
      }
      return route.auth === "key" ? text(401, "unauthorized") : text(404, "not found");
    }
    if ("refused" in entered) return entered.refused;
    const { team } = entered;
    const who = signed?.caller ?? (route.auth === "key" ? (await caller(request, team))?.caller : undefined);
    if (route.auth === "key" && !who) return text(401, "unauthorized");
    // A key of no grant reads nothing of the team: one of the plug `ownTools`, which reaches
    // its own tools on /mcp and no area's route, whichever forgets to ask who calls.
    if (route.auth === "key" && who?.grants.length === 0) return Response.json({ code: "forbidden", message: "This key doesn't reach this." }, { status: 403 });
    const counted = route.auth === "key" || signed ? signedIn(team, url.pathname, "socket" in route) : undefined;
    if (counted) return counted;
    const looks = routeViewer(route, who);
    const asked: Asked = { request, url, team, ...(who ? { caller: who } : {}), params, remote, ...(signed ? { took: signed.took } : {}) };
    if ("handle" in route) {
      const at = performance.now();
      const answered = await viewing(looks, () => route.handle(asked, service));
      const took = performance.now() - at;
      if (took > SLOW_REQUEST_MS) console.warn(`http: ${request.method} ${route.path} of team ${team} took ${(took / 1000).toFixed(1)} s, answered ${answered.status}`);
      return answered;
    }
    const state = await viewing(looks, () => route.socket.upgrade?.(asked, service));
    if (state instanceof Response) return state;
    // With no credential yet, a place among this instance's waiting sockets, taken before the upgrade.
    const place = route.socket.counts && !route.socket.signed?.(state) ? waiting.take(remote) : undefined;
    if (place && "refused" in place) {
      return Response.json({ code: "failed", message: place.refused, fix: "Send the key with the upgrade, or dial again in a few seconds." }, { status: 429, headers: { "retry-after": "10" } });
    }
    const data: HeldData = {
      url,
      team,
      ...(who ? { caller: who } : {}),
      remote,
      connection: randomUUID(),
      state,
      channel: route.socket,
      looks,
      chain: Promise.resolve(),
      ...(place ? { waiting: place.bucket } : {}),
      ...(options.front?.caller(request) !== undefined ? { front: true as const } : {}),
    };
    const headers = route.socket.headers?.(state);
    if (server.upgrade(request, { data, ...(headers ? { headers } : {}) })) return undefined;
    if (place) waiting.give(place.bucket);
    return text(426, "upgrade to a WebSocket");
  }
  async function serve(request: Request, server: Server<ProbeData | HeldData>): Promise<Response | undefined> {
    options.front?.asked?.(service, request);
    const url = new URL(request.url);
    const host = (request.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "");
    // On a share link's host every path is the shared app's, these too: an app's own /version is not fleetd's.
    const preview = previewName(config, host) !== undefined;
    if (!preview) {
      if (url.pathname === "/healthz") return draining ? text(503, "stopping") : text(200, "ok");
      if (url.pathname === "/version" && request.method === "GET") return await version();
      // The phone app's error reports counted by update across teams, for fleetd's rollout: counts only (src/app/errors.ts).
      if (url.pathname === "/phone-errors" && request.method === "GET") return Response.json(await updateTotals(db.sql, clock.now()), { headers: { "cache-control": "no-store" } });
      const same = everyHost(url.pathname);
      if (same) return same;
    }
    // The base domain itself and www are fleetd's site, fleetd.sh.
    if (host === config.baseDomain || host === `www.${config.baseDomain}`) {
      return new Response(null, { status: 301, headers: { location: `${SITE}${url.pathname}${url.search}` } });
    }
    // A share link's own host, under the preview domain (src/share_links/): its routes alone.
    const name = preview ? PREVIEW_HOST : label(request);
    if (name === PREVIEW_HOST) server.timeout(request, PREVIEW_WAIT_SECONDS);
    // The web app's host is a person's own: its requests take the connections kept for those (src/db.ts).
    const answered = await (name === WEB_HOST ? upFront(() => route(request, server, url, name)) : route(request, server, url, name));
    // Every answer keeps the browser on https (src/web/origin.ts).
    answered?.headers.set("strict-transport-security", HSTS);
    return answered;
  }
  /** The answer of the host named `name`: its areas' routes, or `/mcp` on a team's. */
  async function route(request: Request, server: Server<ProbeData | HeldData>, url: URL, name: string | undefined): Promise<Response | undefined> {
    if (name === "ops") {
      return await operatorHost(service, request, {
        remote: remoteOf(request, server),
        idle: (seconds) => server.timeout(request, seconds),
        probe() {
          if (draining) return text(503, "stopping");
          return server.upgrade(request, { data: { probe: true } }) ? undefined : text(426, "upgrade to a WebSocket");
        },
      });
    }
    const found = name === undefined ? undefined : routeFor(registry, name, request.method, url.pathname);
    if (found) return await answer(found.route, found.params, name as string, request, url, server);
    // A person who opens a team's address (Hubs & devices shows it) or accounts' in a browser: the web app, never a
    // bare "not found".
    if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD") && request.headers.get("sec-fetch-mode") === "navigate") {
      return new Response(null, { status: 302, headers: { location: `${webOrigin(config)}/`, "cache-control": "no-store" } });
    }
    // A host of no team answers its own routes and nothing else.
    if (name !== undefined && registry.hosts.has(name)) return text(404, "not found");
    if (url.pathname !== "/mcp") return text(404, "not found");
    if (draining) return text(503, "stopping");
    const entered = name === undefined ? undefined : await enter(name, url.pathname, false);
    if (entered === undefined) return text(401, "unauthorized");
    if ("refused" in entered) return entered.refused;
    const called = await caller(request, entered.team);
    // Where an app signs in to get a key (RFC 9728 5.1): the team's own OAuth server.
    if (!called) return text(401, "unauthorized", { "www-authenticate": signInPointer(name as string, request) });
    return signedIn(called.team, url.pathname, false) ?? (await viewing(byKey(called.caller), () => tools(called.team, called.caller, request)));
  }

  // ── The instance's own row ───────────────────────────────────────────────────────────────────────────────────
  const nameHeldMs = options.nameHeldMs ?? NAME_HELD_MS;
  const nameTaken = () => new Error(`another running instance is named ${config.name}: INSTANCE_NAME has to be each instance's own`);
  /**
   * Its row, in place of one an instance of the same name left without refreshing it (the one this host ran
   * before, killed). False while that row is still refreshed: two running instances under one name would each
   * delete the other's row, and its connections' rows with it, at every beat. A row at this one's own peer address
   * goes at once, however fresh: only one process at a time listens there, so the one that wrote it is gone. So does
   * every row for one that is alone.
   */
  const enlist = () =>
    db.live((sql) => sql.begin(async (tx) => {
      if (options.alone) await tx`delete from instances`;
      else await tx`delete from instances where name = ${config.name} and (address = ${peerAddress} or seen_at < now() - make_interval(secs => ${nameHeldMs / 1000}))`;
      const mine = await tx`insert into instances (instance_id, name, address, version, abilities)
        values (${id}, ${config.name}, ${peerAddress}, ${built.version}, ${tx.array([MANAGED_FAILURE, ...registry.areas.flatMap((area) => area.abilities ?? []), ...abilities()], "text")}::text[])
        on conflict (name) do nothing returning 1`;
      return mine.length === 1;
    }));
  async function refresh(): Promise<void> {
    const [mine] = await db.live((sql) => sql<{ away: number }[]>`
      with was as (select seen_at from instances where instance_id = ${id})
      update instances set seen_at = now(), sockets = ${held.size} where instance_id = ${id}
      returning extract(epoch from now() - (select seen_at from was))::float8 as away`);
    // A stopping instance only keeps its row fresh; it lists nothing anew, and the dead are the others' to sweep.
    if (draining) return;
    if (!mine) {
      // Away for longer than DEAD_SECONDS, the others took this instance for dead and its connections rows are gone:
      // its sockets can't be found any more, so they close and dial again.
      for (const ws of held) hangUp(ws, "reconnect");
      if (!(await enlist())) {
        // And its name went to an instance started meanwhile. That one's row stays; this one stops.
        complain("instances", nameTaken());
        void (stopped ??= stop()).then(() => options.lost?.());
        return;
      }
    }
    // Away itself (the database answered nobody for a while): the others'
    // rows are as late as its own was, and they are alive. Swept then, each would lose its sockets and its teams' sessions.
    // The dead are swept at its next beat, once the live refreshed.
    if (!mine || mine.away > AWAY_SECONDS) return;
    await db.live((sql) => sql`delete from instances where seen_at < now() - make_interval(secs => ${DEAD_SECONDS})`);
  }
  let refreshing: Promise<void> | undefined;
  let moving: Promise<void> | undefined;
  /**
   * The signed-in sockets that came in through the front. One still waiting for its credential isn't among them, nor
   * one of the service's own to this host, which would only redial here.
   */
  const frontSockets = (): FrontSocket[] =>
    [...held].flatMap((ws) =>
      ws.data.waiting !== undefined || !ws.data.front
        ? []
        : [{
            team: ws.data.team,
            // As at a drain: a machine's 1012, an app's 1001, and each dials again.
            redial(why: string) {
              if (draining || !held.has(ws)) return false;
              hangUp(ws, why);
              return true;
            },
          }],
    );
  /**
   * The teams this instance holds a live socket of: a person's or a machine's of the team's. The team's `hosted`
   * machine's link is its holder's own, open whatever runs on fleetd's computers: it isn't one.
   */
  function liveTeams(): Set<string> {
    const teams = new Set<string>();
    for (const ws of held) {
      const team = ws.data.team;
      if (!team || !(ws.data.channel.counts?.(ws as AreaSocket) ?? true)) continue;
      if ((ws.data.state as { machineId?: unknown } | null | undefined)?.machineId === RUNNER_ID) continue;
      teams.add(team);
    }
    return teams;
  }
  let awaking: Promise<void> | undefined;
  /** One lease and beat per area at a time, except hosted beats serialize per team. */
  const areaBeats = new Map<string | symbol, Promise<void>>();
  /**
   * One refresh at a time: a beat that comes during one waits for it. Then each area's `lease` and `beat`, except one
   * still under way from a beat before: an area that is slow (a team's box starting) never holds up the row's refresh,
   * a lease's renewal or another area's beat, so the others never take this instance for dead nor take its leases.
   */
  async function beat(): Promise<void> {
    await (refreshing ??= refresh().finally(() => {
      refreshing = undefined;
    }));
    if (draining) return;
    // Which teams are awake, for the areas' beats that skip the idle ones (src/awake.ts): beside the beat, never
    // holding a lease's renewal up while the pool doesn't answer. One look at a time; a failed one leaves the last.
    awaking ??= awakeBeat(service, liveTeams())
      .catch((error) => complain("awake", error))
      .finally(() => (awaking = undefined));
    // Beside the beat, never holding it up: one pass at a time.
    if (options.front?.beat && !moving) {
      moving = options.front
        .beat(service, frontSockets)
        .catch((error) => complain("front", error))
        .finally(() => (moving = undefined));
    }
    await areaBeat();
  }
  async function areaBeat(only?: string): Promise<void> {
    if (only) {
      await areaBeats.get(`${only} lease`);
      if (draining) return;
    }
    const started = registry.areas.filter((area) => !only || area.name === only).flatMap((area) =>
      (["lease", "beat"] as const).flatMap((what) => {
        const name = `${area.name} ${what}`;
        const key = area.name === "hosted" && what === "beat" ? Symbol(name) : name;
        if (!area[what] || areaBeats.has(key)) return [];
        const one = (async () => {
          try {
            await area[what]?.(service);
          } catch (error) {
            complain(name, error);
            noteError(service, error, { in: "beat", area: area.name });
          }
        })().finally(() => areaBeats.delete(key));
        areaBeats.set(key, one);
        return [one];
      }),
    );
    await Promise.all(started);
  }
  async function tick(): Promise<void> {
    if (draining) return;
    // A fresh LISTEN reads what was missed by itself (`listening` below).
    if (await listener?.renew()) return;
    eventsFor(undefined);
  }
  let jobsTimer: Timer | undefined;
  let jobsDelayMs = JOBS_MS;
  let jobsActive = false;
  const scheduleJobs = (delayMs: number) => {
    if (options.timers === false || draining) return;
    if (jobsTimer !== undefined) clearTimeout(jobsTimer);
    jobsTimer = setTimeout(() => {
      jobsTimer = undefined;
      if (draining) return;
      jobsActive = false;
      let scheduled = false;
      const reschedule = (active: boolean) => {
        if (scheduled) return;
        scheduled = true;
        jobsDelayMs = nextJobsDelayMs(jobsDelayMs, active || jobsActive);
        scheduleJobs(jobsDelayMs);
      };
      // Schedule the next poll as soon as the due-team look finishes so slow team or outside jobs never stall unrelated teams.
      void loop
        .run((hadDue) => reschedule(hadDue))
        .then((ran) => {
          if (ran > 0) wakeJobsLoop();
        })
        .catch((error) => {
          complain("jobs", error);
          scheduled = true;
          jobsDelayMs = JOBS_MS;
          scheduleJobs(JOBS_MS);
        })
        .finally(() => {
          if (!scheduled) reschedule(false);
        });
    }, delayMs);
  };
  const wakeJobsLoop = () => {
    jobsActive = true;
    const prev = jobsDelayMs;
    jobsDelayMs = JOBS_MS;
    if (jobsTimer !== undefined && prev > JOBS_MS) scheduleJobs(JOBS_MS);
  };
  const loop = jobsLoop(service, wakeJobsLoop);
  /** A round of the jobs loop: it starts the due teams that aren't running here (src/jobs.ts). A stopping instance takes none. */
  const jobs = () => (draining ? Promise.resolve(0) : loop.run());

  /** Closes them `closeDelayMs` apart, so those behind them reach the other instances at that pace; with no others, at once. */
  const hangUpAll = (sockets: (Probe | Held)[]) =>
    Promise.all(
      sockets.map(async (ws, i) => {
        if (!options.alone) await Bun.sleep(closeDelayMs(i, sockets.length));
        hangUp(ws, "restarting");
      }),
    );
  /**
   * Has people's apps dial again, once the router sends none here. The waits after it can take minutes, and a proxy that
   * closes meanwhile drops what is still open with no close frame.
   * One that didn't come through the router (`front`), such as a loopback check, would only dial this host again.
   */
  async function sendAppsOn(): Promise<void> {
    const apps = [...held].filter((ws) => ws.data.channel.person && ws.data.front);
    const at = performance.now();
    await hangUpAll(apps);
    console.log(`drain: ${apps.length} apps told to reconnect in ${Math.round(performance.now() - at)} ms`);
  }

  /** Which transactions still name no viewer (src/viewer.ts): once an hour and at the end, never a line for each. */
  const sayUnnamed = () => {
    const line = unnamedLine();
    if (line) console.info(line);
  };

  async function stop(): Promise<void> {
    if (http) {
      await Promise.all([
        loop.stop().then(() => answersDone(service)),
        Promise.all([
          // Its row says it is leaving from here on.
          db.live((sql) => sql`update instances set draining_teams = '{}' where instance_id = ${id}`).catch((error) => complain("drain", error)),
          options.alone ? undefined : front?.leave(options.leave?.()),
        ]).then(sendAppsOn),
      ]);
    } else await loop.stop();
    draining = true;
    // The jobs under way end first; then the areas say goodbye on their own sockets, and the rest is closed here.
    if (http) {
      await db.live((sql) => sql`update instances set draining_teams = array(${teamsHeld(sql, id)}) where instance_id = ${id}`).catch((error) => complain("drain", error));
      await hooks("drain");
    }
    const all = [...probeSockets, ...held].sort((a, b) => Number(hangUpCode(a) !== 1012) - Number(hangUpCode(b) !== 1012));
    const at = performance.now();
    await hangUpAll(all);
    // What a deploy's log tells of the drain.
    const probe = all.filter((ws) => "probe" in ws.data).length;
    const links = all.filter((ws) => hangUpCode(ws) === 1012).length;
    console.log(`drained ${all.length} sockets (${links} machine links, ${all.length - links - probe} app, ${probe} probe) in ${Math.round(performance.now() - at)} ms`);
    // The requests under way are answered first: cut, a press that ran would read as failed, and nothing could tell that
    // it ran, so nothing may send it again.
    await front?.stop(ANSWER_MS, options.alone ? FIRST_BODY_BYTE_MS : undefined);
    await http?.stop(true);
    await peers?.stop(true);
    await listener?.close().catch((error) => complain("listen", error));
    // The row was refreshed until here; the refresh under way ends before the row goes.
    if (jobsTimer !== undefined) {
      clearTimeout(jobsTimer);
      jobsTimer = undefined;
    }
    for (const timer of timers) clearInterval(timer);
    if (options.timers !== false) sayUnnamed();
    await refreshing?.catch(() => {});
    await Promise.all(areaBeats.values());
    await db.live((sql) => sql`delete from instances where instance_id = ${id}`).catch((error) => complain("instances", error));
    await db.close();
  }

  try {
    const missing = await pending(db.sql, options.migrations);
    if (missing.length > 0) throw new Error(`the database lacks ${missing.join(", ")}: run \`migrate\` first`);
    const [me] = await db.sql<{ role: string }[]>`select current_user as role`;
    const unsafe = await roleProblems(db.sql, me?.role ?? "");
    if (unsafe.length > 0) throw new Error(`refusing to serve teams as this role: ${unsafe.join("; ")}`);
    for (const area of registry.areas) await area.check?.(service);

    peers = Bun.serve({
      hostname: config.peer.hostname,
      port: config.peer.port,
      idleTimeout: IDLE_SECONDS,
      // Only who holds PEER_KEY has a certificate this accepts.
      tls: { ...tls, requestCert: true, rejectUnauthorized: true },
      async fetch(request, server) {
        const { pathname } = new URL(request.url);
        // `/measure` is `/ops/measure`, by the path without its area's name.
        const taken = request.method === "POST" ? registry.peer.get(pathname === "/measure" ? "/ops/measure" : pathname) : undefined;
        if (taken) {
          return await viewing(peerViewer(pathname, taken, request), () => taken(request, service, () => server.timeout(request, 0))).catch((error) => {
            complain(`peer ${pathname}`, error);
            noteError(service, error, { in: "peer" });
            return text(500, "try again");
          });
        }
        return text(404, "not found");
      },
    });
    peerAddress = `${config.peer.hostname}:${peers.port}`;
    if (!(await enlist())) {
      // A row left by the instance this host ran before isn't refreshed again; a running one's is, within a beat.
      await Bun.sleep(nameHeldMs);
      if (!(await enlist())) throw nameTaken();
    }
    // Before anything here can claim one: every claim there is an earlier instance's.
    if (options.alone) for (const { team } of await db.sql<{ team: string }[]>`select team_id as team from teams`) await db.transaction(team, freeClaims);
    listener = await listen(
      config.directUrl,
      clock,
      (team, _seq, types) => {
        wakeJobsLoop();
        eventsFor(team, types);
      },
      () => {
        wakeJobsLoop();
        eventsFor(undefined);
      },
      (area) => {
        if (service.timers && !draining) void areaBeat(area).catch((error) => complain("handoff", error));
      },
      (team, message) => {
        if (service.timers && !draining) loop.soon(team, message);
      },
    );
    // Last: /healthz answers once the row is written and peers can reach this instance. Bun.serve binds an internal
    // loopback port behind startHttpFront (src/http_front.ts), which strips Sec-WebSocket-Extensions from a client that
    // may not read Bun's compressed frames.
    http = Bun.serve<ProbeData | HeldData>({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: IDLE_SECONDS,
      fetch: (request, server) =>
        serve(request, server)
          .catch((error) => {
            // A team's row over one of its limits, written by any route: the one refusal.
            const limited = limitRefusal(error);
            if (limited) return refusedResponse(limited);
            complain("request", error);
            noteError(service, error, { in: "http" });
            // A page the person opened (a sign-in's or GitHub's way back) says it plainly, with a way on.
            if (request.headers.get("sec-fetch-mode") === "navigate") return snag(config);
            return text(500, "try again");
          })
          .then((answered) => {
            if (answered) options.front?.answered?.(service, answered);
            return answered;
          }),
      websocket: {
        maxPayloadLength: MAX_FRAME_BYTES,
        // Agreed to when a client offers it and is known to read it (readsDeflate in src/http_front.ts): the web app's
        // page gets its frames compressed this way (sendText in src/area.ts says which), and compressed frames from it
        // are read. One shared compressor, no window kept per socket, so an idle socket costs nothing more.
        perMessageDeflate: true,
        open(ws) {
          if (!("channel" in ws.data)) {
            probeSockets.add(ws as Probe);
            return void ws.send(JSON.stringify({ t: "ready", instance: config.name }));
          }
          const mine = ws as Held;
          held.add(mine);
          if (mine.data.waiting === undefined) arrived(mine);
          chain(mine, () => mine.data.channel.open(mine as AreaSocket, service), true);
        },
        message(ws, raw) {
          if ("channel" in ws.data) {
            const mine = ws as Held;
            // Before its credential a socket says only that: anything larger closes it unread.
            if (mine.data.waiting !== undefined && (typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength) > WAITING_FRAME_BYTES) {
              return void mine.close(CLOSE_TOO_BIG, "too big before the key");
            }
            heardFrom(mine);
            return chain(mine, () => mine.data.channel.message(mine as AreaSocket, raw, service));
          }
          // A probe socket's client keeps it alive through the edge proxy with a ping now and then.
          ws.send('{"t":"pong"}');
        },
        // A client's ping or its pong to ours: Bun answers a ping itself; the channel hears both (src/app/channel.ts
        // closes a socket nothing came from in a while).
        ping(ws) {
          if ("channel" in ws.data) heardFrom(ws as Held);
        },
        pong(ws) {
          if ("channel" in ws.data) heardFrom(ws as Held);
        },
        close(ws, code, reason) {
          if (!("channel" in ws.data)) return void probeSockets.delete(ws as Probe);
          held.delete(ws as Held);
          settle(ws as Held, true);
          try {
            const { channel, looks } = ws.data;
            viewing(looks, () => channel.close(ws as AreaSocket, code, reason, service));
          } catch (error) {
            complain("socket", error);
          }
        },
      },
    });
    front = await startHttpFront(config.http, http.port as number);
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
  if (options.timers !== false) {
    // At once, not a beat from now: the teams the killed process before this one served wait for it. Its own row is
    // fresh; the others' are looked at from its first beat on (`refresh`), so none is taken for dead right after the
    // database was away.
    void areaBeat();
    timers.push(setInterval(() => void beat().catch((error) => complain("instances", error)), BEAT_MS));
    timers.push(setInterval(() => void tick().catch((error) => complain("listen", error)), REREAD_MS));
    timers.push(setInterval(sayUnnamed, 60 * 60_000));
    scheduleJobs(JOBS_MS);
  }
  return { id, httpPort: front.port, peerAddress, service, beat, tick, jobs, stop: () => (stopped ??= stop()) };
}
