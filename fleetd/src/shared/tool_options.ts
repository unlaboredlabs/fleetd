// The flags and variables an owner or admin gives a coding tool: the rules every part of fleetd reads them by, and the
// calls that bring them to a machine. A value travels sealed to the machine it is for; nothing else here holds one.
import type { CodingToolId, ToolFlag } from "../../../app/desktop/src/shared/toolOptions.ts";
import type { BoxPublicKey, SealedSecret, SecretFingerprint, Timestamp } from "./contracts.ts";

export * from "../../../app/desktop/src/shared/toolOptions.ts";

/** A tool's flags and the names of its variables, as an admin saved them. */
export type ToolOptions = { tool: CodingToolId; flags: ToolFlag[]; variables: string[] };

/** What one start of a tool left out of its options, by name; both empty when it took them all. `missing`: variables
 * whose value this machine doesn't hold. */
export type ToolOptionsStart = { tool: CodingToolId; dropped: string[]; missing: string[]; at: Timestamp };

/** What one program took of one set of options when it was last asked: the places of the flags and the names of the
 * variables it refused. `key` is that program and that set. */
export type ToolProof = { key: string; at: number; dropped: { flags: number[]; variables: string[] } };

/** What `fleetd tool-options <file>` reads on one of fleetd cloud's computers, which keeps nothing itself: the proofs the
 * cloud has, or `trial` for options an admin is about to save. The file holds the values; it is removed once read. */
export type ToolOptionsAsk = { tool: CodingToolId; program: string; flags: ToolFlag[]; variables: [name: string, value: string][]; proofs?: ToolProof[]; trial?: true };
/** …and what it prints, on one line. `proof`: what to keep; none when the tool doesn't start without them either. */
export type ToolOptionsTold = { proof?: ToolProof; failure?: string; notHere?: true };

/** The node's calls (CAP_TOOL_OPTIONS). */
export type ToolOptionsCall =
  /** Every tool's options as they are now. A tool or a variable it doesn't name is forgotten, its value with it. */
  | { op: "tool_options"; tools: ToolOptions[] }
  /** One variable's value, sealed to this node; forgotten without `set`. */
  | { op: "tool_variable"; tool: CodingToolId; name: string; set?: { sealed?: SealedSecret } }
  /** That value sealed to `to`, another machine's box key. Answers `secret_resealed`. */
  | { op: "tool_variable_reseal"; tool: CodingToolId; name: string; to: BoxPublicKey }
  /** One real start with these options, kept nowhere; a variable with no `sealed` has the value held. */
  | { op: "tool_try"; tool: CodingToolId; flags: ToolFlag[]; variables: { name: string; sealed?: SealedSecret }[] };

export type ToolOptionsReply =
  | { kind: "tool_options_saved" }
  | { kind: "tool_variable_saved"; fingerprint?: SecretFingerprint }
  /** `failure`: why the tool didn't start, in its own words where it had any, with no value in them. `notHere`: it
   * doesn't start on this machine without them either, so another may tell. */
  | { kind: "tool_tried"; failure?: string; notHere?: true };
