// A command the coding program gives, as one numbered operation between two ends:
//
//   keeper  our side. It holds the record, and saves there what it is about to ask before it asks.
//   place   where commands run: the agent's command box, or its computer. It keeps each operation and what came of
//           it on its disk until the keeper has saved that.
//
// One link per place, and the link says whose it is. How a link is let in is not here.
//
// Nothing is lost and nothing done twice, because:
//  - A link begins with `hello` and `ready`, and nothing else counts on it before. The place takes the newest hello
//    of the highest holder and refuses the others, so a server that was replaced can't ask for anything more.
//  - A place never forgets an operation's name while its disk lives. A `begin` it has seen joins what runs, or gives
//    the kept end again, so a keeper that isn't sure says it again, word for word.
//  - A `begin` names the one disk it is for, and every other refuses it. The keeper names a disk as it orders the
//    place, so a begin can be saved while the place still starts, and a disk that lost what it held isn't used again
//    under its name.
//  - `unknown` from that disk means it never began, so it may be begun there. When the disk itself is gone, the
//    keeper records "unknown, not run again" for every begin it had sent.
//  - Output, input and signals each carry their position: one already taken is ignored, one past a gap isn't taken.
import { folder, got, lot, path, piece, type Got, type Lot, type Piece } from "./files.ts";
import { BadMessage, id, LIMITS, list, maybe, noData, oneOf, protocol, record, string, unknownMessage, whole, yes } from "./wire.ts";

/** Bytes of standard output and of standard error. */
export type Two = [number, number];

// ---- Keeper to place

/** The first word on a link. */
export type Hello = {
  t: "hello";
  protocol: number;
  /** Which keeper this is: the number of its hold on the workspace, which only rises. */
  holder: number;
  /** The disk the keeper means, and of its lots: the newest of ours it said `got` to, the newest of its own that is
   * in the record. 0 for none. */
  disk: string;
  us: number;
  own: number;
  /** The folders whose changes it takes, besides the working folder. */
  also?: string[];
  /** A computer may leave large ignored tool folders for the keeper to request in small lots. */
  tools?: boolean;
  /** The keeper also warns about ignored folders while another command runs. */
  ignored?: boolean;
};

/** What a command is, whoever asks for it. */
export type Command = {
  op: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** Names of variables whose values the place gets another way: a value is never in a message or the record. */
  secrets: string[];
  tty?: { cols: number; rows: number };
  /** Standard error goes into standard output, in the order written. */
  merge: boolean;
  /** Input will come. Without it the command reads the end of its input at once. */
  input: boolean;
  timeoutMs?: number;
};

/** Run this once. Saved in the record before it is sent, and never changed after. */
export type Begin = Command & {
  t: "begin";
  disk: string;
  /** Our lots it needs: it runs only if the place holds them up to `to` and refused no path in those past `after`.
   * So a place keeps its refusals, those our side has heard of too: this may come again long after. */
  edits: { after: number; to: number };
};

/** What came of it since? Output goes on from these positions. Never starts anything. */
export type Follow = { t: "follow"; op: string; from: Two };
/** Bytes for its input, which come as the data; `last` closes it. */
export type Input = { t: "input"; op: string; at: number; last: boolean };
/** Signals and new sizes share one count, from 1, and each is taken only after the one before it. */
export type Signal = { t: "signal"; op: string; seq: number; name: string };
export type Resize = { t: "resize"; op: string; seq: number; cols: number; rows: number };
/** Its end and all output are in the record, so the place may let them go. The name stays. */
export type Saved = { t: "saved"; op: string };
/** Which changes are there now? Only the keeper preparing a computer for sleep may leave detached writers behind on disconnect.
 *  `check`: the keeper understands `Gated.incomplete` and keeps the disk when true; without it an incomplete scan closes the link. */
export type Gate = { t: "gate"; n: number; sleep?: boolean; check?: boolean; tools?: "later" | "next" };

export type Placeward = Hello | Begin | Follow | Input | Signal | Resize | Saved | Gate | Lot | Got;

// ---- Place to keeper

type ToolStatus = {
  /** Ignored tool folders await a request from the keeper, one gate at a time. */
  tools?: boolean;
  /** The tool work this message reports was only a comparison after rest or lost file notices, with no known tool change through send time. */
  comparing?: true;
};

