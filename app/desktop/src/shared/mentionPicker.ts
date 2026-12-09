// Pure ranking and insertion logic for the `@` mention picker. Kept separate from `mentions.ts` so it loads lazily
// with `MentionPicker`, out of the first chat load.
import { mentionKey, type DraftMention, type MentionEdit, type MentionTarget } from "./mentions";

/** Match rank for `name` against lowercase `q`: 0 full prefix, 1 word prefix, 2 substring, -1 no match. */
const matchRank = (name: string, q: string): number => {
  if (q === "") return 0;
  const lower = name.toLowerCase();
  if (lower.startsWith(q)) return 0;
  const words = lower.split(/[\s._-]+/u);
  if (words.some((w) => w.startsWith(q))) return 1;
  if (lower.includes(q)) return 2;
  return -1;
};

const byRankThenName = <T extends MentionTarget>(a: { item: T; rank: number }, b: { item: T; rank: number }): number =>
  a.rank - b.rank || a.item.name.localeCompare(b.item.name, undefined, { sensitivity: "base" });

/**
 * Candidates filtered and ordered for `query`: Bots first, then People, each ranked by full-name prefix, word-start
 * prefix, substring, then alphabetical. Deduplicated by target identity.
 */
export function filterMentionables<T extends MentionTarget>(query: string, candidates: readonly T[]): T[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<string>();
  const bots: Array<{ item: T; rank: number }> = [];
  const people: Array<{ item: T; rank: number }> = [];
  for (const item of candidates) {
    const key = mentionKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    const rank = matchRank(item.name, q);
    if (rank === -1) continue;
    (item.kind === "bot" ? bots : people).push({ item, rank });
  }
  bots.sort(byRankThenName);
  people.sort(byRankThenName);
  return [...bots.map((x) => x.item), ...people.map((x) => x.item)];
}

/** Inserts `@Name ` for the token starting at `tokenStart` up to `caret`, updating existing mention spans. */
export function insertMention(
  text: string,
  caret: number,
  tokenStart: number,
  target: MentionTarget,
  existing: readonly DraftMention[],
): MentionEdit {
  const pos = Math.max(tokenStart, Math.min(caret, text.length));
  const rawRest = text.slice(pos);
  const ateSpace = rawRest.startsWith(" ");
  const rest = ateSpace ? rawRest.slice(1) : rawRest;
  const label = `@${target.name}`;
  const put = `${label} `;
  const nextText = text.slice(0, tokenStart) + put + rest;
  const replacedEnd = pos + (ateSpace ? 1 : 0);
  const delta = put.length - (replacedEnd - tokenStart);

  const kept: DraftMention[] = [];
  for (const m of existing) {
    if (m.end <= tokenStart) kept.push(m);
    else if (m.start >= replacedEnd) kept.push({ ...m, start: m.start + delta, end: m.end + delta });
  }
  kept.push({ start: tokenStart, end: tokenStart + label.length, target });
  kept.sort((a, b) => a.start - b.start);
  return { text: nextText, caret: tokenStart + put.length, mentions: kept };
}
