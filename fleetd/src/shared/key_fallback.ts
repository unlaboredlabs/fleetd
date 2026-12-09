// What an agent on Antigravity or fx reads when its person's plan hit its usage limit and it goes on on the workspace's
// key (SessionLaunch.keyFallback): their conversations stay with the plan's sign-in, so the turn goes again in a new
// conversation, told why, with its brief and the message it was working on. The node's sessions and fleetd cloud's
// hosted runner both send this.

export const KEY_FALLBACK_NOTE =
  "Your plan hit its usage limit, so you go on on the workspace's key in a new conversation: your earlier messages stayed with the plan. Your brief and the message you were working on follow. Check your worktree, branch and PR for what you already did, then carry on.";

/** The new conversation's first message: the note, the session's first message (`brief`), then the run's own
 * (`current`) when it is another. */
export const keyFallbackPrompt = (brief: string | undefined, current: string | undefined): string =>
  [KEY_FALLBACK_NOTE, ...(brief !== undefined ? [brief] : []), ...(current !== undefined && current !== brief ? [current] : [])].join("\n\n---\n\n");
