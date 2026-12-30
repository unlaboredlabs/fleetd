// What the service asks of a server, and hears back. A server is only capacity: it runs a workspace's virtual
// machines, each a part of that workspace, and nothing here says who rents it out or how large it is.
//
// The server opens the link and says `report` on it at once, every REPORT_EVERY_MS, and whenever a machine of it
// changes. The service answers each report with the orders it has, among them a `run` for every machine that is to
// go on.
//
// Two things keep a machine from running twice:
//  - Its permit. A machine runs until PERMIT_MS after its server SENT the report that the last `run` names, and is
//    then frozen, on its own, whatever else goes on there. The service starts another only REPLACE_AFTER_MS after it
//    last SENT a run for it. Both count on their own clock and from the earlier moment, so a slow message shortens a
//    permit and never lengthens one.
//  - Its number, which rises each time the service places that part. A server never runs one older than the newest
//    it was told of, nor one that was ended.
//
// A server that costs money by the hour also has a time to `stay`, so that one nobody reaches any more ends by itself.
import { BadMessage, id, list, maybe, noData, oneOf, protocol, record, string, unknownMessage, whole } from "./wire.ts";

export const PERMIT_MS = 30_000;
export const REPLACE_AFTER_MS = 45_000;
export const REPORT_EVERY_MS = 10_000;
/** The most a server says of one machine in a report (`Report.said`), and for how long after it happened. */
export const SAID_CHARS = 500;
export const SAID_MS = 60_000;
/** The stop time every server begins with, from its boot. */
export const FIRST_STAY_MS = 600_000;

/** One machine: a workspace's first, second … and which placing of it this is. All from 1. */
export type Vm = { workspace: string; part: number; number: number };

/** Orders to one server carry one rising count, so a report can say which it takes in. One that isn't newer than the
 * last is a late or repeated one, and is left out. */
type Order = { order: number };

/** This machine runs, with this memory, until the permit's end. One that runs goes on; other memory resizes it. A
 * machine's memory is all it takes on the server, what runs it there included. */
export type Run = { t: "run"; memoryMb: number; report: number } & Vm & Order;
/** This machine and any older of its part stop. */
export type EndVm = { t: "end" } & Vm & Order;
/** The server is paid for until `forMs` after it SENT the report named, and then switches itself off, whatever runs on it
 * and whether the link is open or not. The newest counts, shorter or longer; one naming a report that isn't its own, or
 * that it no longer knows, gives nothing. A server begins with FIRST_STAY_MS, and joining gives it another time or, to
 * one of our own, none. */
export type Stay = { t: "stay"; forMs: number; report: number } & Order;
export type Serverward = Run | EndVm | Stay;

/** All a server has, each time in whole. It speaks of a machine only as far as `order`: one ordered since may be
 * missing or show its old memory. */
export type Report = {
  t: "report";
  protocol: number;
  server: string;
  /** Counts up, never the same twice on one server. */
  n: number;
  /** The newest order it had carried out or begun to. 0 after it started: it has none. */
  order: number;
  /** diskGb: uncommitted GiB counting idle caches, zero when another whole machine's disk won't fit. */
  free: { memoryMb: number; cpus: number; diskGb: number };
  vms: (Vm & {
    /** What it has now, so a smaller number is a shrink that is done and its memory free. */
    memoryMb: number;
    /** Listed until it is really gone; what isn't listed isn't there. "frozen": its permit ran out, a new `run` for
     * the same number lets it go on. */
    state: "starting" | "ready" | "frozen" | "ending";
  })[];
  /** What the server has to say of a machine it was asked for, for whoever reads the service's log: why its start
   * waits or failed (the step and the reason: which file, what its address answered, how often it was tried), or that
   * it ended by itself. Nothing acts on it. The server's own words only, never a line of the machine's, a whole
   * address or a key. One per machine, the newest, for SAID_MS; longer than SAID_CHARS it is cut, not refused. Left
   * out when there is nothing to say, and a service that doesn't know it takes the report without it. */
  said?: (Vm & { why: string })[];
};

/** A run that wasn't done: "number", an older number than it knows or one that was ended; "permit", the report it names is
 * past PERMIT_MS or not its own; "room", there isn't the memory or disk. */
export type RefusedRun = { t: "refused"; why: (typeof WHY)[number] } & Vm & Order;
const WHY = ["number", "permit", "room"] as const;

export type Poolward = Report | RefusedRun;

// ---- The checks of what comes in

type In = Record<string, unknown>;
const vm = (m: In): Vm => ({ workspace: id(m.workspace, "workspace"), part: whole(m.part, "part", 1), number: whole(m.number, "number", 1) });
const order = (m: In): Order => ({ order: whole(m.order, "order", 1) });

/** Checks what a server gets. */
export function serverward(m: In, data: Uint8Array): Serverward {
  noData(String(m.t), data);
  switch (m.t as Serverward["t"]) {
    case "run":
      return { t: "run", ...vm(m), ...order(m), memoryMb: whole(m.memoryMb, "memoryMb", 1), report: whole(m.report, "report", 1) };
    case "end":
      return { t: "end", ...vm(m), ...order(m) };
    case "stay":
      return { t: "stay", ...order(m), forMs: whole(m.forMs, "forMs", 1), report: whole(m.report, "report", 1) };
    default:
      return unknownMessage(m.t);
  }
}

/** Checks what the service gets from a server. */
export function poolward(m: In, data: Uint8Array): Poolward {
  noData(String(m.t), data);
  switch (m.t as Poolward["t"]) {
    case "report": {
      const free = record(m.free, "free");
      return {
        t: "report",
        protocol: protocol(m.protocol),
        server: id(m.server, "server"),
        n: whole(m.n, "n", 1),
        order: whole(m.order, "order"),
        free: { memoryMb: whole(free.memoryMb, "free.memoryMb"), cpus: cpus(free.cpus), diskGb: whole(free.diskGb, "free.diskGb") },
        vms: list(m.vms, "vms", (v, what) => {
          const one = record(v, what);
          return { ...vm(one), memoryMb: whole(one.memoryMb, `${what}.memoryMb`), state: oneOf(one.state, ["starting", "ready", "frozen", "ending"], `${what}.state`) };
        }),
        ...maybe(m, "said", (said, what) =>
          list(said, what, (v, at) => {
            const one = record(v, at);
            return { ...vm(one), why: string(one.why, `${at}.why`).slice(0, SAID_CHARS) };
          }),
        ),
      };
    }
    case "refused":
      return { t: "refused", why: oneOf(m.why, WHY, "why"), ...vm(m), ...order(m) };
    default:
      return unknownMessage(m.t);
  }
}
/** Processors free, a part of one included. */
function cpus(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new BadMessage("free.cpus isn't a number from 0");
  return v;
}
