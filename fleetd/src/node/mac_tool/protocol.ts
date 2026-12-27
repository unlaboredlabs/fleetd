// The agents' Mac's steps and answers (D298). An agent's `fleetd mac` asks its
// own node (client.ts), which seals each step to the Mac's node and sends it through the hub; the Mac's node
// (host.ts) opens it, runs it in the agent's own folder there and seals the answer back. Each step is a sealed box to
// the Mac's key holding the step, when it was made, a nonce the Mac takes only once and a fresh key for the answer,
// so only the agent's node opens what comes back. A step or an answer may carry raw bytes after its JSON (a piece of
// a file), so large pushes and pulls go without base64.
import { concat } from "../../shared/bytes.ts";
import { seal, secretbox, secretboxOpen } from "../../shared/sealed_box_core.ts";
import type { ScreenControl } from "../../shared/contracts.ts";
import type { McpToolError } from "../../shared/screens_wire.ts";

/** The most of a file one step carries. */
export const PIECE = 2 << 20;
/** The most a push sends. */
export const PUSH_MAX = 2 * 2 ** 30;
/** The most a pull brings back. */
export const PULL_MAX = 2 ** 30;
/** The most output one `logs` step carries. */
export const LOGS_MAX = 256 << 10;
/** How far a step's clock may be from the Mac's: older ones are refused, as are nonces seen within it. */
export const SKEW_MS = 5 * 60_000;

export type MacEnv = { name: string; value: string };
export type MacJob = { job: number; command: string; background: boolean; running: boolean; exitCode?: number; startedMs: number };

export type Step =
  | { step: "have" }
  | { step: "put"; name: string; offset: number; dataB64: string }
  | { step: "checkout"; snapshot: string; pack?: string }
  | { step: "run"; args: string[]; env: MacEnv[]; background: boolean }
  | { step: "logs"; job: number; offset: number }
  | { step: "ps" }
  | { step: "kill"; job: number }
  | { step: "get"; path: string; offset: number; raw?: boolean }
  /** `device`: a device type of the agent's choosing; absent, the golden's. `wait`: none free, the agent joins the line
   * (queue.ts) and hears its place; an older node sends none. `id`: the `mac sim start` command's own, the same
   * each time it asks, and `again` from its second time on; an older node sends neither. */
  | { step: "sim_start"; device?: string; wait?: boolean; id?: string; again?: boolean; person?: string; runtime?: string }
  /** A device control on the agent's simulator (`mac sim rotate left`, …): `value` as screen_control's. */
  | { step: "sim_control"; control: ScreenControl; value?: string }
  | { step: "sim_end" }
  /** The iPhone plugged into the Mac, lent to one agent at a time (node/device/ios/phone.ts): `app`, the bundle id it
   * tests, shown to people; `wait` as sim_start's. */
  | { step: "phone_start"; app?: string; wait?: boolean }
  | { step: "phone_end" };

/** What a start in the simulators' line waits for: the Mac's setup, its boot (or the one after a boot that failed),
 * one of those in use, room on the disk (`freeing` while fleetd is still making some and can't say yet who holds it),
 * or the starts ahead of it. */
export type SimWait = "setup" | "boot" | "failed" | "full" | "freeing" | "room" | "turn";

export type Done =
  | { step: "have"; snapshots: string[]; raw: boolean }
  | { step: "put"; bytes: number }
  | { step: "checkout"; folder: string }
  | { step: "run"; job: number }
  | { step: "logs"; dataB64: string; offset: number; done: boolean; exitCode?: number }
  | { step: "ps"; jobs: MacJob[] }
  | { step: "kill"; job: number; killed: boolean }
  | { step: "get"; dataB64: string; total: number; folder: boolean }
  | { step: "sim_start"; udid: string; device: string }
  /** `reason`: which kind of wait `why` is about, so a waiting `mac sim start` speaks up only for one that lasts. */
  | { step: "sim_queued"; place: number; secs?: number | null; why: string; reason?: SimWait }
  // `phone`: the agent still holds the iPhone, so its forwarding agent-device stays.
  | { step: "sim_end"; ended: boolean; phone?: boolean }
  /** `path`: a screenshot, in the agent's folder on the Mac. */
  | { step: "sim_control"; device: string; path?: string; width?: number; height?: number }
  | { step: "phone_start"; udid: string; device: string; app?: string }
  | { step: "phone_queued"; place: number; why: string }
  /** `sim`: the agent still holds a simulator, whose agent-device the forwarder keeps driving. */
  | { step: "phone_end"; ended: boolean; sim?: boolean };

