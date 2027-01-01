// Automatic recovery: a task whose run died (its node stopped, claude was
// killed, a stall) is resumed in its own thread and worktree with a note to continue, after a delay; one that keeps
// dying for a real reason is not, and fails with a line for its lead to decide on. Pure: index.ts reads the facts and
// carries the action out.
//
// A full context is compacted in its thread, then the note follows; full again, or a thread that can't resume, and the
// task restarts fresh: a new thread on its branch and worktree, with its brief and a handoff from the last one.
import type { HubEventType, RecoveryMode, RunEnd, TaskRecovery, ThreadRef } from "../../shared/contracts.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { oneLine } from "./render.ts";
import { endpointNameOf } from "../../shared/ai_models.ts";
import { managedFailure } from "../../shared/sessions.ts";

export { managedFailure };

/** Automatic recoveries per task; the death after the last one fails it. */
export const RECOVERY_MAX = 3;
/** Resumes after the node went away, which never count toward `RECOVERY_MAX`; this only stops a looping node. */
export const NODE_LOST_MAX = 20;
/** A node back from a stop gets this long to settle before a task resumes, unless it says sooner it caught up. */
const NODE_SETTLE_MS = 30_000;
const NODE_JITTER_MS = 10_000;
const MINUTE_MS = 60_000;
/** A running task's machine offline this long: its lead is told, once per offline spell. */
export const UNREACHABLE_MS = 30 * MINUTE_MS;
/** A resumed run whose process died or stalled sooner did nothing, and its death counts twice. */
const PRODUCTIVE_MS = 5 * MINUTE_MS;
/** A provider that doesn't answer: the first retry waits this long, each next one twice as long, up to the ceiling. */
const OVERLOADED_FIRST_MS = MINUTE_MS;
export const OVERLOADED_CEILING_MS = 15 * MINUTE_MS;
/** The wait after the `n`th run in a row its provider didn't answer. */
export const unansweredWaitMs = (n: number) => Math.min(OVERLOADED_FIRST_MS * 2 ** Math.min(n - 1, 20), OVERLOADED_CEILING_MS);
/** Parked this long on a provider that doesn't answer: its lead is told once. */
export const OVERLOADED_TELL_MS = 60 * MINUTE_MS;
/** One agent's turn got through its provider: the agents parked on it go on within this long, spread so they don't
 * all hit it at once. */
export const OVERLOADED_ANSWERED_MS = 30_000;
/** A parked agent's signature names its provider ("Overloaded: OpenAI"), which a turn through it then resumes. */
export const OVERLOADED_SIGNATURE = "Overloaded: ";

/** What kind of death a run's end is; the names are Rust's, as the signature spells them. */
export type Kind =
  /** The node went away under it: stopped, crashed, killed, powered off, or asleep. Never the task's fault. */
  | "NodeLost"
  /** The agent's process exited or was killed with nobody asking. */
  | "Exited"
  /** The watchdog saw no output for too long, inside a tool or as its computer started. */
  | "Stalled"
  /** Its provider didn't answer: at capacity, a 5xx, a connection refused, dropped or cut mid-answer after the node's
   * own retries, or silent until the watchdog stopped it. Nothing the agent did, so it waits parked, using none of the
   * budget, until the provider answers again. (Named for the first of them, as its signature is stored.) */
  | "Overloaded"
  /** A managed step failed inside fleetd. Same retry timing, independent of any provider. */
  | "Managed"
  /** The conversation no longer fits: compacted, then restarted fresh. */
  | "ContextFull"
  /** The node would not resume its thread. */
  | "Refused"
  /** Its hosted sandbox didn't come up, so its run never reached claude: its node set that provider aside. */
  | "NoSandbox"
  /** Stopped for a steer that then never ran: it goes on at once, using none of the budget. */
  | "Cut"
  /** The model declined to answer its turn (the API's stop reason `refusal`): its node dropped that turn from the
   * conversation, but a note to continue could ask the same again, so its lead decides. */
  | "Declined"
  /** OpenAI flagged the turn: it can be a one-off, so resume once. */
  | "Flagged"
  /** The provider refused its request outright ("Request blocked.", a 400 with no tokens): resuming would send the
   * same conversation again, so it restarts once in a fresh thread with a handoff, never its transcript. */
  | "Blocked"
  /** The person's own sign-in it ran on was removed and the workspace's key isn't theirs to go on on (the node's
   * `signed_out`): it waits for a sign-in or the key, then restarts fresh on it, using none of the budget. */
  | "SignedOut"
  /** A failure a resume doesn't fix. */
  | "Fatal"
  /** Not a death: someone stopped it, or nothing says otherwise. */
  | "NotDead";

