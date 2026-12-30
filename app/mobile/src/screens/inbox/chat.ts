// What a chat's bubbles know of the inbox while the person has it on: a bubble that asks is drawn as its card
// (AskCard.tsx), which holds its answer too, so the answer's own message stays out of the thread.
import { createContext } from "react";
import type { ChatItem, ChatMessage } from "../../desktop";
import type { InboxEntry } from "../../inbox";
import { replyOf } from "../../chatView";

export interface InboxThread {
  /** The answers given from an inbox, by the question they answer (askKey). */
  readonly replies: ReadonlyMap<string, ChatMessage>;
  /** What waits or was just answered, the same way. */
  readonly entries: ReadonlyMap<string, InboxEntry>;
  /** On a question's own page: the question, whose words its card below says. Other questions there are plain words, or what was answered. */
  readonly page?: { readonly messageId: string; readonly part: number } | undefined;
}

/** Undefined while the inbox is off: every bubble as it always was. */
export const InboxChat = createContext<InboxThread | undefined>(undefined);

export const askKey = (messageId: string, part: number): string => `${messageId}:${String(part)}`;

const bare = new WeakMap<ChatItem, ChatItem>();
/** An answer with pictures or files keeps them in the thread; its words are in the card. */
const filesOnly = (item: ChatItem): ChatItem => {
  const known = bare.get(item);
  if (known !== undefined) return known;
  const made = { ...item, text: "" };
  bare.set(item, made);
  return made;
};

/** The thread's messages with the inbox on: without the answers its cards say. */
export const withoutAnswers = (items: readonly ChatItem[]): readonly ChatItem[] =>
  items.some((i) => i.message?.inbox === true)
    ? items.flatMap((i) => (i.message?.inbox !== true || i.message.replyTo === undefined ? [i] : (i.message.attachments?.length ?? 0) > 0 ? [filesOnly(i)] : []))
    : items;

export const answersIn = (items: readonly ChatItem[]): ReadonlyMap<string, ChatMessage> => {
  const out = new Map<string, ChatMessage>();
  for (const { message: m } of items) if (m?.inbox === true && m.replyTo !== undefined) out.set(askKey(m.replyTo.messageId, m.replyTo.part), m);
  return out;
};

/** The bubbles that ask among a bot's entries. */
export const askedIn = (entries: readonly InboxEntry[]): ReadonlyMap<string, InboxEntry> =>
  new Map(entries.flatMap((e) => (e.item.kind === "question" && e.item.messageId !== undefined ? [[askKey(e.item.messageId, e.item.part ?? 0), e] as const] : [])));

/** An answer as its card says it: the words without the question they quote, the files, and whose it is when not yours. */
export interface AskAnswer {
  readonly text: string;
  readonly files: number;
  readonly who?: string | undefined;
}
export const answerOf = (m: ChatMessage, me: string | undefined): AskAnswer => ({
  text: (replyOf(m.text)?.body ?? m.text).trim(),
  files: m.attachments?.length ?? 0,
  who: m.person === undefined || m.person.personId === me ? undefined : m.person.name,
});

/** A bubble of words apart from the question it ends with; `rest` is empty when it is all question. */
export const splitAsk = (text: string, question: string): { readonly rest: string; readonly whole: boolean } => {
  const words = text.trimEnd();
  return words.endsWith(question) ? { rest: words.slice(0, words.length - question.length).trimEnd(), whole: false } : { rest: words, whole: true };
};

/** Where what is written on a question's page is kept until it goes: each question's own draft. */
export const askDraft = (key: string, id: string): string => `${key}?ask=${id}`;

/** `was` when it holds the same: what reads it doesn't draw again. */
export const sameMap = <V>(was: ReadonlyMap<string, V> | undefined, now: ReadonlyMap<string, V>): ReadonlyMap<string, V> =>
  was !== undefined && was.size === now.size && [...now].every(([k, v]) => was.get(k) === v) ? was : now;
