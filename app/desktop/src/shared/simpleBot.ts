import { questionParts } from "./chatQuestions";
import type { ChatMessage, ProjectSummary } from "./contracts";

export const SIMPLE_DESCRIPTION = "Show requests, tasks and reminders on one page for everyone using this bot.";

/** A Simple bot with no repo: the parts about code (who merges, variables, how many agents) wait until it has one. */
export const withoutCode = (bot: Pick<ProjectSummary, "simpleMode" | "repos"> | undefined): boolean =>
  bot?.simpleMode === true && !(bot.repos ?? []).some((repo) => repo.repoKey !== undefined);

/** Only its hello so far: no person wrote, and it asks no more than what to do. The starter questions still fit. */
export const onlyHello = (items: readonly { author: string; text: string; message?: Pick<ChatMessage, "item" | "parts"> | undefined }[]): boolean =>
  !items.some((i) => {
    const asks = i.author === "lead" ? questionParts(i.text, i.message?.parts) : [];
    return i.author === "human" || i.message?.item !== undefined || i.message?.parts?.some((part) => part.block?.kind === "ask") || asks.reduce((n, ask) => n + ask.count, 0) > 1;
  });

export const showBlock = (kind: string, simple?: boolean) => !simple || !["pr", "agent", "checklist", "diff"].includes(kind);