export type Death = {
  kind: Kind;
  /** What the task's result records: the event's own cause, or `stalled`. */
  reported?: RunEnd;
  /** The cause the recovery records, for an event from a node that sends none too. */
  cause: RunEnd;
  /** In plain words, for the agent's note and the lead. */
  text: string;
  signature: string;
  /** Codex retains a flagged input; older runners kept it only after a tool call. */
  keptTurn?: boolean;
};

const KNOWN_ENDS: readonly string[] = [
  "unknown",
  "completed",
  "requested",
  "superseded",
  "node_stopping",
  "node_restarted",
  "machine_slept",
  "exited",
  "limited",
  "context_full",
  "failed",
  "stalled",
];

/** The run end a value names, as serde reads it: an unknown string is `unknown`, anything else none. */
function runEndOf(v: unknown): RunEnd | undefined {
  if (typeof v !== "string") return undefined;
  return KNOWN_ENDS.includes(v) ? v : "unknown";
}

type Data = Record<string, unknown> | undefined;

/** The provider's refusal of a whole request: OpenAI's `invalid_request_error: Request blocked.` (codex shows it as
 * "stream disconnected before completion: …"), a 400 that spent no tokens. */
const BLOCKED = /\bRequest blocked\b/i;

const MANAGED_CAUSE = "fleetd couldn't save the step or reach the model";

/** A provider out of capacity for now, in its own words or its status. */
const CAPACITY =
  /server_is_overloaded|overloaded_error|\boverloaded\b|\bat capacity\b|experiencing high traffic|\b(?:API Error|HTTP|status(?: code)?)\W{0,3}(?:503|529)\b/i;

/** Whether a failure of class `klass` is its provider at capacity: an overload, or a network or unclassed failure
 * whose words say so (a node older than the words reads them as such). */
export const capacityText = (klass: string, message: string) =>
  (klass === "overloaded" || klass === "network" || klass === "other" || klass === "") && !managedFailure(message) && CAPACITY.test(message);

/** Who serves a model, in words; the hub's names an added endpoint too (connections `servedBy`). */
export type ServedBy = (model: string) => string;

/** The provider a parked agent waits on: who serves `model`, as `apiWords` names it. */
export const providerOf = (model: string | undefined, served: ServedBy = endpointNameOf) => (model === undefined ? "Claude" : served(model));

/** Whether a run's failure message is the provider blocking its request. */
export const blockedText = (message: string) => BLOCKED.test(message);

/** The node's line on what a blocked request carried ("Last request: 2 tool results: Bash 18204 chars, key-like:
 * github_token at 1234; …"), from its failure message; undefined from a node that records none. */
export const blockedCarried = (message: string) => /^Last request: [^\n]*$/m.exec(message)?.[0];

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/**
 * The model's API failing a run, in plain words for the agent's card and its lead ("API Error: 529 Overloaded. This is a
 * server-side issue…" read raw on the card, W791), naming who serves `model` (Claude when it isn't known); undefined
 * for any other failure, which keeps its own words.
 */
export function apiWords(klass: string, message: string, model?: string, served?: ServedBy): string | undefined {
  if (managedFailure(message, klass)) return MANAGED_CAUSE;
  const who = providerOf(model, served);
  if (klass === "overloaded" || /\bAPI Error: 529\b|overloaded_error/i.test(message)) return /\b(?:API )?Error:? 5(?!29)\d\d\b/.test(message) ? `${who}'s API failed` : `${who} was overloaded`;
  if (klass === "rate_limit" || /\bAPI Error: 429\b|rate_limit_error/i.test(message)) return `${who}'s rate limit was reached`;
  if (klass === "network") return `${who} couldn't be reached`;
  if (klass === "content_safety") return message.split("\n")[0];
  if (klass === "refused") return "the model declined to answer its last turn, so fleetd dropped that turn from its conversation (its brief stays)";
  return undefined;
}

