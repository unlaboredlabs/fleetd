// @ mentions in the phone chat: detecting an active `@query` at the caret, filtering bots and teammates who can see
// this bot under Bots and People groups, tracking exact `{ start, end }` mention spans in a draft, converting to/from
// the hub's wire contract (`chat_mentions`, `chat_send`), and splitting a bubble's text into inline mention chip runs.
// Pure, Hermes-safe (no Array.prototype.toSorted), and unit-tested.
import type { ChatMention, ChatMentionInput, ChatMentionsOutput, HubState } from "./desktop";
import { keyOf } from "./projectKey";

/** Feature flag advertised by hubs that serve `chat_mentions` and structured `chat_send.mentions`. */
export const MENTIONS_FEATURE = "chat_mentions";
/** Maximum structured mentions accepted by `chat_send`. */
export const MENTIONS_MAX = 20;

export const mentionsSupported = (hub: HubState): boolean =>
  hub.phase === "live" && hub.features?.includes(MENTIONS_FEATURE) === true;

export type MentionKind = "bot" | "person";

/** Someone who can be mentioned in this chat: another bot in the workspace, or a person who can see this bot. */
export type MentionOption =
  | {
      readonly kind: "bot";
      readonly key: string;
      readonly machineId: string;
      readonly projectId: string;
      readonly label: string;
      readonly subtitle?: string | undefined;
      readonly avatar?: string | undefined;
      readonly avatarColor?: string | undefined;
      readonly avatarShape?: string | undefined;
    }
  | {
      readonly kind: "person";
      readonly key: string;
      readonly personId: string;
      readonly label: string;
      readonly subtitle?: string | undefined;
      readonly avatar?: string | undefined;
    };

/** A chosen mention tracked by its exact `[start, end)` span in the draft text (`@Label`). */
export type DraftMention =
  | { readonly kind: "bot"; readonly machineId: string; readonly projectId: string; readonly label: string; readonly start: number; readonly end: number }
  | { readonly kind: "person"; readonly personId: string; readonly label: string; readonly start: number; readonly end: number };

/** A mention rendered inside a bubble's text. */
export interface BubbleMention {
  readonly kind: MentionKind;
  readonly label: string;
  /** Bot target when `kind === "bot"`, so tapping its chip opens that bot's chat. */
  readonly chatKey?: string | undefined;
  /** True when this mention names the signed-in person (`state.me`). */
  readonly self?: boolean | undefined;
}

/** An active `@query` under the caret in the composer. */
export interface MentionTrigger {
  /** Index of `@` in the draft text. */
  readonly start: number;
  /** Caret offset at the end of the query. */
  readonly end: number;
  readonly query: string;
}

export interface MentionGroups {
  readonly bots: readonly MentionOption[];
  readonly people: readonly MentionOption[];
  readonly all: readonly MentionOption[];
}

export type MentionRun =
  | { readonly t: "text"; readonly text: string }
  | { readonly t: "mention"; readonly text: string; readonly mention: BubbleMention };

/** Stable identity key for a bot or person mention. */
export const mentionKey = (m: Pick<DraftMention, "kind"> & ({ readonly machineId: string; readonly projectId: string } | { readonly personId: string })): string =>
  m.kind === "bot" && "machineId" in m ? `bot:${m.machineId}/${m.projectId}` : `person:${"personId" in m ? m.personId : ""}`;

