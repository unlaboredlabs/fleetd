// Pure announce-only turn detection and continue/done-with-note decision shared between fleetd and fleetd-cloud.

/** How many consecutive announce-only (zero-tool-call) turns fleetd continues automatically before ending done with a note. */
export const MAX_ANNOUNCE_CONTINUES = 2;

/** Message sent to continue a writer whose turn ended with zero tool calls, no armed wait, and no question. */
export const ANNOUNCE_CONTINUE_MESSAGE =
  "Your last turn ended with no tool calls, no armed wait, and no question to your lead. Do the work now in this turn with tool calls; end a turn only when done, waiting on an armed wait, or asking. If nothing is left to do and you were only answering, reply with your final answer and end.";

/** Note appended to the task result when a writer hits the consecutive announce-only turn limit. */
export const ANNOUNCE_DONE_NOTE = "ended twice without doing anything after continues";

export type AnnounceCheckInput = {
  /** Task kind: only `"write"` tasks are covered (read and review tasks are unaffected). */
  kind: string;
  /** Number of tool calls reported for the completed turn (undefined for runners that don't report it, e.g. Claude). */
  toolCalls: number | undefined;
  /** Whether the task's workstream/order is already closed. */
  closedOrder: boolean;
  /** Whether the task has an unanswered `ask_lead` question. */
  hasQuestion: boolean;
  /** Whether the task has an armed `wait_ci` or Monitor wait. */
  hasArmedWait: boolean;
  /** Whether the writer has a PR of its own or branch/worktree changes. */
  hasPrOrBranchChange: boolean;
};

/** Deterministic rule: writer task, zero tool calls, open order, no question, no armed wait, and no PR/branch change. */
export function isAnnounceOnly(input: AnnounceCheckInput): boolean {
  return (
    input.kind === "write" &&
    input.toolCalls === 0 &&
    !input.closedOrder &&
    !input.hasQuestion &&
    !input.hasArmedWait &&
    !input.hasPrOrBranchChange
  );
}

export type AnnounceDecision =
  | { action: "continue"; count: number; message: string }
  | { action: "done_with_note"; note: string };

/** Given the number of consecutive announce-only continues already sent for this task, decide whether to continue or end done with a note. */
export function decideAnnounceOnly(priorContinues: number): AnnounceDecision {
  const count = priorContinues + 1;
  if (count <= MAX_ANNOUNCE_CONTINUES) {
    return { action: "continue", count, message: ANNOUNCE_CONTINUE_MESSAGE };
  }
  return { action: "done_with_note", note: ANNOUNCE_DONE_NOTE };
}
