// What wakes a project's lead, as the areas that raise a line name it (leads.ts is the seam that delivers it).
import type { ProjectRef, ThreadRef, WorkstreamId } from "../../shared/contracts.ts";

/** What raised a line, as `LineKind` names it. */
export type LineKind =
  | "task_result"
  | "task_waiting"
  | "train"
  /** A person's words for the lead about an order (a steer, a stop). */
  | "human"
  /** The lead's turn ended with no reply to a person's message (`chat/unanswered.ts`): it is asked once to answer. */
  | "unanswered"
  /** A person raised the project's max agents (`tasks::cap`). */
  | "cap_raised"
  /** A secret or approval request settled, or came back open (`approvals`). */
  | "request"
  /** fleetd resumed a dead task, or one waits for its offline machine: never wakes the lead alone. */
  | "recovery"
  /** Agents on a machine kept dying, so fleetd stopped resuming them there (`tasks::breaker`). */
  | "recovery_paused"
  /** A finished task's PR, found after its result line went out (D67): rides along with the next wake too. */
  | "quiet"
  /** The lead's own turn was cut off by its node stopping or restarting. */
  | "cut_off"
  /** The lead's reply went on with a turn it made up for the person (`Human: …`): cut there, and the lead told (chat/flow). */
  | "made_up"
  /** Work a project asked another project for opened, closed, merged or failed (hub/project_lead/bridge.rs). */
  | "factory"
  /** A GitHub issue whose order is open was closed before anything of it landed (hub/issues). */
  | "issue"
  /** An urgent incident order's step stalled, or its failure recurred, before its recovery was proven (leads/incident.ts). */
  | "incident"
  | "follow_up"
  /** A research order's agents all ended and the person may not have its answer yet: asked once (leads/owed.ts). */
  | "research_owed"
  /** A notable workspace or watcher event the person should hear about; the lead writes the message in its own words. */
  | "event";

export type InterruptedRun = { thread: ThreadRef; runId: string; carries: boolean; messageIds?: string[] };

export type ReviewLimitNotice = { fold: string; current(): Promise<boolean>; accepted(): void };

/** Why a lead wakes: a person's order, or a line the area that raises it renders itself. */
export type Trigger =
  | { kind: "intent"; workstreamId: WorkstreamId; text: string }
  /** `fold`: lines with the same fold say one thing's newest state (a task's turn end or result), so a later one
   * replaces any still held or pending for the lead. */
  | { kind: "line"; line: LineKind; text: string; fold?: string; mainRed?: string; reviewLimit?: ReviewLimitNotice; workstreamId?: WorkstreamId; verifiedRequest?: true; ask?: { taskId: string; questionId: string }; cutOff?: InterruptedRun; startRetry?: true;
    /** The line `wakeOwed` says for an order a turn of its payer's owed: only its sending clears the order's `payer_turn`. */
    owedTurn?: true };

export type LeadWakes = {
  /** Wakes the project's lead with `trigger` (a quiet one rides along with the next wake). */
  trigger(r: ProjectRef, trigger: Trigger): void;
};

/** `Trigger.quiet()`: never wakes the lead alone. */
export const quiet = (t: Trigger) => t.kind === "line" && (t.line === "recovery" || t.line === "quiet");

/** `Trigger::train(line)`. */
export const trainLine = (text: string, workstreamId?: WorkstreamId): Trigger => ({ kind: "line", line: "train", text, ...(workstreamId ? { workstreamId } : {}) });