/** Characters that may precede `@` for it to start a mention (never inside a word or email address). */
const BEFORE_AT = /^[\s([{'"“‘—-]$/u;
/** Characters that may immediately follow a mention's label. */
const AFTER_LABEL = /^[\s.,;:!?)}\]'"”’—-]$/u;

const canStartAt = (text: string, index: number): boolean => index === 0 || BEFORE_AT.test(text[index - 1] ?? "");
const canEndAt = (text: string, index: number): boolean => index >= text.length || AFTER_LABEL.test(text[index] ?? "");

/** Maximum length of a live `@query` before we stop treating it as a picker search. */
const MAX_QUERY = 48;

/** Computes the minimal `[start, oldEnd) -> [start, newEnd)` edit diff between `prevText` and `nextText`. */
export const textDiff = (prevText: string, nextText: string): { readonly start: number; readonly oldEnd: number; readonly newEnd: number } => {
  const minLen = Math.min(prevText.length, nextText.length);
  let start = 0;
  while (start < minLen && prevText[start] === nextText[start]) start += 1;
  let suffix = 0;
  const maxSuffix = minLen - start;
  while (suffix < maxSuffix && prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]) suffix += 1;
  return { start, oldEnd: prevText.length - suffix, newEnd: nextText.length - suffix };
};

/**
 * Computes the caret position immediately after `prevText` changes to `nextText`. Used on `onChangeText` because iOS
 * often fires `onChangeText` before `onSelectionChange`.
 */
export const caretAfterEdit = (prevText: string, nextText: string, prevCaret: number): number => {
  if (prevText === nextText) return Math.min(Math.max(prevCaret, 0), nextText.length);
  return textDiff(prevText, nextText).newEnd;
};

/**
 * Adjusts exact `{ start, end }` mention spans across a text edit (`prevText` -> `nextText`).
 * - A mention completely before the edit stays unchanged.
 * - A mention completely after the edit shifts by `delta`.
 * - A mention whose text was modified inside its `[start, end)` span is pruned (so backspacing `@Shop` drops its chip).
 * - Still verifies the slice equals `@label` so spans never drift out of sync.
 */
export const adjustMentions = (prevText: string, nextText: string, chosen: readonly DraftMention[]): readonly DraftMention[] => {
  if (chosen.length === 0 || prevText === nextText) return chosen;
  const { start, oldEnd, newEnd } = textDiff(prevText, nextText);
  const delta = newEnd - oldEnd;
  const out: DraftMention[] = [];
  for (const m of chosen) {
    let nextStart = m.start;
    let nextEnd = m.end;
    if (oldEnd <= m.start) {
      // Edit strictly before this mention (or insertion right at m.start).
      nextStart += delta;
      nextEnd += delta;
    } else if (start >= m.end) {
      // Edit strictly after this mention (or insertion right at m.end).
    } else {
      // Edit touched inside [m.start, m.end): drop this mention span.
      continue;
    }
    const token = `@${m.label}`;
    if (
      nextStart >= 0 &&
      nextEnd <= nextText.length &&
      nextText.slice(nextStart, nextEnd) === token &&
      canStartAt(nextText, nextStart) &&
      canEndAt(nextText, nextEnd)
    ) {
      out.push({ ...m, start: nextStart, end: nextEnd });
    }
  }
  return out;
};

/**
 * The active `@query` at `caret`, or null when the caret isn't inside an unfinished mention.
 * Ignores `@` inside words/emails (`a@b`) and ignores `@` that belongs to an already-chosen mention span.
 */
export const mentionTrigger = (text: string, caret: number, chosen: readonly DraftMention[] = []): MentionTrigger | null => {
  const pos = Math.min(Math.max(caret, 0), text.length);
  const before = text.slice(0, pos);
  const lineStart = before.lastIndexOf("\n") + 1;
  let at = before.lastIndexOf("@");
  while (at >= lineStart) {
    // If this `@` starts an existing chosen mention span, it's already picked — not a live query.
    if (chosen.some((m) => m.start === at && pos >= m.end)) return null;
    if (canStartAt(text, at)) {
      const query = before.slice(at + 1);
      if (query.length > MAX_QUERY) return null;
      return { start: at, end: pos, query };
    }
    at = before.lastIndexOf("@", at - 1);
  }
  return null;
};

const matchRank = (option: MentionOption, q: string): number => {
  if (q === "") return 0;
  const name = option.label.toLowerCase();
  if (name.startsWith(q)) return 0;
  // Word-boundary prefix match ("Priya Nair" matches "nair").
  const words = name.split(/[\s._/-]+/u);
  if (words.some((w) => w.startsWith(q))) return 1;
  if (name.includes(q)) return 2;
  const sub = option.subtitle?.toLowerCase() ?? "";
  if (sub !== "" && sub.includes(q)) return 3;
  return -1;
};

const sortWithinGroup = (items: readonly MentionOption[], q: string): MentionOption[] => {
  const scored: Array<{ readonly option: MentionOption; readonly rank: number }> = [];
  for (const option of items) {
    const rank = matchRank(option, q);
    if (rank >= 0) scored.push({ option, rank });
  }
  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.option.label.toLowerCase().localeCompare(b.option.label.toLowerCase());
  });
  return scored.map((s) => s.option);
};

