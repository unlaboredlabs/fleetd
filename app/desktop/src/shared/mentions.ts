// Pure draft model for `@` mentions in the chat composer: detecting an active `@query` at the caret, adjusting mention
// spans across edits, atomic Backspace on a chip, and splitting draft text into inline segments.

/** At most this many structured mentions on one `chat_send` (matches hub `CHAT_MENTIONS_MAX`). */
export const CHAT_MENTIONS_MAX = 20;

export type MentionTarget =
  | { readonly kind: "bot"; readonly machineId: string; readonly projectId: string; readonly name: string }
  | { readonly kind: "person"; readonly personId: string; readonly name: string };

/** One chosen mention inside the composer's draft text: `[start, end)` covers `@Name` (excluding the trailing space). */
export interface DraftMention {
  readonly start: number;
  readonly end: number;
  readonly target: MentionTarget;
}

export interface MentionToken {
  /** Index of the `@` character in the draft text. */
  readonly start: number;
  /** The characters after `@` up to the caret. */
  readonly query: string;
}

export interface MentionEdit {
  readonly text: string;
  readonly caret: number;
  readonly mentions: readonly DraftMention[];
}

export const mentionKey = (t: MentionTarget): string =>
  t.kind === "bot" ? `bot:${t.machineId}/${t.projectId}` : `person:${t.personId}`;

/** Boundary allowed immediately before `@`: start of string, whitespace, or opening punctuation. */
const BEFORE_AT = /[\s([{"'/]$/u;
/** Word character that would extend a mention token if appended right after its name (`@Shop` -> `@Shoppers`). */
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const MAX_QUERY = 60;

/**
 * The active `@query` the caret is currently typing, or null when not mentioning.
 * Never opens inside a word/email (`a@b`), across a newline, or inside/on an already-chosen mention span.
 */
export function mentionToken(text: string, caret: number, existing: readonly DraftMention[] = []): MentionToken | null {
  const pos = Math.max(0, Math.min(caret, text.length));
  if (existing.some((m) => pos > m.start && pos <= m.end)) return null;
  const before = text.slice(0, pos);
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  if (existing.some((m) => at >= m.start && at < m.end)) return null;
  if (at > 0 && !BEFORE_AT.test(before.slice(0, at))) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_QUERY || /[\r\n]/u.test(query) || query.includes("  ")) return null;
  return { start: at, query };
}

/**
 * Reconciles mention spans after an arbitrary text edit (typing, delete, paste, undo): spans before the edit stay,
 * spans after shift by the length delta, and any span whose `@Name` text or trailing word boundary broke is dropped.
 */
export function reconcileMentions(prevText: string, nextText: string, prevMentions: readonly DraftMention[]): readonly DraftMention[] {
  if (prevMentions.length === 0 || prevText === nextText) return prevMentions;
  let prefix = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) prefix++;

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevText.charCodeAt(prevText.length - 1 - suffix) === nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix++;
  }

  const prevEditEnd = prevText.length - suffix;
  const delta = nextText.length - prevText.length;

  const out: DraftMention[] = [];
  for (const m of prevMentions) {
    let start: number;
    let end: number;
    if (m.end <= prefix) {
      start = m.start;
      end = m.end;
    } else if (m.start >= prevEditEnd) {
      start = m.start + delta;
      end = m.end + delta;
    } else {
      continue;
    }
    const expected = `@${m.target.name}`;
    if (nextText.slice(start, end) !== expected) continue;
    const after = nextText[end];
    if (after !== undefined && WORD_CHAR.test(after)) continue;
    if (start > 0 && !BEFORE_AT.test(nextText.slice(0, start))) continue;
    out.push({ start, end, target: m.target });
  }
  return out;
}

/**
 * Atomic Backspace when a collapsed caret sits right at the end of (or inside) a mention chip: removes the entire
 * `@Name` span and returns the updated edit, or null to let normal Backspace proceed.
 */
export function backspaceMention(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  mentions: readonly DraftMention[],
): MentionEdit | null {
  if (selectionStart !== selectionEnd || mentions.length === 0) return null;
  const hit = mentions.find((m) => selectionStart > m.start && selectionStart <= m.end);
  if (hit === undefined) return null;
  const removed = hit.end - hit.start;
  const nextText = text.slice(0, hit.start) + text.slice(hit.end);
  const nextMentions: DraftMention[] = [];
  for (const m of mentions) {
    if (m === hit) continue;
    if (m.start >= hit.end) nextMentions.push({ ...m, start: m.start - removed, end: m.end - removed });
    else nextMentions.push(m);
  }
  return { text: nextText, caret: hit.start, mentions: nextMentions };
}

export type TextSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "mention"; readonly text: string; readonly mention: DraftMention };

/** Splits composer draft text into plain text and mention spans for the inline chip mirror. */
export function segmentsOf(text: string, mentions: readonly DraftMention[]): TextSegment[] {
  if (mentions.length === 0) return text === "" ? [] : [{ kind: "text", text }];
  const sorted = [...mentions].sort((a, b) => a.start - b.start);
  const out: TextSegment[] = [];
  let cursor = 0;
  for (const m of sorted) {
    if (m.start < cursor || m.end > text.length || m.start >= m.end) continue;
    if (m.start > cursor) out.push({ kind: "text", text: text.slice(cursor, m.start) });
    out.push({ kind: "mention", text: text.slice(m.start, m.end), mention: m });
    cursor = m.end;
  }
  if (cursor < text.length) out.push({ kind: "text", text: text.slice(cursor) });
  return out;
}

/** Deduplicated targets in order of appearance, capped to `CHAT_MENTIONS_MAX`, ready to serialize onto `chat_send`. */
export function uniqueTargets(mentions: readonly DraftMention[]): MentionTarget[] {
  const seen = new Set<string>();
  const out: MentionTarget[] = [];
  for (const m of mentions) {
    const key = mentionKey(m.target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m.target);
    if (out.length >= CHAT_MENTIONS_MAX) break;
  }
  return out;
}

/** Rebuilds `DraftMention[]` spans from a message's text and structured targets (e.g. when editing a failed send). */
export function draftMentionsFrom(text: string, targets: readonly MentionTarget[]): DraftMention[] {
  if (targets.length === 0 || !text.includes("@")) return [];
  const ordered = [...targets].filter((t) => t.name !== "").sort((a, b) => b.name.length - a.name.length);
  const lowerText = text.toLowerCase();
  const out: DraftMention[] = [];
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf("@", i);
    if (at === -1) break;
    if (at > 0 && !BEFORE_AT.test(text.slice(0, at))) {
      i = at + 1;
      continue;
    }
    let matched: { readonly target: MentionTarget; readonly end: number } | undefined;
    for (const target of ordered) {
      const needle = `@${target.name.toLowerCase()}`;
      if (!lowerText.startsWith(needle, at)) continue;
      const end = at + needle.length;
      const after = text[end];
      if (after !== undefined && WORD_CHAR.test(after)) continue;
      matched = { target, end };
      break;
    }
    if (matched === undefined) {
      i = at + 1;
      continue;
    }
    out.push({ start: at, end: matched.end, target: matched.target });
    i = matched.end;
  }
  return out;
}
