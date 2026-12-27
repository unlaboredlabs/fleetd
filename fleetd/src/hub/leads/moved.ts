// What a lead and Activity are told when the lead moves to another computer: when a lead's machine is unreachable for
// 2 minutes, removed, or stops taking agents, the lead carries on at the next eligible place from the workspace's copy
// of its conversation (shared/session_copy.ts), fresh repo clones or its synced folder (shared/folder_copy.ts), and
// never moves back. Pure: both the hub and fleetd cloud import these words.

/** Transient status + Activity label recorded when a lead carries on on another computer (no fixed chat message). */
export const LEAD_MOVED_ACTIVITY = "Lead moved to another computer";

/**
 * The line a moved lead's first turn opens with: why it moved and what came with it (without naming machines).
 * `fresh`: its conversation didn't (its model keeps no copy, or none was saved), so the recent chat goes with this.
 */
export function leadMovedPrompt(opts: { noRepo?: boolean; fresh?: boolean } = {}): string {
  if (opts.fresh) {
    const lost = "Your working conversation isn't here: go by the state and the recent chat in this message, and look up anything else before you rely on it.";
    return opts.noRepo
      ? `You moved to another computer, with the bot's folder files as they were last saved. ${lost} Local tools and files outside the bot's folder stayed on the previous computer.`
      : `You moved to another computer, with a fresh clone of the bot's repos. ${lost} Unpushed edits, local tools and files outside the repos stayed on the previous computer.`;
  }
  if (opts.noRepo) {
    return "You moved to another computer, with this conversation and the bot's folder files as they were at the end of your last turn. Local tools and files outside the bot's folder stayed on the previous computer. If the move cut off your last reply, answer the message it was for.";
  }
  return "You moved to another computer, with a fresh clone of the bot's repos and this conversation as it was. Unpushed edits, local tools and files outside the repos stayed on the previous computer. If the move cut off your last reply, answer the message it was for.";
}

/** The line a lead's first turn after it moved opens with (kept for backwards compatibility with earlier cloud code). */
export const movedLine = (_machine?: string) => leadMovedPrompt();

/** @deprecated Moves emit transient Activity (`LEAD_MOVED_ACTIVITY`), not fixed chat lines. */
export const movedChat = (_machine?: string) => LEAD_MOVED_ACTIVITY;

/** @deprecated Plain waiting state is shown by status rows (`No machine is online`), not fixed chat lines. */
export const offlineWaits = (_machine?: string) => "No machine is online. This bot's lead waits for one to come online.";

/** `text` (the first message a moved lead's turn takes) opening with `line`. */
export const withMoved = (line: string, text: string) => `${line}\n\n${text}`;