/** Reads a `thread.failed` or `thread.interrupted` event. `lastTool` is the run's last action, for the signature. */
export function death(type: HubEventType, data: Data, machine: string, lastTool: string | undefined, served?: ServedBy): Death {
  const error = (data?.error ?? undefined) as Data;
  const message = str(error?.message) ?? "";
  const klass = str(error?.class) ?? "";
  const model = str(data?.model);
  const late = data?.late === true;
  const reported = runEndOf(data?.endCause);
  const stalled = str(data?.reason) === "stalled";
  const node = (how: string) => `the node on ${machine} ${how}`;
  const byClass = (): [Kind, RunEnd] => {
    if (managedFailure(message, klass)) return ["Managed", "failed"];
    return klass === "process_exited"
      ? ["Exited", "exited"]
      : klass === "network" || klass === "overloaded"
        ? ["Overloaded", "failed"]
        : klass === "sandbox"
          ? ["NoSandbox", "failed"]
          : klass === "refused"
            ? ["Declined", "failed"]
            : klass === "content_safety"
              ? ["Flagged", "failed"]
              : klass === "signed_out"
                ? ["SignedOut", "failed"]
                : ["Fatal", "failed"];
  };
  // The node's own words for its stop and its restart are the node going away whatever else the event says.
  const nodeEnd =
    reported === "node_stopping" || reported === "node_restarted"
      ? reported
      : message.trim() === "the node stopped"
        ? "node_stopping"
        : message.trim() === "node restarted mid-run"
          ? "node_restarted"
          : undefined;
  let kind: Kind;
  let cause: RunEnd;
  let text: string;
  if (stalled && model !== undefined) {
    // Quiet between steps: it waited on its model, which the watchdog names (watchdog/index.ts).
    [kind, cause, text] = ["Overloaded", "stalled", `no answer came from ${providerOf(model, served)}`];
  } else if (stalled) {
    [kind, cause, text] = ["Stalled", "stalled", `no output for too long: ${message}`];
  } else {
    switch (nodeEnd ?? reported) {
      case "node_stopping":
        [kind, cause, text] = ["NodeLost", "node_stopping", node("stopped")];
        break;
      case "node_restarted":
        [kind, cause, text] = ["NodeLost", "node_restarted", node("restarted mid-run (a crash, a kill or a power loss)")];
        break;
      case "machine_slept":
        [kind, cause, text] = ["NodeLost", "machine_slept", `${machine} slept and the agent's stream did not come back`];
        break;
      case "exited":
        [kind, cause, text] = ["Exited", "exited", message];
        break;
      case "context_full":
        [kind, cause, text] = ["ContextFull", "context_full", "its context is full"];
        break;
      case "failed":
        [kind, cause] = byClass();
        text = apiWords(klass, message, model, served) ?? message;
        break;
      // The steer's own run carries on from a superseded one; only one that never ran leaves it as the end.
      case "superseded":
        [kind, cause, text] = ["Cut", "superseded", "it was stopped for a message that then never ran"];
        break;
      case "requested":
      case "completed":
      case "limited":
      case "stalled":
        [kind, cause, text] = ["NotDead", (nodeEnd ?? reported) as RunEnd, message];
        break;
      // A node that records no cause: an interrupt reported on the node's return is the node going away.
      default:
        if (type === "thread.interrupted" && late) [kind, cause, text] = ["NodeLost", "node_stopping", node("went away")];
        else if (type === "thread.interrupted") [kind, cause, text] = ["NotDead", "requested", message];
        else {
          [kind, cause] = byClass();
          text = apiWords(klass, message, model, served) ?? message;
        }
    }
  }
  // A failure no class covers (`other`, or `invalid_request` for its 400), by its words, from any node release.
  if ((kind === "Overloaded" || kind === "Fatal") && cause === "failed" && capacityText(klass, message)) {
    kind = "Overloaded";
    text = `${providerOf(model, served)} was overloaded`;
  }
  if (kind === "Fatal" && blockedText(message)) {
    kind = "Blocked";
    // What the node recorded of the refused request: its tool results' kinds and sizes and where key-like values
    // showed, never a value (node/runner/host/codex.ts). Kept with the recovery, for its lead and the next thread.
    const carried = blockedCarried(message);
    text = `${model === undefined ? "the provider" : providerOf(model, served)} blocked its request ("Request blocked", nothing spent)${carried ? `. ${carried}` : ""}`;
  }
  const trimmed = text.trim();
  text = trimmed === "" ? (kind === "Exited" ? "the agent exited" : "it failed without saying why") : oneLine(trimmed, 200);
  const tool = lastTool !== undefined ? ` while: ${oneLine(lastTool, 120)}` : "";
  // A stall's message counts its idle minutes, which differ from one stall to the next.
  const same = stalled ? (data?.inTool === true ? "inside a tool" : "outside a tool") : text;
  return {
    kind,
    ...(stalled ? { reported: "stalled" } : reported !== undefined ? { reported } : {}),
    cause,
    ...(kind === "Flagged" ? { keptTurn: data?.keptTurn === true || (typeof data?.toolCalls === "number" && data.toolCalls > 0) } : {}),
    // The same failure twice, however the box, sign-in or safety filter worded it and whatever tool ran last.
    signature:
      kind === "NoSandbox" || kind === "SignedOut" || kind === "Flagged" || kind === "Blocked" || kind === "Managed"
        ? kind
        : kind === "Overloaded"
          ? `${OVERLOADED_SIGNATURE}${providerOf(model, served)}`
          : oneLine(`${kind}: ${same}${tool}`, 400),
    text,
  };
}