/**
 * Mentionables fitting `query`, grouped as Bots first then People, ranked within each group:
 * full-name prefix → word-boundary prefix → substring → subtitle → alphabetical.
 * Uses copies with `.sort()` for Hermes compatibility.
 */
export const groupMentionOptions = (query: string, options: readonly MentionOption[], limit = 12): MentionGroups => {
  const seen = new Set<string>();
  const botsIn: MentionOption[] = [];
  const peopleIn: MentionOption[] = [];
  for (const o of options) {
    if (seen.has(o.key)) continue;
    seen.add(o.key);
    if (o.kind === "bot") botsIn.push(o);
    else peopleIn.push(o);
  }
  const q = query.trim().toLowerCase();
  const bots = sortWithinGroup(botsIn, q);
  const people = sortWithinGroup(peopleIn, q);
  const cappedBots = bots.slice(0, limit);
  const cappedPeople = people.slice(0, Math.max(0, limit - cappedBots.length));
  return { bots: cappedBots, people: cappedPeople, all: [...cappedBots, ...cappedPeople] };
};

/** Replaces the active `@query` with `@Label ` and records its exact `{ start, end }` span in the draft. */
export const insertMention = (
  text: string,
  trigger: MentionTrigger,
  option: MentionOption,
  chosen: readonly DraftMention[],
): { readonly text: string; readonly caret: number; readonly mentions: readonly DraftMention[] } => {
  const token = `@${option.label}`;
  const put = `${token} `;
  const tail = text.slice(trigger.end).replace(/^ /u, "");
  const nextText = text.slice(0, trigger.start) + put + tail;
  const shifted = adjustMentions(text, nextText, chosen);
  const span =
    option.kind === "bot"
      ? ({ kind: "bot", machineId: option.machineId, projectId: option.projectId, label: option.label, start: trigger.start, end: trigger.start + token.length } satisfies DraftMention)
      : ({ kind: "person", personId: option.personId, label: option.label, start: trigger.start, end: trigger.start + token.length } satisfies DraftMention);
  const nextMentions = [...shifted, span].sort((a, b) => a.start - b.start);
  return { text: nextText, caret: trigger.start + put.length, mentions: nextMentions };
};

/** Removes all spans for `key` (a bot or person chip tapped `×`) and cleans up their `@Label` tokens in the text. */
export const removeMention = (
  text: string,
  chosen: readonly DraftMention[],
  key: string,
  onEdit?: (before: string, after: string) => void,
): { readonly text: string; readonly mentions: readonly DraftMention[] } => {
  const targets = [...chosen].filter((m) => mentionKey(m) === key).sort((a, b) => b.start - a.start);
  if (targets.length === 0) return { text, mentions: chosen };
  let out = text;
  let current = chosen;
  for (const t of targets) {
    const before = out.slice(0, t.start);
    const after = out.slice(t.end);
    const next = after.startsWith(" ") ? before + after.slice(1) : before.endsWith(" ") ? before.slice(0, -1) + after : before + after;
    current = adjustMentions(out, next, current.filter((m) => m !== t));
    onEdit?.(out, next);
    out = next;
  }
  return { text: out, mentions: current.filter((m) => mentionKey(m) !== key) };
};

