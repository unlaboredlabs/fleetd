// The session service's decisions, kept pure: a summary's derived fields,
// how runs close when a process ends, permission answers from policy, and the bounded copies of items that go over
// the link. Box side (docs/CONTRIBUTING.md "The package"): a service with no node settles a box's session as the node
// does.
import { join } from "node:path";
import { endedTurnInputs, turnInputs } from "../../shared/turn_inputs.ts";
import { COOLDOWN, gatewayModel } from "../../shared/limit_text.ts";
import { headUtf16, tailUtf16 } from "../text.ts";
import { runsUnasked } from "../../hub/integrations/policy.ts";
import type { AskingServer, SessionLaunch } from "../../shared/sessions.ts";
import { ALWAYS_DISALLOWED } from "../runner/claude_spec.ts";
import { isActive, RESUME_REFUSED, type FailureClass, type PermissionDecision, type RunEnd, type RunFailure, type RunInfo, type RuntimeMode, type SessionSummary, type ThreadItem } from "./types.ts";

/** Item outputs longer than this go over the link cut to their tail; `read_item` returns them whole. */
export const OUTPUT_KEPT = 8 * 1024;
export const ASSISTANT_TAIL = 2000;

/** The summary's copy of the last assistant text: its last ASSISTANT_TAIL units, starting with "…" when cut, so a cut never reads as a whole reply. */
export const assistantTail = (text: string) => (text.length <= ASSISTANT_TAIL ? text : `…${tailUtf16(text, ASSISTANT_TAIL - 1)}`);

export function started(runs: RunInfo[], run: RunInfo, at: string): void {
  if (run.status !== "queued" && run.status !== "starting") return;
  // A steer can start ahead of waiting wakes. Put it in the first waiting slot, shifting only
  // queued runs: settle, adoption and the final outcome must follow the actual order of turns.
  let slot = run.ordinal;
  for (let index = runs.indexOf(run) - 1; index >= 0; index--) {
    const waiting = runs[index]!;
    if (waiting.status === "queued") [slot, waiting.ordinal] = [waiting.ordinal, slot];
  }
  run.ordinal = slot;
  run.status = "running";
  run.startedAt ??= at;
}

/** Whether a run that ended before its turn began was the session's turn all the same: its start was stopped, by fleetd,
 * a person or a node that went. Not one taken back or sent again as another, nor one that waited behind the turn (`last`,
 * the one before it) that is still under way or that the same stop ended. */
function stoppedStart(run: RunInfo, last: RunInfo | undefined): boolean {
  const by = run.end === "requested" ? run.endedBy : run.end === "node_stopping" || run.end === "node_restarted" ? run.end : undefined;
  if (by === undefined || NOT_STOPPED.has(by)) return false;
  if (!last || last.end !== run.end || last.endedBy !== run.endedBy) return !last || !isActive(last.status);
  // Stopped twice in the same words, one after the other; two that end in one moment are of one stop.
  return last.endedAt !== undefined && run.queuedAt !== undefined && run.queuedAt >= last.endedAt && run.endedAt !== last.endedAt;
}

/** Recomputes what a summary derives from its runs: the latest run, the active one, and the status. */
export function settle(summary: SessionSummary, runs: RunInfo[], at: string): void {
  const ordered = [...runs].sort((a, b) => a.ordinal - b.ordinal);
  const latest = ordered.reduce<RunInfo | undefined>((last, r) => (r.status === "interrupted" && r.startedAt === undefined && !stoppedStart(r, last) ? last : r), undefined) ?? ordered.at(-1);
  if (latest) summary.latestRun = { ...latest };
  else delete summary.latestRun;
  const pending = runs.filter((r) => isActive(r.status));
  const active = pending.reduce<RunInfo | undefined>((m, r) => (!m || r.ordinal < m.ordinal ? r : m), undefined);
  if (active) {
    summary.turnRunIds = turnInputs(summary.model, runs);
    summary.turnInputsComplete = true;
    summary.activeRunId = active.id;
    if (summary.latestRun?.id !== active.id) summary.activeRunStatus = active.status;
    else delete summary.activeRunStatus;
  } else {
    if (latest?.status === "failed" && latest.failure && failureEnd(latest.failure) === "limited") {
      summary.turnRunIds = [...endedTurnInputs(runs, latest.id)];
    } else delete summary.turnRunIds;
    delete summary.turnInputsComplete;
    delete summary.activeRunId;
    delete summary.activeRunStatus;
    delete summary.pendingPermission;
  }
  summary.status = summary.pendingPermission
    ? "waiting"
    : active
      ? "running"
      : summary.latestRun?.status === "failed"
        ? "failed"
        : summary.latestRun?.status === "interrupted"
          ? "interrupted"
          : "idle";
  summary.updatedAt = at;
}

/** `why`: what ended it in plain words, said in place of how it exited (a hosted box that stopped). */
export type ExitInfo = { code: number | null; signal: number | null; stderr_tail: string; why?: string };