/** A resume the node refused (`message` is its words): the thread can't go on, so a new one takes over. */
export const refused = (message: string): Death => ({
  kind: "Refused",
  cause: "failed",
  text: oneLine(`its thread could not resume: ${message.trim()}`, 200),
  // However the node words it, and whichever thread it was: a fresh thread refused too is the same death.
  signature: "Refused",
});

/** A start the node refused as signed out (`message` is its words, SIGNED_OUT_MARK): it waits for a sign-in or the
 * key, then restarts fresh, as when a running thread fails so. */
export const signedOut = (message: string): Death => ({
  kind: "SignedOut",
  cause: "failed",
  text: oneLine(message.trim(), 200),
  signature: "SignedOut",
});

export type Action =
  /** Queue it with the note; it goes on at `recovery.nextAt`, as `recovery.mode` says. `tell`: parked so long on a
   * provider that doesn't answer that its lead hears of it, once. */
  | { kind: "resume"; recovery: TaskRecovery; tell?: true }
  /** Fail it, with why it was not resumed, for its lead to decide. */
  | { kind: "escalate"; why: string }
  /** Fail it plainly: not a death, or nothing is left to recover for. */
  | { kind: "finish" };

const modeOf = (r: TaskRecovery): RecoveryMode => r.mode ?? "resume";

/** `prior` is the task's recovery so far. `stopped`: it must not go on. `jitter` is in [0, 1). `steppedAt`: when it last
 * did a step (a command, an edit, a tool call), "" for never; undefined where the caller doesn't look. */
