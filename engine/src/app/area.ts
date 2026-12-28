// The apps' live channel, /app (the hub's hub/app_ws), the event tools (hub/api's events_wait, events_list), and the
// phone app's error reports (hub/app_errors) and the build each device runs (hub/app_builds), with when each build
// first and last came (app_build_seen).
import type { ProjectRef } from "fleetd/contracts";
import type { Area, Channel, Service } from "../area.ts";
import { outside, perInstance, refusal, upFront } from "../area.ts";
import { appBuildReport } from "./builds.ts";
import { AppChannel, CLOSE_UNAUTHORIZED, type Conn, type Early } from "./channel.ts";
import { appErrorReport } from "./errors.ts";
import { eventsList, eventsWait, Waits } from "./events_tools.ts";
import { readOpened } from "./opened.ts";
import type { From } from "./sees.ts";
import { recheckSlots, SLOTS_PATH, slotsHere, stopMoves, watchMoves } from "./slots.ts";
import { readsAgain } from "../call.ts";
import { noteTraffic } from "../plugs.ts";
import { appCounts } from "../plugs/frame.ts";
import { timedCall } from "../status/timings.ts";
import { each, ITS_ASKER } from "../seeing.ts";

/** The app channel, which also says when one of its sockets is ready for what an area sends it later (./sees.ts `listed`). */
class Sockets extends AppChannel {
  private readonly conns = new Map<string, Conn>();

  override open(...args: Parameters<AppChannel["open"]>): Conn {
    const conn = super.open(...args);
    if (conn.closed) return conn;
    this.conns.set(conn.connection, conn);
    conn.closers.add(() => this.conns.delete(conn.connection));
    return conn;
  }

  /** Resolves once the socket's `connections` row is written and what its person sees is read, or it closed. */
  async listed(connection: string): Promise<void> {
    const conn = this.conns.get(connection);
    await conn?.listing;
    // Signed in again as someone else since: nothing was read for them yet.
    if (conn && !conn.closed && conn.hidden === undefined) await this.recheck(conn.team);
  }
}

/** This instance's app channel: its sockets, and what sends to them. Another area sends through it. */
export const appChannel = perInstance(
  (service: Service): Sockets =>
    new Sockets({
      db: service.db,
      clock: service.clock,
      instanceId: service.instance.id,
      call: async (team, caller, tool, input, options) => {
        // An app's call is timed under its request id, its steps with it (src/status/timings.ts).
        const rid = options?.rid;
        const answer = rid === undefined ? await service.call(team, caller, tool, input, options) : await timedCall(service, team, rid, tool, () => service.call(team, caller, tool, input, options), options?.queuedMs);
        if (answer === undefined) return undefined;
        if (!answer.isError && readsAgain(tool)) service.db.warm(tool, () => service.call(team, caller, tool, input, options?.verify && { verify: options.verify }));
        return answer.isError
          ? { error: answer.value as { code: string; message: string }, ...(answer.unauthorized ? { unauthorized: true as const } : {}) }
          : { output: answer.value };
      },
      serves: (tool) => service.registry.tools.has(tool),
      handler: (t) => {
        const handle = service.registry.app.get(t);
        return handle && ((from, frame) => handle({ ...from, listed: () => appChannel(service).listed(from.connection) } as From, frame as never, service));
      },
      peer: async (address, path, body) => (await service.peer(address, path, body))?.json(),
      admit: (team, socket, said) => refusal(service, team, { kind: "request", path: "/app", socket, signed: true, ...(said ? { said } : {}) }),
      version: () => service.fleetdBuild?.(),
      onBytes: (kind, bytes) => noteTraffic(service, kind, bytes),
      analytics: (team, caller) => appCounts(service, team, caller),
    }),
);
const waits = perInstance(() => new Waits());

/**
 * The `/app` socket on a team's host; a web app's is this one with its key from the browser's session. A person's
 * own: what it reads takes the connections kept for that first (src/db.ts `upFront`).
 */
export const appSocket: Channel = {
  person: true,
  // A deleted team's apps stop dialing it, as at a refused key: "This workspace was deleted." is the close's reason.
  goneCode: CLOSE_UNAUTHORIZED,
  // A socket with no key yet waits under the instance's caps per address (src/waiting.ts), not the team's.
  upgrade: (asked, service) => upFront(async () => ({ early: await appChannel(service).upgrade(asked.team, asked.request) })),
  signed: (state) => (state as { early: Early }).early !== undefined,
  open(ws, service) {
    const early = (ws.data.state as { early: Early }).early;
    ws.data.state = upFront(() => appChannel(service).open(ws as never, ws.data.team, early));
  },
  message: (ws, raw, service) => upFront(() => appChannel(service).message(ws.data.state as Conn, raw)),
  heard: (ws, service) => {
    const conn = ws.data.state as Conn | null;
    if (conn !== null && typeof conn === "object" && "heardAt" in conn) appChannel(service).heard(conn);
  },
  close: (ws, code, _reason, service) => appChannel(service).gone(ws.data.state as Conn, code),
  // Its state is the upgrade's until it opens: not a connection yet, so not counted.
  counts: (ws) => ws.data.state !== null && typeof ws.data.state === "object" && "keyHash" in ws.data.state && (ws.data.state as Conn).keyHash !== undefined,
};

export const area: Area = {
  name: "app",
  tools: {
    events_wait: outside((c, input) => eventsWait(c.service.db, waits(c.service), c.team, c.caller, input, c.clock)),
    events_list: (c, input) => eventsList(c.tx, c.caller, input),
    app_error_report: appErrorReport,
    app_build_report: appBuildReport,
  },
  routes: [
    {
      method: "GET",
      path: "/app",
      // The key comes in the upgrade or in an `auth` frame after it.
      auth: "team",
      socket: appSocket,
    },
  ],
  peer: each(ITS_ASKER, {
    // A frame for this instance's app sockets of a team, from another instance: it checks the team itself.
    "/app/send": async (request, service) => {
      const { team, frame, connections, bot } = (await request.json()) as { team: string; frame: unknown; connections?: string[]; bot?: ProjectRef };
      return Response.json({ sent: appChannel(service).deliver(team, frame, connections, bot) });
    },
    // The team's slot board changed: this instance reads it for its own sockets of the team (./slots.ts).
    [SLOTS_PATH]: async (request, service) => {
      const { team } = (await request.json()) as { team: string };
      return Response.json({ sent: await slotsHere(service, team) });
    },
  }),
  beat: (service) => {
    // A slot board send that was lost is put right here, every RECHECK_MS, beside the beat rather than in its way.
    void recheckSlots(service);
    void readOpened(service);
    return appChannel(service).beat();
  },
  // The slot board as it moves, to the team's open apps (./slots.ts).
  start: (service) => watchMoves(service),
  drain(service) {
    stopMoves(service);
    // A long poll returns what it has now, as the hub's do on shutdown; the sockets are the frame's to close (1001).
    waits(service).stop();
    return appChannel(service).drain();
  },
  events(service, team, types) {
    waits(service).ring(team);
    void appChannel(service).events(team, types);
  },
};
