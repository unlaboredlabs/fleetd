// What is said when a person's own sign-in is removed under their work on fleetd's computers: the hub's own words, kept
// here too, so a change to one is made to both. A module of its own that imports only the settings' names, so whoever
// needs the words gets them whatever order the modules load in.
import type { KnownModelProvider } from "fleetd/contracts";
import type { RunInfo, SessionSummary } from "fleetd/shared/sessions";
import { GROK_SETTINGS } from "../settings_path.ts";

/** What an agent on Antigravity or Codex reads when the sign-in it ran on was removed and it goes on on the workspace's key
 * at its next turn: a new conversation, as at a plan's limit. The hub's `SIGNED_OUT_NOTE`, word for word. */
const SIGNED_OUT_NOTE =
  "The sign-in you ran on was removed, so you go on on the workspace's key in a new conversation: your earlier messages stayed with that sign-in. Your brief and the message you were working on follow. Check your worktree, branch and PR for what you already did, then carry on.";

/** The new conversation's first message after a removed sign-in: the note, the session's first message (`brief`), then
 * the message under way (`current`) when it is another (the hub's `signedOutNote`, with the message the node sends
 * after it). */
export const signedOutPrompt = (brief: string | undefined, current: string | undefined): string =>
  [SIGNED_OUT_NOTE, ...(brief !== undefined ? [brief] : []), ...(current !== undefined && current !== brief ? [current] : [])].join("\n\n---\n\n");

/** The providers whose sign-in a person keeps on fleetd's computers: Claude's beside Google's and ChatGPT's. */
export type SignedOutProvider = KnownModelProvider | "claude";

/** What a session whose person's sign-in is gone says, by provider: what happened, and what brings it back (the
 * node's `SIGNED_OUT_WORDS`; Claude's, in the same words, is of fleetd's computers alone: on a machine the Claude
 * sign-in is the machine's own). */
export const SIGNED_OUT_WORDS: Record<SignedOutProvider, string> = {
  xai: `This agent's Grok sign-in was removed or couldn't be renewed. Sign in again in ${GROK_SETTINGS}, or ask an admin to add an xAI key you can use. The agent will resume automatically.`,
  claude:
    "The Claude sign-in this agent ran on was removed, and the workspace's Anthropic API key isn't one it may go on on here. Sign in with Claude again in Settings › AI & models, or an admin saves the workspace's Anthropic API key and lets members use it: the agent then goes on by itself.",
  google:
    "The Google sign-in this agent ran on was removed, and the workspace's Gemini key isn't one it may go on on here. Sign in with Google again in Settings › AI & models, or an admin saves the workspace's Gemini key and lets members use it: the agent then goes on by itself.",
  openai:
    "The ChatGPT sign-in this agent ran on was removed, and the workspace's OpenAI key isn't one it may go on on here. Sign in with ChatGPT again in Settings › AI & models, or an admin saves the workspace's OpenAI key and lets members use it: the agent then goes on by itself.",
};

/** The failure class of a run whose start ended for it: the hub's `signed_out`, which its recovery waits
 * on. What doesn't know it treats it as any other failure. */
export const SIGNED_OUT_CLASS = "signed_out" as string as NonNullable<RunInfo["failure"]>["class"];

/** SessionSummary.keyFallback with the hub's `why`. */
export type KeyFallback = NonNullable<SessionSummary["keyFallback"]> & { why?: "signed_out" };

/** Each provider's sign-in, as a person reads it (the hub's fallback `PLAN`). */
const SIGNIN: Record<SignedOutProvider, string> = { claude: "Claude", google: "Google", openai: "ChatGPT", xai: "Grok" };

/** The line Usage and the thread show: "Ran on the workspace key: Bob's Google sign-in was removed." (the hub's
 * `keyFallbackText` for `why: "signed_out"`). */
export const signedOutText = (provider: string, name: string): string =>
  `Ran on the workspace key: ${name}'s ${SIGNIN[provider as SignedOutProvider] ?? provider} sign-in was removed.`;
