// What the chat asks of a bot's hello and of a Simple bot's blocks, apart from its page's lists (simpleBot.ts), which the
// web's first load does without.
import { questionParts } from "./chatQuestions";
import type { ChatMessage } from "./contracts";

/** Only its hello so far: no person wrote, and it asks no more than what to do. The starter questions still fit. */
export const onlyHello = (items: readonly { author: string; text: string; message?: Pick<ChatMessage, "item" | "parts"> | undefined }[]): boolean =>
  !items.some((i) => {
    const asks = i.author === "lead" ? questionParts(i.text, i.message?.parts) : [];
    return i.author === "human" || i.message?.item !== undefined || i.message?.parts?.some((part) => part.block?.kind === "ask") || asks.reduce((n, ask) => n + ask.count, 0) > 1;
  });

export const showBlock = (kind: string, simple?: boolean) => !simple || !["pr", "agent", "checklist", "diff"].includes(kind);