/** The answer to `hello`: what this disk holds. After it come the answers (`got`) to our lots past hello's `us`. */
export type Ready = ToolStatus & {
  t: "ready";
  protocol: number;
  disk: string;
  /** Another one after each start: whatever ran before it doesn't any more. */
  boot: string;
  us: number;
  own: number;
  /** Operations it still holds the output or end of. One the record has ended is `saved` again. */
  open: string[];
  /** Ended ones that left something here. One missing from it that the record holds as left is home,
   * with every lot up to `own`. */
  left: string[];
  /** The folders whose changes it takes, besides the working folder. The same for as long as its disk lives. */
  also?: string[];
  /** It builds a lot that is `late` beside everything else. */
  late?: boolean;
};

/** Begun, with how much input it has, whether that was the last, and its newest signal: the answer to `begin`,
 * `follow`, `input`, `signal` and `resize`. A keeper that has more sends it from there. */
export type Taken = { t: "taken"; op: string; input: number; closed: boolean; seq: number };
/** Bytes it wrote, which come as the data; `at` counts per stream. */
export type Output = { t: "output"; op: string; fd: 1 | 2; at: number };

export type Result =
  | { how: "exit"; code: number }
  | { how: "signal"; signal: string }
  /** It never started, and won't. When paths of its edits had changed there, the answers (`got`) to those lots name them,
   * and the end is saved only after these. */
  | { how: "not run"; why: string }
  /** It had started when the place itself went down. */
  | { how: "unknown" };

/** What came of a command, whoever is told. */
export type Outcome = {
  op: string;
  result: Result;
  /** What stopped it, if a limit did. */
  limit?: (typeof LIMIT)[number];
  /** How much output was passed on. */
  output: Two;
  /** Each stream that wasn't passed on in whole, LIMITS.outputBytes being reached: the file there with all of it. */
  over?: { fd: 1 | 2; path: string; size: number }[];
  /** It left the files there: something it started still runs, or what it made is too large to bring back. */
  left?: "running" | "size";
};
const LIMIT = ["time", "memory", "output"] as const;

/** Sent once all its output and every lot up to `lot` were, which hold its changes except for what is left. Sent again on `begin` and
 * `follow` until `saved`. */
export type End = Outcome & ToolStatus & {
  t: "end";
  lot: number;
  /** What stays there of `also` and ignored working folders too large to pass on: LIMITS.names of them at most. */
  stays?: string[];
  /** Milliseconds from process exit to sending this end. Absent after a helper restart. Of `looking`: waiting for `git`,
   * checking every file (`source`) and searching package folders for checkouts. Older helpers don't say these. */
  timing?: { closing: number; waiting: number; looking: number; sending: number; git?: number; source?: number; search?: number };
};

/** This disk never heard of it. */
export type Unknown = { t: "unknown"; op: string };
/** Nothing that these left is there any more, and every change is in the lots up to `lot`.
 * With empty `ops` and `tools`, a background writer left tool files for the keeper to request before it is home. */
export type Home = ToolStatus & { t: "home"; ops: string[]; lot: number };
/** Every change made there before gate `n` came is in the lots up to `own`, unless the scan was incomplete for disk room.
 * A gate with tools=later saves everything else. tools=next asks for one lot of these files. Without either
 * it waits for everything as before. The answer says whether more are pending.
 * `stays`: as in `End`, which is older. Only the command box says it, and always when it looked at everything. */
export type Gated = ToolStatus & { t: "gated"; n: number; own: number; incomplete?: boolean; stays?: string[] };

/** Not done:
 *  - "holder": a newer keeper holds the workspace. This link is over.
 *  - "protocol": the other end speaks `protocol`. This link is over.
 *  - "disk": the begin is for another disk.
 *  - "other": this name is another command's.
 *  - "saved": it ended, and that was saved. It never runs again.
 *  - "files": a lot of ours it needs isn't there. Nothing was begun: send that, then the begin again.
 *    Without an op, the place could not apply the lot and closes the link. `detail` is a reason code, never a path.
 *  - "full": LIMITS.open are open. Nothing was begun: again once one is saved.
 *  - "room": the disk ran out of space while taking a lot, or is poisoned from a failed initial restore. */
