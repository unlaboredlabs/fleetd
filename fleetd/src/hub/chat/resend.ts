// A person's message sent again after the lead's turn on it failed before it replied (a model's "ModelError", a key out
// of credit). The person did what the failure line said: "Send your message again". Each resend was a message of its
// own, so the chat stacked the same bubble three times and the lead's session held three copies of one ask; it then
// answered "Already on it… I didn't start a second one" (2026-12-11). Now the chat keeps the one message, and the lead,
// whose session already holds it, reads a line asking it again; while that turn runs, another resend asks nothing.
import type { ChatMessage, ChatSendInput, ProjectChatState } from "../../shared/contracts.ts";
import { oneLine } from "../leads/text.ts";

/** What `send` knows of the chat as a person's message comes in. */
export type Resent = {
  /** The person's last message in the chat, history left out. */
  readonly last: ChatMessage | undefined;
  /** No lead message came after it. */
  readonly unanswered: boolean;
  readonly state: Pick<ProjectChatState, "leadWorking" | "waitEndedNotice">;
  /** The lead was already asked again for `last`, so a working lead is on it. */
  readonly askedAgain: boolean;
};

/**
 * Whether a person's `input` only says their last message again after the lead's turn on it failed: the same words, no
 * files and nothing more (a reply, a mention, a skill, a stop), by the same person, unanswered, and the wait on it ended
 * by a failure (a danger notice, which the chat state keeps only while it is newer than the message and any reply), or
 * the lead is already working on the ask again.
 */
export function isResend(input: ChatSendInput, person: string | undefined, c: Resent): boolean {
  const last = c.last;
  if (last === undefined || last.turnStopped || !c.unanswered || last.author !== "human") return false;
  if (input.text.trim() === "" || input.text.trim() !== last.text.trim()) return false;
  if (input.chips?.length || last.chips?.length) return false;
  if ((input.attachments?.length ?? 0) > 0 || (last.attachments?.length ?? 0) > 0) return false;
  if (input.replyTo !== undefined || (input.mentions?.length ?? 0) > 0 || (input.skills?.length ?? 0) > 0 || input.now === true) return false;
  if (last.replyTo !== undefined || (last.mentions?.length ?? 0) > 0 || last.mentionFrom !== undefined || (last.skills?.length ?? 0) > 0) return false;
  if (last.person?.personId !== person) return false;
  if (c.state.waitEndedNotice?.tone === "danger") return true;
  return c.state.leadWorking && c.askedAgain;
}

/** The lead's line for a resend: its session holds the message already, so it is named, never given a second time. */
export const againLine = (message: ChatMessage): string =>
  `The person sent their message "${oneLine(message.text, 200)}" (${message.messageId}) again: your turn on it failed before you replied, so it has no answer yet. It is the same ask, not a second one: answer it now.`;

/** The lead's line for the turn a person's messages get of their own, after they joined background work whose turn could
 * not act for them (leads/own_turn.ts). Its session holds the messages, and maybe its answer, already. */
export const ownLine = (messages: ChatMessage[]): string =>
  `This turn is ${messages[0]?.person?.name ?? "the person"}'s own, for ${messages.map((m) => `"${oneLine(m.text, 200)}" (${m.messageId})`).join(", ")}, which reached you during background work. Do now what needed their word there. It is the same ask, not a second one: don't repeat what is done or answered already.`;