export function decide(d: Death, prior: TaskRecovery | undefined, stopped: boolean, nowMs: number, jitter: number, max: number, steppedAt?: string): Action {
  if (d.kind === "NotDead" || stopped) return { kind: "finish" };
  if (d.kind === "Overloaded" || d.kind === "Managed") return backoff(d, prior, nowMs, jitter, max, steppedAt);
  const streak = prior?.signature !== undefined && prior.signature === d.signature ? prior.streak + 1 : 1;
  // A full context is compacted first; full again since (no fresh thread in between), it starts over in a new one.
  const compacted = prior !== undefined && prior.lastCause === "context_full" && modeOf(prior) !== "fresh";
  // A removed sign-in restarts fresh, as the thread's agent may not go on on the account it runs on now; a blocked
  // request too, as resuming sends the provider the conversation it blocked.
  const freshKinds: Kind[] = ["ContextFull", "Refused", "SignedOut", "Blocked"];
  let mode: RecoveryMode = d.kind === "ContextFull" && !compacted ? "compact" : freshKinds.includes(d.kind) ? "fresh" : "resume";
  let delay: number;
  switch (d.kind) {
    case "NodeLost":
      delay = NODE_SETTLE_MS + Math.trunc(jitter * NODE_JITTER_MS);
      break;
    case "ContextFull":
    case "Cut":
      delay = 0;
      break;
    case "Flagged":
      if (streak !== 1) return { kind: "escalate", why: `${d.text} The retry was flagged too` };
      // A first-call refusal rolls the user message back. Unless the caller can replay that input (Tasks.died),
      // launch with the brief and handoff, not just a note to continue in a conversation that may be empty.
      if (!d.keptTurn) mode = "fresh";
      delay = 0;
      break;
    case "Refused":
      if (streak !== 1) return { kind: "escalate", why: `${d.text}, again in a fresh thread` };
      delay = 0;
      break;
    // Once: a request the provider blocks every time can't loop.
    case "Blocked":
      if (streak !== 1) return { kind: "escalate", why: `blocked again after its one restart in a fresh thread: ${d.text}` };
      delay = 0;
      break;
    // At once: the start waits queued until a sign-in or the key is there for it (index.ts `reserve`). A fresh thread
    // runs on the account chosen then, so the same twice more is a loop.
    case "SignedOut":
      if (streak > 2) return { kind: "escalate", why: `${d.text.replace(/\.$/, "")}, again in a fresh thread` };
      delay = 0;
      break;
    // In its own thread, after the node's next heartbeat, which leaves the provider out, so the slot board places it
    // anew: this machine's slots, another provider, or the line. The node sends claude what the run never got (the
    // brief, or a lead's message) ahead of the note.
    case "NoSandbox":
      if (streak !== 1) return { kind: "escalate", why: `${d.text}, and again after a retry` };
      delay = MINUTE_MS;
      break;
    case "Exited":
    case "Stalled":
      if (streak !== 1) return { kind: "escalate", why: `it died the same way twice: ${d.text}` };
      delay = MINUTE_MS;
      break;
    // Its next message resumes it without that turn: one of its lead's, which can ask otherwise.
    case "Declined":
      return { kind: "escalate", why: d.text };
    default:
      return { kind: "escalate", why: `${d.text}, which resuming won't fix` };
  }
  const used = prior?.count ?? 0;
  const nodeLost = prior?.nodeLost ?? 0;
  // A node going away is never the task's doing: it uses none of the budget, however often or soon it happens.
  if (d.kind === "NodeLost") {
    if (nodeLost >= NODE_LOST_MAX) {
      return { kind: "escalate", why: `${d.text}, and its node has gone away ${nodeLost + 1} times under it` };
    }
    return { kind: "resume", recovery: { ...recovery(d, prior, streak, used, max, nowMs + delay, mode), nodeLost: nodeLost + 1 } };
  }
  // Neither is the task's doing: a person signing out uses none of the budget either.
  if (d.kind === "Cut" || d.kind === "SignedOut") return { kind: "resume", recovery: recovery(d, prior, streak, used, max, nowMs, mode) };
  // A full context or a refused resume says nothing about whether the run got anywhere.
  const resumedAt = prior?.resumedAt !== undefined ? parseMs(prior.resumedAt) : undefined;
  const unproductive =
    (d.kind === "Exited" || d.kind === "Stalled") && resumedAt !== undefined && nowMs - resumedAt < PRODUCTIVE_MS;
  const count = used + (unproductive ? 2 : 1);
  if (count > max) {
    return {
      kind: "escalate",
      why: `it died again (${d.text}) after ${used} automatic recover${used === 1 ? "y" : "ies"} of at most ${max}`,
    };
  }
  // The timed ones spread ±10%, so tasks a single outage cut off don't all resume at once.
  const spread = Math.trunc(delay * (0.9 + jitter * 0.2));
  return { kind: "resume", recovery: recovery(d, prior, streak, count, max, nowMs + spread, mode) };
}

// An older host may already have queued this wait under the provider's signature.
const waitSignature = (r: TaskRecovery) =>
  r.signature?.startsWith(OVERLOADED_SIGNATURE) && r.lastCauseText === MANAGED_CAUSE ? "Managed" : r.signature;

/**
 * A managed step or provider failure uses none of the budget. The retry waits a minute at first, up to
 * `OVERLOADED_CEILING_MS`. Only a provider wait can end early when another agent gets an answer.
 * A spell runs on until the agent does a step again, however long each retry took to fail.
 */
