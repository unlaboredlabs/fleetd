// What the driver of a coding program says to our service, and hears: the operations of ./operation.ts, as if the
// service were one place. Where a command runs, its disk and the files it needs are the service's to settle, so
// they aren't in these.
//
// The driver names an operation, once for its agent, and says `begin` or `follow` again on a new link for each it has
// open. It keeps input and signals until `taken` covers them. An `end` comes only once the record has it, with every
// change the command made. The driver says `gate` before a model call leaves and before a turn ends, and goes on
// only at `gated`; before a command it needs none.
import { path } from "./files.ts";
import { type Command, command, type Follow, type Gate, type Input, keeperward, type Outcome, outcome, type Output, placeward, type Refused, type Resize, type Saved, type Signal, type Taken, type Unknown } from "./operation.ts";
import { list, maybe, noData, oneOf, protocol, string, unknownMessage, whole } from "./wire.ts";

/** The first word on the link. One of another protocol is `refused`. */
export type DriverHello = { t: "hello"; protocol: number };

/** Run this once, where it belongs. */
export type Asked = Command & {
  t: "begin";
  /** The command as the model gave it, when `argv` is what the program wrapped around it. Only for choosing the place. */
  command?: string;
  /** The git commands ("commit", "push") that run a hook in its repository. Not there when that isn't known. */
  hooked?: string[];
  /** "program": the program's own call, its git or its search, which always runs in the command box. */
  by?: "program";
};

export type Serviceward = DriverHello | Asked | Follow | Input | Signal | Resize | Saved | Gate;

/** Saved in the record, with its changes. */
export type Ended = Outcome & { t: "end" };
/** Every edit made before gate `n` is saved, and on the computer if that owns the files. `refused` are those that
 * weren't taken since a process there changed the same file, and that no command's result has told of: the agent is
 * told, and its turn goes on. */
export type Through = { t: "gated"; n: number; refused: string[] };

export type Driverward = Taken | Output | Ended | Unknown | Through | Refused;

// ---- The checks of what comes in

/** Checks what the service gets from a driver. */
export function serviceward(m: Record<string, unknown>, data: Uint8Array): Serviceward {
  switch (m.t as Serviceward["t"]) {
    case "hello":
      noData("hello", data);
      return { t: "hello", protocol: protocol(m.protocol) };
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
    case "input":
    case "signal":
    case "resize":
    case "saved":
    case "gate":
      return placeward(m, data) as Exclude<Serviceward, DriverHello | Asked>;
    default:
      return unknownMessage(m.t);
  }
}

/** Checks what a driver gets. */
export function driverward(m: Record<string, unknown>, data: Uint8Array): Driverward {
  switch (m.t as Driverward["t"]) {
    case "end":
      noData("end", data);
      return { t: "end", ...outcome(m) };
    case "gated":
      noData("gated", data);
      return { t: "gated", n: whole(m.n, "n", 1), refused: list(m.refused, "refused", path) };
    case "taken":
    case "output":
    case "unknown":
    case "refused":
      return keeperward(m, data) as Exclude<Driverward, Ended | Through>;
    default:
      return unknownMessage(m.t);
  }
}