/** Unique chosen mentions in order of appearance (for rendering chips in the composer and sending structured data). */
export const uniqueMentions = (chosen: readonly DraftMention[]): readonly DraftMention[] => {
  const seen = new Set<string>();
  const out: DraftMention[] = [];
  for (const m of chosen) {
    const k = mentionKey(m);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
};

/** Converts a `chat_mentions` hub answer into picker options (bots with icon metadata, people who can see this bot). */
export const mentionOptionsOf = (out: ChatMentionsOutput): MentionOption[] => [
  ...out.bots.map(
    (b): MentionOption => ({
      kind: "bot",
      key: `bot:${b.machineId}/${b.projectId}`,
      machineId: b.machineId,
      projectId: b.projectId,
      label: b.title,
      ...(b.avatar === undefined ? {} : { avatar: b.avatar }),
      ...(b.avatarColor === undefined ? {} : { avatarColor: b.avatarColor }),
      ...(b.avatarShape === undefined ? {} : { avatarShape: b.avatarShape }),
    }),
  ),
  ...out.people.map(
    (p): MentionOption => ({
      kind: "person",
      key: `person:${p.personId}`,
      personId: p.personId,
      label: p.name,
      ...(p.avatar === undefined ? {} : { avatar: p.avatar }),
    }),
  ),
];

/** Unique structured mention inputs for `chat_send`, capped to the hub's limit. */
export const toMentionInputs = (chosen: readonly DraftMention[]): ChatMentionInput[] =>
  uniqueMentions(chosen)
    .slice(0, MENTIONS_MAX)
    .map((m): ChatMentionInput => (m.kind === "bot" ? { kind: "bot", machineId: m.machineId, projectId: m.projectId } : { kind: "person", personId: m.personId }));

/** Optimistic `ChatMention[]` matching what the hub will store, so a sent bubble draws chips immediately. */
export const toOptimisticMentions = (chosen: readonly DraftMention[]): ChatMention[] =>
  uniqueMentions(chosen)
    .slice(0, MENTIONS_MAX)
    .map((m): ChatMention => (m.kind === "bot" ? { kind: "bot", machineId: m.machineId, projectId: m.projectId, title: m.label } : { kind: "person", personId: m.personId, name: m.label }));

/** Structured mentions on a message mapped to bubble chip descriptors. */
export const bubbleMentionsOf = (mentions: readonly ChatMention[] | undefined, me: string | undefined): readonly BubbleMention[] => {
  if (mentions === undefined || mentions.length === 0) return [];
  return mentions.map((m): BubbleMention =>
    m.kind === "bot"
      ? { kind: "bot", label: m.title, chatKey: keyOf(m) }
      : { kind: "person", label: m.name, ...(me !== undefined && m.personId === me ? { self: true } : {}) },
  );
};

/** Whether a message's structured mentions include the signed-in person (`state.me`). */
export const mentionsMe = (mentions: readonly ChatMention[] | undefined, me: string | undefined): boolean =>
  me !== undefined && (mentions?.some((m) => m.kind === "person" && m.personId === me) ?? false);

/** Distinct bots mentioned in a message, in order, for the quiet "Sent to" line under a bubble. */
export const mentionedBotsOf = (mentions: readonly ChatMention[] | undefined): ReadonlyArray<Extract<ChatMention, { kind: "bot" }>> => {
  if (mentions === undefined || mentions.length === 0) return [];
  const seen = new Set<string>();
  const out: Array<Extract<ChatMention, { kind: "bot" }>> = [];
  for (const m of mentions) {
    if (m.kind !== "bot") continue;
    const k = keyOf(m);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
};

/**
 * Splits `text` into plain-text runs and inline mention chip runs for the structured `mentions` on a message.
 * Matches longest labels first so `@Ada Lovelace` wins over `@Ada`.
 */
export const splitMentions = (text: string, mentions: readonly BubbleMention[]): readonly MentionRun[] => {
  if (text === "" || mentions.length === 0) return [{ t: "text", text }];
  const unique = new Map<string, BubbleMention>();
  for (const m of mentions) {
    if (m.label.trim() === "") continue;
    const k = m.label.toLowerCase();
    const prev = unique.get(k);
    if (prev === undefined || (m.self === true && prev.self !== true)) unique.set(k, m);
  }
  if (unique.size === 0) return [{ t: "text", text }];
  const ordered = [...unique.values()].sort((a, b) => b.label.length - a.label.length);
  const lower = text.toLowerCase();
  const runs: MentionRun[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "@" && canStartAt(text, i)) {
      let hit: BubbleMention | undefined;
      for (const m of ordered) {
        const end = i + 1 + m.label.length;
        if (end <= text.length && lower.slice(i + 1, end) === m.label.toLowerCase() && canEndAt(text, end)) {
          hit = m;
          break;
        }
      }
      if (hit !== undefined) {
        if (i > cursor) runs.push({ t: "text", text: text.slice(cursor, i) });
        const end = i + 1 + hit.label.length;
        runs.push({ t: "mention", text: text.slice(i, end), mention: hit });
        cursor = end;
        i = end;
        continue;
      }
    }
    i += 1;
  }
  if (cursor < text.length) runs.push({ t: "text", text: text.slice(cursor) });
  return runs.length === 0 ? [{ t: "text", text }] : runs;
};
