// What the driver of a coding program says to our service, and hears: the program's conversation, and the operations
// of ./operation.ts, as if the service were one place. Where a command runs, its disk and the files it needs are the service's to settle, so
// they aren't in these.
//
// The driver names an operation, once for its agent, and says `begin` or `follow` again on a new link for each it has
// open. It keeps input and signals until `taken` covers them. An `end` comes only once the record has it, with every
// change the command made. The driver says `gate` as a model call leaves and before a turn ends. The model's
// answer and the turn's end wait for `gated`; before a command it needs none.
//
// The conversation is the program's own file of it, as bytes. The service takes a gate and a talk in the order they
// come, so a driver may send both at once and go on when both are answered.
import { folder } from "./files.ts";
import { type Command, command, type Follow, type Gate, type Input, keeperward, type Outcome, outcome, type Output, placeward, type Refused, type Resize, type Saved, type Signal, type Taken, type Unknown } from "./operation.ts";
import { LIMITS, list, maybe, noData, oneOf, protocol, string, unknownMessage, whole, yes } from "./wire.ts";

/** The first word on the link, and nothing else counts before its `ready`. One of another protocol is `refused`. */
export type DriverHello = {
  t: "hello";
  protocol: number;
  /** How much of the conversation this driver holds, on a new link: up to before a `talk` whose answer it lacks. Not
   * there for a new driver, which needs all of it and the notice. */
  have?: number;
};

/** The conversation from `at` on is these bytes, which come as the data. A long one goes in pieces, each beginning
 * where the one before ended: they are saved together with the `last`, or not at all, and an `at` that doesn't
 * follow begins another. `at` before the saved end replaces what was there. Said again it changes nothing. */
export type Talk = {
  t: "talk";
  at: number;
  last: boolean;
  /** The turn is over with it. */
  turnEnded?: true;
};

/** Run this once, where it belongs. */
export type Asked = Command & {
  t: "begin";
  /** The command as the model gave it, when `argv` is what the program wrapped around it. Only for choosing the place. */
  command?: string;
  /** What of it answers differently in the command box: git's actions that run a hook in its repository ("commit",
   * "push"), "git" for all of them, or "links" when one on a path it names leads elsewhere. Not there when the
   * hooks aren't known. */
  hooked?: string[];
  /** "program": the program's own call, its git or its search, which always runs in the command box. */
  by?: "program";
};

/** Stop and Send now can finish once the command and its edits are saved. The copy to the box
 * may still be running. Only the interrupted turn's gates may pass it. Repeat the flag on reconnect. */
export type Serviceward = DriverHello | Talk | Asked | Input | Resize | Saved | ((Follow | Signal | Gate) & { interrupted?: true });

/** Some of the saved conversation, which comes as the data: pieces in order from hello's `have`, or 0, before `ready`. */
export type Told = { t: "talk"; at: number };
/** The driver has the whole conversation, of this length, and may begin. */
export type DriverReady = {
  t: "ready";
  /** Which taking over of the workspace this service is, as in a place's hello. The driver keeps the highest it was told
   * and closes a link that says a lower one: that service has been replaced. */
  holder: number;
  length: number;
  /** For a new driver: what happened after the conversation's end, to give the program first. */
  notice?: string;
};
/** A talk is saved, and the conversation this long. */
export type Talked = { t: "talked"; length: number };

/** Saved in the record, with its changes. */
export type Ended = Outcome & {
  t: "end";
  /** Of one not run: its edits that had changed there, as `named` in ./files.ts gives them. */
  refused?: string[];
};
/** Every edit made before gate `n` is saved, and on the computer if that owns the files. The agent is told of these two,
 * unless a command's result did, and its turn goes on. They are said again until a `talk` sent after them is saved.
 * Both are as `named` in ./files.ts gives them. */
export type Through = {
  t: "gated";
  n: number;
  /** Its edits that don't stand, since a process on the computer changed the same: it has to read them again. */
  refused: string[];
  /** Its edits that stand, though a command changed the same: that version was dropped. */
  kept: string[];
};

export type Driverward = Told | DriverReady | Talked | Taken | Output | Ended | Unknown | Through | Refused;

// ---- The checks of what comes in

const names = (v: unknown, what: string): string[] => list(v, what, folder, LIMITS.names);

/** Checks what the service gets from a driver. */
export function serviceward(m: Record<string, unknown>, data: Uint8Array): Serviceward {
  switch (m.t as Serviceward["t"]) {
    case "hello":
      noData("hello", data);
      return { t: "hello", protocol: protocol(m.protocol), ...maybe(m, "have", whole) };
    case "talk":
      return { t: "talk", at: whole(m.at, "at"), last: yes(m.last, "last"), ...(m.turnEnded === true ? { turnEnded: true } : {}) };
    case "begin":
      noData("begin", data);
      return {
        t: "begin",
        ...command(m),
        ...maybe(m, "command", string),
        ...maybe(m, "hooked", (v, what) => list(v, what, string)),
        ...maybe(m, "by", (v, what) => oneOf(v, ["program"], what)),
      };
    case "follow":
    case "signal":
    case "gate": {
      const message = placeward(m, data) as Follow | Signal | Gate;
      return m.interrupted === true ? { ...message, interrupted: true } : message;
    }
    case "input":
    case "resize":
    case "saved":
      return placeward(m, data) as Input | Resize | Saved;
    default:
      return unknownMessage(m.t);
  }
}

/** Checks what a driver gets. */
export function driverward(m: Record<string, unknown>, data: Uint8Array): Driverward {
  switch (m.t as Driverward["t"]) {
    case "talk":
      return { t: "talk", at: whole(m.at, "at") };
    case "ready":
      noData("ready", data);
      return { t: "ready", holder: whole(m.holder, "holder", 1), length: whole(m.length, "length"), ...maybe(m, "notice", string) };
    case "talked":
      noData("talked", data);
      return { t: "talked", length: whole(m.length, "length") };
    case "end":
      noData("end", data);
      return { t: "end", ...outcome(m), ...maybe(m, "refused", names) };
    case "gated":
      noData("gated", data);
      return { t: "gated", n: whole(m.n, "n", 1), refused: names(m.refused, "refused"), kept: names(m.kept, "kept") };
    case "taken":
    case "output":
    case "unknown":
    case "refused":
      return keeperward(m, data) as Exclude<Driverward, Told | DriverReady | Talked | Ended | Through>;
    default:
      return unknownMessage(m.t);
  }
}