/** The ends of a run that no stop ended: taken back by its sender, retried as another once its sandbox started, and a
 * retry with no start left to retry. */
export const WITHDRAWN = "withdrawn";
export const SENT_AGAIN = "sandbox started";
export const NO_START = "no pending start";
const NOT_STOPPED: ReadonlySet<string> = new Set([WITHDRAWN, SENT_AGAIN, NO_START]);

/** Why a process ended while runs were still active. */
export type EndCause =
  | { kind: "requested"; why: string }
  | { kind: "node_stopping" }
  | { kind: "node_restarted" }
  | { kind: "exited"; exit: ExitInfo };

/** Why the session's turn is being stopped, and the runs the stop ends. */
export type Stopping = EndCause & { runs?: string[] };

export const asked = (c: EndCause) => c.kind === "requested" || c.kind === "node_stopping";
export const causeEnd = (c: EndCause): RunEnd =>
  c.kind === "requested" ? "requested" : c.kind === "node_stopping" ? "node_stopping" : c.kind === "node_restarted" ? "node_restarted" : "exited";
export const causeEndedBy = (c: EndCause) => (c.kind === "requested" && c.why.trim() ? headUtf16(c.why.trim(), 200) : undefined);

function describeExit(exit: ExitInfo): string {
  if (exit.why) return exit.why;
  const how =
    exit.signal !== null
      ? `the agent was killed by signal ${exit.signal}`
      : exit.code !== null
        ? `the agent exited with code ${exit.code}`
        : "the agent exited";
  const stderr = exit.stderr_tail.trim();
  return stderr ? `${how} before the run ended\n--- stderr tail ---\n${stderr}` : `${how} before the run ended`;
}

export const causeMessage = (c: EndCause) =>
  c.kind === "requested" ? c.why : c.kind === "node_stopping" ? "the node stopped" : c.kind === "node_restarted" ? "node restarted mid-run" : describeExit(c.exit);

/** The failure of a run that ended because of `message`. */
export const endedBy = (message: string): RunFailure => ({ class: "process_exited", message: tailUtf16(message, 4000) || "ended", retries: 0 });

/** Closes every active run of a process that is gone. The indexes of the runs it changed. */
export function closeOut(runs: RunInfo[], cause: EndCause, at: string): number[] {
  const changed: number[] = [];
  runs.forEach((run, i) => {
    if (!isActive(run.status)) return;
    run.status = cause.kind === "exited" ? "failed" : "interrupted";
    run.endedAt = at;
    run.failure = endedBy(causeMessage(cause));
    run.end = causeEnd(cause);
    const by = causeEndedBy(cause);
    if (by) run.endedBy = by;
    else delete run.endedBy;
    changed.push(i);
  });
  return changed;
}

/** The run a runner's end of `runId` ends: that run while active, else the active one when no run has that id. */
export function ending(runs: RunInfo[], runId: string): number | undefined {
  const at = runs.findIndex((r) => r.id === runId);
  if (at >= 0) return isActive(runs[at]!.status) ? at : undefined;
  const active = runs.findIndex((r) => isActive(r.status));
  return active < 0 ? undefined : active;
}

/** claude's words when its context is full (runner/claude/failure.rs `context_full_text`). */
export const contextFull = (text: string) => /prompt is too long|context (?:window|length)|maximum context|exceeds? the model's context/i.test(text);

export function failureEnd(failure: RunFailure): RunEnd {
  const limited: FailureClass[] = ["usage_limit", "rate_limit", "pool_exhausted"];
  if (limited.includes(failure.class)) return "limited";
  if (failure.class === "process_exited") return "exited";
  if (failure.class === "invalid_request" && contextFull(failure.message)) return "context_full";
  return "failed";
}

/** Whether a failed run means claude or the gateway refuses `sessionModel` itself: an `invalid_request` naming that
 * model, or a gateway's "unknown provider for model X" (`pool_exhausted`). A transient `auth_unavailable` on a known
 * model is not a model refusal and parks/rechecks instead of falling back and flagging profiles refused. */
export function isModelRefused(failure: RunFailure, sessionModel: string | undefined): boolean {
  if (sessionModel === undefined || failure.model !== sessionModel) return false;
  if (failure.class === "invalid_request") return true;
  return failure.class === "pool_exhausted" && gatewayModel(failure.message) === sessionModel;
}

/** Whether a failed run means the gateway has `sessionModel` itself cooling down ("All credentials for model X are
 * cooling down"): a limit on that one model, not on the login, so another model may still answer. Not a refusal:
 * nothing about the model is flagged, the session only goes on without it (`#fallBack`). */
export function isModelCooling(failure: RunFailure, sessionModel: string | undefined): boolean {
  if (sessionModel === undefined || failure.model !== sessionModel) return false;
  return (failure.class === "usage_limit" || failure.class === "rate_limit") && COOLDOWN.test(failure.message);
}

export type RunOutcome =
  | { Completed: { text: string } }
  | "Interrupted"
  | { Superseded: { by: string } }
  | { Failed: RunFailure };