export type Refused = { t: "refused"; why: (typeof WHY)[number]; op?: string; protocol?: number; detail?: string };
const WHY = ["holder", "protocol", "disk", "other", "saved", "files", "full", "room"] as const;

export type Keeperward = Ready | Taken | Output | End | Unknown | Home | Gated | Refused | Lot | Got | Piece;

/** What a reader at a position does with bytes from `at` on: those it hasn't yet, or null after a gap, when the ones
 * before must come again. */
export function fresh(at: number, data: Uint8Array, have: number): Uint8Array | null {
  return at > have ? null : data.subarray(Math.min(have - at, data.length));
}

// ---- The checks of what comes in

type In = Record<string, unknown>;
const SIGNAL = /^SIG[A-Z0-9]{1,12}$/;
const signalName = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !SIGNAL.test(v)) throw new BadMessage(`${what} isn't a signal`);
  return v;
};
const two = (v: unknown, what: string): Two => {
  const [a, b] = list(v, what, whole, 2);
  if (a === undefined || b === undefined) throw new BadMessage(`${what} isn't two numbers`);
  return [a, b];
};
const cells = (m: In): { cols: number; rows: number } => ({ cols: whole(m.cols, "cols", 1, 10_000), rows: whole(m.rows, "rows", 1, 10_000) });
const paths = (v: unknown, what: string): string[] => list(v, what, path);
const ids = (v: unknown, what: string): string[] => list(v, what, id);

export function command(m: In): Command {
  const argv = list(m.argv, "argv", string);
  if (!argv[0]) throw new BadMessage("a begin with no command");
  return {
    op: id(m.op, "op"),
    argv,
    cwd: folder(m.cwd, "cwd"),
    env: Object.fromEntries(Object.entries(record(m.env, "env")).map(([k, v]) => [variable(k, "env"), string(v, `env.${k}`)])),
    secrets: list(m.secrets, "secrets", variable),
    ...maybe(m, "tty", (v, what) => cells(record(v, what))),
    merge: yes(m.merge, "merge"),
    input: yes(m.input, "input"),
    ...maybe(m, "timeoutMs", (v, what) => whole(v, what, 1)),
  };
}
function begin(m: In): Begin {
  const edits = record(m.edits, "edits");
  const to = whole(edits.to, "edits.to");
  return { t: "begin", ...command(m), disk: id(m.disk, "disk"), edits: { after: whole(edits.after, "edits.after", 0, to), to } };
}
const variable = (v: unknown, what: string): string => {
  const name = string(v, what);
  if (!name || name.includes("=")) throw new BadMessage(`${what} holds a name that isn't a variable's`);
  return name;
};

/** Checks what a place gets. */
export function placeward(m: In, data: Uint8Array): Placeward {
  if (m.t !== "input" && m.t !== "lot") noData(String(m.t), data);
  switch (m.t as Placeward["t"]) {
    case "hello":
      return { t: "hello", protocol: protocol(m.protocol), holder: whole(m.holder, "holder", 1), disk: id(m.disk, "disk"), us: whole(m.us, "us"), own: whole(m.own, "own"), ...maybe(m, "also", paths), ...maybe(m, "tools", yes), ...maybe(m, "ignored", yes) };
    case "begin":
      return begin(m);
    case "follow":
      return { t: "follow", op: id(m.op, "op"), from: two(m.from, "from") };
    case "input":
      return { t: "input", op: id(m.op, "op"), at: whole(m.at, "at"), last: yes(m.last, "last") };
    case "signal":
      return { t: "signal", op: id(m.op, "op"), seq: whole(m.seq, "seq", 1), name: signalName(m.name, "name") };
    case "resize":
      return { t: "resize", op: id(m.op, "op"), seq: whole(m.seq, "seq", 1), ...cells(m) };
    case "saved":
      return { t: "saved", op: id(m.op, "op") };
    case "gate":
      return { t: "gate", n: whole(m.n, "n", 1), ...maybe(m, "sleep", yes), ...maybe(m, "check", yes), ...maybe(m, "tools", (v, what) => oneOf(v, ["later", "next"], what)) };
    case "lot":
      return lot(m, data);
    case "got":
      return got(m);
    default:
      return unknownMessage(m.t);
  }
}

