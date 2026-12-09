// Pure announce-only turn detection and continue/fail decision shared between fleetd and fleetd-cloud.

/** How many consecutive announce-only (zero-tool-call) turns fleetd continues automatically before failing the task. */
export const MAX_ANNOUNCE_CONTINUES = 2;

/** Message sent to continue an agent whose turn ended with zero tool calls, no armed wait, and no question. */
export const ANNOUNCE_CONTINUE_MESSAGE =
  "Your last turn ended with no tool calls, no armed wait, and no question to your lead. Do the work now in this turn with tool calls; end a turn only when done, waiting on an armed wait, or asking.";

/** Failure reason recorded when an agent hits the consecutive announce-only turn limit. */
export const ANNOUNCE_FAIL_REASON = `Agent ended ${MAX_ANNOUNCE_CONTINUES + 1} turns in a row without making any tool calls, arming a wait, or asking its lead.`;

export type AnnounceCheckInput = {
  /** Number of tool calls reported for the completed turn (undefined for runners that don't report it, e.g. Claude). */
  toolCalls: number | undefined;
  /** Whether the task's workstream/order is already closed. */
  closedOrder: boolean;
  /** Whether the task has an unanswered `ask_lead` question. */
  hasQuestion: boolean;
  /** Whether the task has an armed `wait_ci` or Monitor wait. */
  hasArmedWait: boolean;
  /** Whether the task has a PR of its own or branch/worktree changes. */
  hasPrOrBranchChange: boolean;
};

/** Deterministic rule: zero tool calls, open order, no question, no armed wait, and no PR/branch change. */
export function isAnnounceOnly(input: AnnounceCheckInput): boolean {
  return (
    input.toolCalls === 0 &&
    !input.closedOrder &&
    !input.hasQuestion &&
    !input.hasArmedWait &&
    !input.hasPrOrBranchChange
  );
}

export type AnnounceDecision =
  | { action: "continue"; count: number; message: string }
  | { action: "fail"; reason: string };

/** Given the number of consecutive announce-only continues already sent for this task, decide whether to continue or fail. */
export function decideAnnounceOnly(priorContinues: number): AnnounceDecision {
  const count = priorContinues + 1;
  if (count <= MAX_ANNOUNCE_CONTINUES) {
    return { action: "continue", count, message: ANNOUNCE_CONTINUE_MESSAGE };
  }
  return { action: "fail", reason: ANNOUNCE_FAIL_REASON };
}