export function runEnd(outcome: RunOutcome, cause: EndCause | undefined, slept: boolean): RunEnd {
  if (typeof outcome === "object" && "Completed" in outcome) return "completed";
  if (typeof outcome === "object" && "Superseded" in outcome) return "superseded";
  if (slept) return "machine_slept";
  if (outcome === "Interrupted") return cause ? causeEnd(cause) : "requested";
  return failureEnd(outcome.Failed);
}

/** `<claude config dir>/projects/<cwd, every non-alphanumeric as ->/<session>.jsonl`. */
export function claudeSessionFile(configDir: string, cwd: string, sessionId: string): string {
  return join(configDir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
}

/** Whether the next start resumes, or (throws) why it must not start: a session resumes only in the config dir it
 * was started with, when `exists` finds its conversation there (the node's: node:fs existsSync). */
export function startMode(
  local: { started: boolean; configDir: string; cwd: string },
  configDir: string,
  sessionId: string,
  exists: (path: string) => boolean,
): boolean {
  if (!local.started) return false;
  if (local.configDir !== configDir && exists(claudeSessionFile(local.configDir, local.cwd, sessionId)))
    throw new Error(
      `${RESUME_REFUSED}session ${sessionId} was started with the claude config dir ${local.configDir} and cannot resume under ${configDir}: claude keeps the conversation there. Point the machine back at it ("claudeConfigDir": "${local.configDir}" in the node's node.json, then restart the node), or start a new session`,
    );
  return true;
}

/** A permission prompt the node answers itself: every ask of a session held to its allowed tools, tools fleetd never
 * gives an agent, everything under full access. undefined: the hub (a person) answers. A lead's commands in manual
 * mode (claude::role_answer) go to the hub here: the shell guard is the hub's code, not ported to the node. An allow
 * carries no input, so the session host runs claude's own (its mapper's `answer`): the input the node and the cloud
 * see is masked, and echoing it ran `***NAME***` in place of the secret.
 *
 * `asking`: the connections of a lead whose bot asks, as its launch named them (`SessionLaunch.asking`). Its claude
 * asks for every tool of theirs, so the call that doesn't ask, a read or a plain write, is allowed here, by its name
 * and `input` as the hub's own rule reads them (integrations/policy.ts `runsUnasked`), and never waits on the hub.
 * Whatever that rule asks for, refuses or can't tell goes to the hub as before. */
export function autoAnswer(
  mode: RuntimeMode, allowedOnly: boolean, toolName: string, input: unknown, asking?: AskingServer[],
  rules?: Pick<SessionLaunch, "allowedTools" | "disallowedTools" | "mcp">,
): PermissionDecision | undefined {
  if (allowedOnly) {
    // A watcher asks even for its listed reads. Allow only an exact connection tool, subject to the project's denies.
    // A prompt for a built-in or fleetd's own tools is still refused.
    const connection = (asking ?? rules?.mcp?.servers)?.some((s) => s.name !== "fleetd" && toolName.startsWith(`mcp__${s.name}__`));
    const denied = rules?.disallowedTools?.some((rule) => rule === toolName || toolName.startsWith(`${rule}__`));
    if (connection && rules?.allowedTools?.includes(toolName) && !denied) return { behavior: "allow" };
    return { behavior: "deny", message: `fleetd policy: ${toolName} is not one of the tools this session may use` };
  }
  if (ALWAYS_DISALLOWED.includes(toolName)) return { behavior: "deny", message: `fleetd policy: ${toolName} is not available to fleetd sessions` };
  if (mode === "full-access") return { behavior: "allow" };
  return asking?.length && runsUnasked(toolName, input, asking) ? { behavior: "allow" } : undefined;
}

/** The copy of an item that goes over the link: outputs over OUTPUT_KEPT cut to their tail. */
export function bounded(item: ThreadItem): ThreadItem {
  const kind = item.kind;
  if ((kind.type === "command" || kind.type === "tool") && kind.output !== undefined && Buffer.byteLength(kind.output) > OUTPUT_KEPT) {
    const bytes = Buffer.from(kind.output);
    let start = bytes.length - OUTPUT_KEPT;
    while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
    return { ...item, kind: { ...kind, output: bytes.subarray(start).toString("utf8"), outputOmitted: true } };
  }
  return item;
}

/** How long a local (non-hosted) lead process stays alive when idle, matching LEAD_FRESH_AFTER_MS (1h). */
export const LEAD_IDLE_REAP_MS = 3_600_000;

/** Idle reap limit for a session: local leads stay warm for 1h (zero cloud spend) unless a non-default override is set;
 * hosted and worker sessions keep the default. */
export function idleReapLimitMs(configuredMs: number | undefined, defaultMs: number, isHosted: boolean, role: string | undefined): number {
  if (configuredMs !== undefined && configuredMs !== defaultMs) return configuredMs;
  if (!isHosted && (role === "lead" || role === "assistant")) return Math.max(defaultMs, LEAD_IDLE_REAP_MS);
  return defaultMs;
}