function result(v: unknown): Result {
  const r = record(v, "result");
  const how = oneOf(r.how, ["exit", "signal", "not run", "unknown"], "result.how");
  if (how === "exit") return { how, code: whole(r.code, "result.code", 0, 255) };
  if (how === "signal") return { how, signal: signalName(r.signal, "result.signal") };
  if (how === "not run") return { how, why: string(r.why, "result.why") };
  return { how };
}

const stream = (v: unknown, what: string): 1 | 2 => whole(v, what, 1, 2) as 1 | 2;

export function outcome(m: In): Outcome {
  const output = two(m.output, "output");
  if (output[0] + output[1] > LIMITS.outputBytes) throw new BadMessage("more output than is passed on");
  return {
    op: id(m.op, "op"),
    result: result(m.result),
    ...maybe(m, "limit", (v, what) => oneOf(v, LIMIT, what)),
    output,
    ...maybe(m, "over", (v, what) =>
      list(
        v,
        what,
        (one, which) => {
          const over = record(one, which);
          return { fd: stream(over.fd, `${which}.fd`), path: path(over.path, `${which}.path`), size: whole(over.size, `${which}.size`) };
        },
        2,
      ),
    ),
    ...maybe(m, "left", (v, what) => oneOf(v, ["running", "size"], what)),
  };
}

function toolStatus(m: In): ToolStatus {
  const status: ToolStatus = maybe(m, "tools", yes);
  if (m.comparing !== undefined) {
    if (!status.tools || m.comparing !== true) throw new BadMessage("comparing requires tools and must be true");
    status.comparing = true;
  }
  return status;
}

/** Checks what the keeper gets. */
export function keeperward(m: In, data: Uint8Array): Keeperward {
  if (m.t !== "output" && m.t !== "lot") noData(String(m.t), data);
  switch (m.t as Keeperward["t"]) {
    case "ready":
      return {
        t: "ready",
        protocol: protocol(m.protocol),
        disk: id(m.disk, "disk"),
        boot: id(m.boot, "boot"),
        us: whole(m.us, "us"),
        own: whole(m.own, "own"),
        open: ids(m.open, "open"),
        left: ids(m.left, "left"),
        ...toolStatus(m),
        ...maybe(m, "also", paths),
        ...maybe(m, "late", yes),
      };
    case "taken":
      return { t: "taken", op: id(m.op, "op"), input: whole(m.input, "input"), closed: yes(m.closed, "closed"), seq: whole(m.seq, "seq") };
    case "output":
      return { t: "output", op: id(m.op, "op"), fd: stream(m.fd, "fd"), at: whole(m.at, "at", 0, LIMITS.outputBytes - data.length) };
    case "end":
      return {
        t: "end", ...outcome(m), lot: whole(m.lot, "lot"), ...maybe(m, "stays", paths), ...toolStatus(m),
        ...maybe(m, "timing", (v, what) => {
          const t = record(v, what);
          return { closing: whole(t.closing, "closing"), waiting: whole(t.waiting, "waiting"), looking: whole(t.looking, "looking"), sending: whole(t.sending, "sending"), ...maybe(t, "git", whole), ...maybe(t, "source", whole), ...maybe(t, "search", whole) };
        }),
      };
    case "unknown":
      return { t: "unknown", op: id(m.op, "op") };
    case "home":
      return { t: "home", ops: ids(m.ops, "ops"), lot: whole(m.lot, "lot"), ...toolStatus(m) };
    case "gated":
      return { t: "gated", n: whole(m.n, "n", 1), own: whole(m.own, "own"), ...maybe(m, "incomplete", yes), ...maybe(m, "stays", paths), ...toolStatus(m) };
    case "refused":
      return { t: "refused", why: oneOf(m.why, WHY, "why"), ...maybe(m, "op", id), ...maybe(m, "detail", id), ...maybe(m, "protocol", (v, what) => whole(v, what, 1)) };
    case "lot":
      return lot(m, data);
    case "got":
      return got(m);
    case "piece":
      return piece(m);
    default:
      return unknownMessage(m.t);
  }
}
