// What Resume (usage_resume) says once it has lifted a machine's usage pause, the same on the desktop (chat/Resume.tsx)
// and the phone (WakeRow.tsx). Pure, so the phone's Metro reads it as it is.

/** "Sent “continue” to 3 paused agents.": what usage_resume answered. */
export const resumedWords = (resumed: number): string =>
  resumed === 0 ? "No agent was paused there." : `Sent “continue” to ${String(resumed)} paused ${resumed === 1 ? "agent" : "agents"}.`;

/** After it: an agent whose login is still at its limit parks again, with the real reset. */
export const STILL_LIMITED = "If its Claude login is still at its usage limit, they pause again until the limit resets.";

/**
 * Resume's outcome as one line, where there is no toast (the phone's wake row): "Sent “continue” to 2 paused agents. …",
 * or a refusal in the hub's own words, its fix first.
 */
export const resumeNote = (
  name: string,
  outcome: { readonly ok: true; readonly output: { readonly resumed: number } } | { readonly ok: false; readonly error: { readonly message: string; readonly fix?: string | undefined } },
): string => (outcome.ok ? `${resumedWords(outcome.output.resumed)} ${STILL_LIMITED}` : `Couldn’t resume ${name}: ${outcome.error.fix ?? outcome.error.message}`);
