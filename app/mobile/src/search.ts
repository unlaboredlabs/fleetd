// Search, as chat apps': the chats whose name matches, then the messages that say it, newest first, each with the
// words around the match. It runs over what the phone holds, so it answers at once: each chat's newest page (read when
// search opens, session.ts) and whatever was opened. The hub's own search adds the rest (found.ts). Pure, so it is
// unit-tested.
import type { ChatMessage } from "./desktop";
import { previewText } from "./markdown";
import type { Key } from "./store";

/** Places in a text, each [start, end). */
export type Marks = readonly (readonly [number, number])[];

export interface MessageHit {
  readonly key: Key;
  readonly messageId: string;
  readonly seq: number;
  readonly at: string;
  readonly author: ChatMessage["author"];
  /** The message's words around the match, on one line. */
  readonly snippet: string;
  /** Where the matches are in the snippet. */
  readonly marks: Marks;
  /** Who wrote it, when that isn't the bot; "You" for a person's when left out. */
  readonly who?: string | undefined;
}

/** Words before the match a snippet keeps, so the match shows near the start of a one-line preview. */
const LEAD = 24;
export const MAX_HITS = 60;

const fold = (s: string): string => s.toLowerCase();

/** The query's words as typed, trimmed; empty when there is nothing to look for. */
export const queryOf = (typed: string): string => typed.trim().replace(/\s+/gu, " ");

export const matchesName = (name: string, query: string): boolean => query !== "" && fold(name).includes(fold(query));

/**
 * Exact subsequence check used before running previewText/parseMarkdown on a message without a fleetd-block fence:
 * previewText only strips markdown syntax and collapses/inserts spaces and commas, so every other character of `needle`
 * must appear in `raw` in order. Using indexOf per character avoids regexes, allocations, and thrashing markdown's LRU.
 */
const couldMatch = (raw: string, needle: string): boolean => {
  if (raw.includes(needle)) return true;
  let pos = 0;
  for (let i = 0; i < needle.length; i++) {
    const ch = needle.charCodeAt(i);
    if (ch === 32 || ch === 44) continue; // space or comma may be inserted by previewText
    pos = raw.indexOf(needle[i]!, pos);
    if (pos < 0) return false;
    pos += 1;
  }
  return true;
};

interface CachedPlain {
  readonly plain: string;
  readonly folded: string;
}

const plainCache = new WeakMap<ChatMessage, CachedPlain>();
const rawFoldCache = new WeakMap<ChatMessage, string>();

const rawFoldOf = (m: ChatMessage): string => {
  let cached = rawFoldCache.get(m);
  if (cached === undefined) {
    cached = fold(m.text);
    rawFoldCache.set(m, cached);
  }
  return cached;
};

const plainOf = (m: ChatMessage, blocks: boolean): CachedPlain => {
  const cached = plainCache.get(m);
  if (cached !== undefined) return cached;
  const plain = previewText(m.text, { blocks });
  const entry: CachedPlain = { plain, folded: fold(plain) };
  plainCache.set(m, entry);
  return entry;
};

const cutSnippet = (plain: string, folded: string, needle: string, queryLen: number): { snippet: string; marks: Marks } | undefined => {
  const at = folded.indexOf(needle);
  if (at < 0) return undefined;
  const cut = at > LEAD ? plain.lastIndexOf(" ", at - LEAD) + 1 || at - LEAD : 0;
  const lead = cut > 0 ? "…" : "";
  const snippet = lead + plain.slice(cut);
  const start = at - cut + lead.length;
  return { snippet, marks: [[start, start + queryLen]] };
};

/**
 * A message's words around `query`, or undefined when it doesn't say it. `blocks`: a lead's or agent's words, whose
 * fleetd-block fences never show as their JSON; a person's are the code they wrote.
 */
export const snippetOf = (text: string, query: string, blocks: boolean): { snippet: string; marks: Marks } | undefined => {
  if (query === "") return undefined;
  const needle = fold(query);
  if (!blocks || !text.includes("fleetd-block")) {
    if (!couldMatch(fold(text), needle)) return undefined;
  }
  const plain = previewText(text, { blocks });
  return cutSnippet(plain, fold(plain), needle, query.length);
};

/** Insert `hit` into a newest-first array capped at MAX_HITS; returns the updated cutoff timestamp when full. */
const insertHit = (hits: MessageHit[], hit: MessageHit): string | undefined => {
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (hits[mid]!.at >= hit.at) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= MAX_HITS) return hits[MAX_HITS - 1]!.at;
  hits.splice(lo, 0, hit);
  if (hits.length > MAX_HITS) hits.length = MAX_HITS;
  return hits.length === MAX_HITS ? hits[MAX_HITS - 1]!.at : undefined;
};

/** Every held message that says `query`, newest first, each once. */
export const searchMessages = (sources: Readonly<Record<Key, readonly ChatMessage[]>>, query: string): readonly MessageHit[] => {
  if (query === "") return [];
  const needle = fold(query);
  const queryLen = query.length;
  // Order chats by their newest message first so the top-MAX_HITS cutoff tightens immediately and skips older
  // messages without calling rawFoldOf/plainOf (critical for short 1–2 char queries across thousands of messages).
  const chats: { key: Key; messages: readonly ChatMessage[]; newest: string }[] = [];
  for (const key in sources) {
    const messages = sources[key];
    if (messages === undefined || messages.length === 0) continue;
    let newest = messages[messages.length - 1]!.createdAt;
    const first = messages[0]!.createdAt;
    if (first > newest) newest = first;
    chats.push({ key, messages, newest });
  }
  chats.sort((a, b) => (b.newest > a.newest ? 1 : b.newest < a.newest ? -1 : 0));
  const seen = new Set<string>();
  const hits: MessageHit[] = [];
  let cutoffAt: string | undefined;
  for (let c = 0; c < chats.length; c++) {
    const { key, messages } = chats[c]!;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (cutoffAt !== undefined && m.createdAt <= cutoffAt) continue;
      if (m.state === "streaming" || seen.has(m.messageId)) continue;
      seen.add(m.messageId);
      const blocks = m.author !== "human";
      const cached = plainCache.get(m);
      let entry: CachedPlain;
      if (cached !== undefined) {
        entry = cached;
      } else {
        if ((!blocks || !m.text.includes("fleetd-block")) && !couldMatch(rawFoldOf(m), needle)) continue;
        entry = plainOf(m, blocks);
      }
      const found = cutSnippet(entry.plain, entry.folded, needle, queryLen);
      if (found !== undefined) {
        cutoffAt = insertHit(hits, { key, messageId: m.messageId, seq: m.seq, at: m.createdAt, author: m.author, ...found });
      }
    }
  }
  return hits;
};
