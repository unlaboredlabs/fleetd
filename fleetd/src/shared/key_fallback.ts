// What an agent on Antigravity or Codex reads when its person's plan hit its usage limit and it goes on on the workspace's
// key (SessionLaunch.keyFallback): their conversations stay with the plan's sign-in, so the turn goes again in a new
// conversation, told why, with its brief and the message it was working on. The node's sessions and fleetd cloud's
// hosted runner both send this.

export const KEY_FALLBACK_NOTE =
  "Your plan hit its usage limit, so you go on on the workspace's key in a new conversation: your earlier messages stayed with the plan. Your brief and the message you were working on follow. Check your worktree, branch and PR for what you already did, then carry on.";

/** The new conversation's first message: the note, the session's first message (`brief`), then the run's own
 * (`current`) when it is another. */
export const keyFallbackPrompt = (brief: string | undefined, current: string | undefined): string =>
  [KEY_FALLBACK_NOTE, ...(brief !== undefined ? [brief] : []), ...(current !== undefined && current !== brief ? [current] : [])].join("\n\n---\n\n");

/** What an agent on Antigravity or Codex reads when the sign-in it ran on was removed and it goes on on the workspace's key
 * at its next turn: a new conversation, as at a plan's limit. */
export const SIGNED_OUT_NOTE =
  "The sign-in you ran on was removed, so you go on on the workspace's key in a new conversation: your earlier messages stayed with that sign-in. Your brief and the message you were working on follow. Check your worktree, branch and PR for what you already did, then carry on.";

/** The new conversation's first message after a removed sign-in: the note, then the session's first message. The
 * message under way follows it in the same send. */
export const signedOutNote = (brief: string | undefined): string => [SIGNED_OUT_NOTE, ...(brief !== undefined ? [brief] : [])].join("\n\n---\n\n");

/** What an agent on Antigravity or Codex reads when its next turn runs on another account than its conversation did
 * (`send.modelAccount`: someone else asked for it): a new conversation on that account, as at a plan's limit. */
export const ACCOUNT_MOVED_NOTE =
  "This turn runs on the account of the person who asked for it, so you go on in a new conversation: your earlier messages stayed with the account you ran on. Your brief and the message you are to answer follow. Check your bot's chat, orders, worktree, branch and PR for what you already did, then carry on.";

/** The new conversation's first message after an account move: the note, then the session's first message. The
 * message under way follows it in the same send. */
export const accountMovedNote = (brief: string | undefined): string => [ACCOUNT_MOVED_NOTE, ...(brief !== undefined ? [brief] : [])].join("\n\n---\n\n");
