// A turn that ends saying the agent waits for something (a benchmark, its tests) while nothing is armed to wake it:
// pure detection and the continue-or-end decision, shared between fleetd and fleetd-cloud, as ./announce.ts is.
//
// Nothing wakes such an agent: its order sits still until someone looks. A Claude agent waits with its Monitor or a
// command it runs in the background; any agent with fleetd's own `monitor` tool or `wait_ci`. An agent that only says
// it waits is told at once that nothing will wake it, and how to wait.

/** How many such turns in a row fleetd continues before it ends the task done with a note. */
export const MAX_UNARMED_WAIT_CONTINUES = 2;

/** What the agent is told when its turn ended saying it waits while nothing is armed. */
export const UNARMED_WAIT_MESSAGE =
  "Your turn ended saying you are waiting, but nothing is armed to wake you: no Monitor, no wait_ci and no command of yours running in the background. Nothing will wake you, so this turn would end your work. If what you wait for is still running, arm a wait now: fleetd's `monitor` tool with a command that exits when the job ends (for example `while kill -0 <pid>; do sleep 5; done; tail -5 <log>`), or `wait_ci` for a CI run or a PR; then end your turn. If it already ended, read its result and carry on. If nothing is left to wait for, reply with your final answer.";

/** The note on the task's result when it ends after MAX_UNARMED_WAIT_CONTINUES such turns. */
export const UNARMED_WAIT_DONE_NOTE = "ended saying it waits, with nothing armed to wake it, after being told twice";

/** How much of the end of the turn's last message is read: the claim is in its last words. */
const TAIL_CHARS = 600;

/** The agent's own wait, in a clause of its words: one that starts "waiting for/on/until" ("Waiting for the benchmark",
 * "…; waiting for both to finish", "I'm still waiting on it"), "I'll wait", or "I'll report back when it finishes". What
 * the work does ("the spinner hides when the upload finishes", "the server keeps running in the background") is not. */
const WAITS =
  /^(?:(?:and|so|now|still|then|currently)\s+)*(?:(?:i(?:'m|’m| am)|we(?:'re|’re| are)|i(?:'ll|’ll| will) be)\s+(?:(?:now|still|currently|just)\s+)*)?waiting\s+(?:for|on|until|till)\b|\b(?:i(?:'ll|’ll| will| am going to|'m going to|’m going to)|let me|we(?:'ll|’ll| will))\s+(?:(?:now|just|then)\s+)?(?:wait\b|(?:report back|check back|follow up|resume|continue|carry on|pick (?:it|this) up)\b[^.!?;\n]{0,80}\b(?:once|when|after|as soon as)\b)/i;

/** A wait on a person, a review, a PR's CI or the merge train, which wake a writer themselves; or no wait at all. */
const NOT_A_JOB =
  /\b(?:not|no longer|nothing|never|no need|don't|do not|without|instead of|stop(?:s|ped)?)\b[^.!?\n]{0,20}\bwait|\b(?:review(?:er|s)?|train|merge[sd]?|lead|answer|reply|replies|approv\w*|person|human|user|sign[- ]?in|PRs?|pull request|CI)\b/i;

/** Whether the end of `text`, a turn's last message, says the agent waits on a job. Only its last paragraph counts,
 * clause by clause: one about a wait on a person, a review, a PR or the merge train, or one denying any wait, doesn't. */
export function claimsWaiting(text: string): boolean {
  const tail = text.trim().slice(-TAIL_CHARS);
  const paragraph = tail.split(/\n\s*\n/).pop() ?? "";
  return paragraph
    .split(/(?<=[.!?;:])\s+|\n+/)
    .map((clause) => clause.replace(/^[\s*_>#`-]+/, ""))
    .some((clause) => WAITS.test(clause) && !NOT_A_JOB.test(clause));
}

export type UnarmedWaitInput = {
  /** The turn's last message, whole or its end. */
  text: string;
  /** Whether the task's workstream/order is already closed. */
  closedOrder: boolean;
  /** Whether the task has an unanswered `ask_lead` question. */
  hasQuestion: boolean;
  /** Whether the task has an armed `wait_ci` or a Monitor (Claude's or fleetd's `monitor`) that may still fire. */
  hasArmedWait: boolean;
  /** Whether a command the agent runs in the background may still be running (thread_view.ts `backgroundRunning`):
   * its end wakes the agent. Undefined when it couldn't be read, which counts as one: never told wrongly. */
  backgroundRunning: boolean | undefined;
};

/** The rule: the turn's last words say it waits on a job, its order is open, it asked nothing, and nothing is armed
 * that would wake it. */
export function isUnarmedWait(input: UnarmedWaitInput): boolean {
  return !input.closedOrder && !input.hasQuestion && !input.hasArmedWait && input.backgroundRunning === false && claimsWaiting(input.text);
}

export type UnarmedWaitDecision = { action: "continue"; count: number; message: string } | { action: "done_with_note"; note: string };

/** Given how many such turns in a row were already continued, continue once more or end done with a note. */
export function decideUnarmedWait(priorContinues: number): UnarmedWaitDecision {
  const count = priorContinues + 1;
  if (count <= MAX_UNARMED_WAIT_CONTINUES) return { action: "continue", count, message: UNARMED_WAIT_MESSAGE };
  return { action: "done_with_note", note: UNARMED_WAIT_DONE_NOTE };
}