function backoff(d: Death, prior: TaskRecovery | undefined, nowMs: number, jitter: number, max: number, steppedAt?: string): Action {
  const resumedAt = prior?.resumedAt !== undefined ? parseMs(prior.resumedAt) : undefined;
  // Where nobody looked for a step, one that ran for `PRODUCTIVE_MS` counts as having done one.
  const stepped = steppedAt === undefined ? nowMs - PRODUCTIVE_MS : (parseMs(steppedAt) ?? 0);
  const same = prior !== undefined && waitSignature(prior) === d.signature && (prior.nextAt !== undefined || (resumedAt !== undefined && stepped <= resumedAt));
  const streak = same ? prior.streak + 1 : 1;
  const since = (same && prior.parkedSince !== undefined ? parseMs(prior.parkedSince) : undefined) ?? nowMs;
  const delay = unansweredWaitMs(streak);
  const spread = Math.trunc(delay * (0.9 + jitter * 0.2));
  const told = same && prior.parkedTold === true;
  const tell = !told && nowMs - since >= OVERLOADED_TELL_MS;
  const rec: TaskRecovery = {
    ...recovery(d, prior, streak, prior?.count ?? 0, max, nowMs + spread, "resume"),
    parkedSince: isoMs(since),
    ...(told || tell ? { parkedTold: true } : {}),
  };
  return { kind: "resume", recovery: rec, ...(tell ? { tell: true as const } : {}) };
}

/** Whether it waits parked on a provider that doesn't answer, and which. */
export function parkedOn(r: TaskRecovery | undefined): string | undefined {
  const signature = r?.nextAt !== undefined ? waitSignature(r) : undefined;
  return signature?.startsWith(OVERLOADED_SIGNATURE) ? signature.slice(OVERLOADED_SIGNATURE.length) : undefined;
}

/** Whether another agent's turn getting through its provider ends its wait. Not after a silent run: something on its own
 * computer may have hung instead, and it would hang again at once each time; it waits its backoff out. */
export const endsOnAnswer = (r: TaskRecovery): boolean => r.lastCause !== "stalled";

/**
 * A routine task's run that failed on the ladder's first step (tasks/ladder.ts): it restarts now, fresh, on the next
 * step, which uses none of its recoveries.
 */
export function climbed(d: Death, prior: TaskRecovery | undefined, nowMs: number, to: string): TaskRecovery {
  return recovery({ ...d, text: `${d.text}; moved up to ${to}` }, prior, 1, prior?.count ?? 0, prior?.max ?? RECOVERY_MAX, nowMs, "fresh");
}

export function switched(prior: TaskRecovery | undefined, nowMs: number, text: string): TaskRecovery {
  return recovery({ kind: "Fatal", cause: "limited", signature: "Capacity", text }, prior, 1, prior?.count ?? 0, prior?.max ?? RECOVERY_MAX, nowMs, "fresh");
}

function recovery(d: Death, prior: TaskRecovery | undefined, streak: number, count: number, max: number, atMs: number, mode: RecoveryMode): TaskRecovery {
  return {
    count,
    max,
    nodeLost: prior?.nodeLost ?? 0,
    lastCause: d.cause,
    lastCauseText: oneLine(d.text, 200),
    signature: d.signature,
    streak,
    nextAt: isoMs(atMs),
    ...(prior?.resumedAt !== undefined ? { resumedAt: prior.resumedAt } : {}),
    mode,
  };
}

/** "1 of 3 recoveries used": what the budget has left. */
export const used = (r: TaskRecovery) => `${r.count} of ${r.max} recoveries used`;

/** The queued reason while it waits to go on. */
export function queuedReason(r: TaskRecovery): string {
  const t = r.nextAt?.slice(11, 19);
  const provider = parkedOn(r);
  if (provider !== undefined) {
    const at = t !== undefined && t.length === 8 ? ` at ${t} UTC${endsOnAnswer(r) ? `, or once ${provider} answers another agent` : ""}` : ` once ${provider} answers`;
    return `parked: ${r.lastCauseText}; tries again${at} (uses no recoveries)`;
  }
  const how = modeOf(r) === "resume" ? "resumes" : modeOf(r) === "compact" ? "compacts and resumes" : "restarts in a fresh thread";
  const at = t !== undefined && t.length === 8 ? `; ${how} at ${t} UTC` : "";
  return `recovering: ${r.lastCauseText}${at} (${used(r)})`;
}