/** What goes inside the sealed box. `worktree`: on the agent's own Mac, the worktree its jobs run in (no push). */
export type Envelope = { thread: string; atMs: number; nonce: string; answerKey: string; step: Step; worktree?: string };
export type Answer = { done?: Done; error?: McpToolError };

const encoder = new TextEncoder();

/** A step and the raw bytes after its JSON, sealed to the Mac's raw X25519 key `to`, base64. */
export function sealStep(to: Uint8Array, envelope: Envelope, raw: Uint8Array = new Uint8Array()): string {
  return Buffer.from(seal(to, concat(encoder.encode(JSON.stringify(envelope)), raw))).toString("base64");
}

/** The JSON object at the start of `plain`, and the raw bytes after it (mod.rs `split_raw`). */
export function splitRaw<T>(plain: Uint8Array): [T, Uint8Array] {
  if (plain[0] !== 0x7b) throw new Error("it doesn't start with an object");
  let depth = 0;
  let inString = false;
  for (let i = 0; i < plain.length; i++) {
    const c = plain[i]!;
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) depth++;
    else if (c === 0x7d || c === 0x5d) {
      depth--;
      if (depth === 0) return [JSON.parse(new TextDecoder().decode(plain.subarray(0, i + 1))) as T, plain.subarray(i + 1)];
    }
  }
  throw new Error("it ends inside its JSON");
}

/** The answer and the raw bytes after it, sealed with the step's own answer key (fresh each step: one fixed nonce). */
export function sealAnswer(key: Uint8Array, answer: Answer, raw: Uint8Array = new Uint8Array()): string {
  return Buffer.from(secretbox(key, new Uint8Array(24), concat(encoder.encode(JSON.stringify(answer)), raw))).toString("base64");
}

export function openAnswer(key: Uint8Array, sealedB64: string): [Answer, Uint8Array] | undefined {
  const plain = secretboxOpen(key, new Uint8Array(24), Buffer.from(sealedB64, "base64"));
  if (!plain) return undefined;
  try {
    return splitRaw<Answer>(plain);
  } catch {
    return undefined;
  }
}

/** A name safe as one path part: what an agent's folder and a project's mirror are called on the Mac. */
export function safePart(name: string): string | undefined {
  const ok = name.length > 0 && name.length <= 100 && name !== "." && name !== ".." && !name.startsWith(".") && /^[A-Za-z0-9._-]+$/.test(name);
  return ok ? name : undefined;
}

/** iOS simulators agents may have booted at once: about 3 GB each, the Mac keeping 8 GB for itself, at least 1. */
export const simBudget = (memBytes: number) => Math.max(Math.floor(Math.max(Math.floor(memBytes / 2 ** 30) - 8, 0) / 3), 1);
/** Builds a Mac runs at once, each on `jobs` of its cores: one per 4 cores, and one per 4 GB past the 8 GB the Mac keeps
 * for itself and its simulators; at least one. The agents' Mac (12 cores, 16 GB) runs 2, at 6 jobs each. */
export function macBuilds(cores: number, memBytes: number | undefined): { slots: number; jobs: number } {
  const mem = memBytes === undefined ? Infinity : Math.floor(Math.max(Math.floor(memBytes / 2 ** 30) - 8, 0) / 4);
  const slots = Math.max(1, Math.min(Math.floor(cores / 4), mem));
  return { slots, jobs: Math.max(2, Math.floor(cores / slots)) };
}
/** Simulators a Mac runs at once unless its screens settings say otherwise: a person's own Mac stays usable, and four
 * made the agents' Mac sluggish enough to time agents out. A small Mac runs fewer (`simBudget`). */
export const SIMS_DEFAULT = 2;
/** The most its screens settings may set. */
export const SIMS_MAX = 8;
