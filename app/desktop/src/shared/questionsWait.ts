// Whether a chat's dot is one that dismissing its questions puts out: what the bot's menu offers that by, on the
// desktop, the web and the phone. On its own, as a menu loads after the first chat.
import { cardOpen } from "./chatUnseen";
import type { ProjectChatState } from "./contracts/contracts";

/** Whether only questions light the chat's dot for this person, so dismissing them puts it out: a stop and an open card end their own way. */
export const questionsWait = (
  chat: Pick<ProjectChatState, "needsYou" | "needsYouFor" | "openItems" | "waitEndedNotice"> | undefined,
  me: string | undefined,
): boolean =>
  chat?.needsYou === true &&
  (chat.needsYouFor === undefined || me === undefined || chat.needsYouFor.includes(me)) &&
  chat.waitEndedNotice?.stop === undefined &&
  !cardOpen(chat, me);