/** Whether its last run ended with its node going away under it (stopped, or restarted). */
export const cutByNode = (r: TaskRecovery) => r.lastCause === "node_stopping" || r.lastCause === "node_restarted";

/**
 * When a task its node's going away cut off resumes, given that the node has been back since `liveSinceMs`; caught up
 * at `caughtUpMs` it goes on then. Undefined when its time already allows for that, or it died some other way.
 */
export function settled(r: TaskRecovery, liveSinceMs: number, caughtUpMs: number | undefined, taskId: string): string | undefined {
  if (!cutByNode(r) || r.nextAt === undefined) return undefined;
  const at = parseMs(r.nextAt);
  if (at === undefined) return undefined;
  if (caughtUpMs !== undefined) return caughtUpMs !== at ? isoMs(caughtUpMs) : undefined;
  // Each task its own share of the jitter, the same every time it is asked.
  let h = 0;
  for (const b of new TextEncoder().encode(taskId)) h = (Math.imul(h, 31) + b) >>> 0;
  const share = h % 1000;
  const due = liveSinceMs + NODE_SETTLE_MS + Math.trunc((NODE_JITTER_MS * share) / 1000);
  return due > at ? isoMs(due) : undefined;
}

/** Whether it is waiting out its delay at `nowMs`. */
export function waiting(r: TaskRecovery | undefined, nowMs: number): boolean {
  const at = r?.nextAt !== undefined ? parseMs(r.nextAt) : undefined;
  return at !== undefined && at > nowMs;
}

export type MoveCommitState = "pushed" | "unpushed_lost" | "unknown";

/**
 * Plain notice included in a task's first message when it resumes on a different machine:
 * names what machine-local tools, files, and services it lost, and whether its last unpushed commits came along.
 */
export function machineMoveNotice(
  oldMachine: string,
  newMachine: string,
  branch: string | undefined,
  commits: MoveCommitState,
): string {
  const lostEnv =
    `Machine change: this task moved from ${oldMachine} to ${newMachine}. ` +
    `Tools, files, secrets, scripts, and local services that only existed on ${oldMachine} ` +
    `(such as a devbox-only local AI proxy, devbox-only files, or machine-local caches) are not available here.`;
  let commitLine: string;
  if (!branch) {
    commitLine = `Local scratch files and uncommitted edits from ${oldMachine} did not come along.`;
  } else if (commits === "pushed") {
    commitLine = `Your last commits on ${branch} were pushed to the remote and came along; uncommitted files from ${oldMachine} did not.`;
  } else if (commits === "unpushed_lost") {
    commitLine = `Unpushed commits and uncommitted changes on ${oldMachine} did not come along — only commits already pushed to ${branch} on the remote are here. Check \`git log\` and \`git status\` before continuing.`;
  } else {
    commitLine = `${oldMachine} could not be reached to check its local git state: any unpushed commits or uncommitted changes left on ${oldMachine} did not come along — only commits already pushed to ${branch} on the remote are here. Check \`git log\` and \`git status\` before continuing.`;
  }
  return `${lostEnv}\n${commitLine}`;
}

/**
 * Threads on `machineId` that belong to tasks which have since moved to a newer thread
 * (typically on another machine): each must be stopped when `machineId` reconnects so a task
 * never has two live threads acting or pushing on the same branch.
 */
export function staleThreadsOn(
  tasks: readonly { threadRef?: ThreadRef; previousThreads?: readonly ThreadRef[] }[],
  machineId: string,
): ThreadRef[] {
  const out: ThreadRef[] = [];
  const seen = new Set<string>();
  for (const task of tasks) {
    const current = task.threadRef;
    for (const prev of task.previousThreads ?? []) {
      if (prev.machineId !== machineId) continue;
      if (current && current.machineId === prev.machineId && current.threadId === prev.threadId) continue;
      if (seen.has(prev.threadId)) continue;
      seen.add(prev.threadId);
      out.push(prev);
    }
  }
  return out;
}
