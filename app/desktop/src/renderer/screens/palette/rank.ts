// Ranking for the palette: a forgiving match by words' starts ("dn" finds "desktop-notify"), plus frecency: what you
// run often and lately rises.

import type { Frecency } from "./frecency";
import { GROUPS, type Command, type Group } from "./registry";

// What you run often and lately, in a module of its own: the palette's state keeps it from the first chat on, and the
// ranking loads with the palette.
export { frecency, noteUse, type Frecency, type Use } from "./frecency";

export interface Match {
  readonly score: number;
  /** Indexes into Array.from(text) of the matched letters, for highlighting. */
  readonly at: readonly number[];
}

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Where `letters` from the `i`th on fall in `hay` after `prev`: each the very next letter, or a later word's first. */
const placesAfter = (letters: readonly string[], i: number, hay: readonly string[], prev: number): readonly number[] | undefined => {
  if (i === letters.length) return [];
  for (let at = prev + 1; (at = hay.indexOf(letters[i] ?? "", at)) >= 0; at++) {
    if (at !== prev + 1 && isWordChar(hay[at - 1])) continue;
    const rest = placesAfter(letters, i + 1, hay, at);
    if (rest !== undefined) return [at, ...rest];
  }
  return undefined;
};

/** The match of `letters` in `hay` with the first of them at `start`; undefined when the rest don't follow. */
const matchFrom = (letters: readonly string[], hay: readonly string[], start: number): Match | undefined => {
  const rest = placesAfter(letters, 1, hay, start);
  if (rest === undefined) return undefined;
  let total = start === 0 ? 10 : 0;
  let prev: number | undefined;
  for (const found of [start, ...rest]) {
    total += 1;
    if (!isWordChar(hay[found - 1])) total += 8;
    if (prev !== undefined && prev + 1 === found) total += 6;
    else if (prev !== undefined) total -= Math.min(found - prev - 1, 6);
    prev = found;
  }
  return { score: total, at: [start, ...rest] };
};

/**
 * Case-insensitive match; higher scores are better. Each letter follows the one before it or starts a word: letters
 * picked from the middles of words find anything ("shah" a "Switch to the dark theme"). Consecutive letters, letters at
 * word starts and a match at the very start score, gaps cost. Every place the first letter occurs is tried, so "fleetd"
 * lights up the word in "Prompts for fleetd", not the "f" of "for". Undefined when the text doesn't hold the query.
 */
export const match = (query: string, text: string): Match | undefined => {
  const letters = Array.from(query.toLowerCase()).filter((c) => !/\s/u.test(c));
  if (letters.length === 0) return { score: 0, at: [] };
  const hay = Array.from(text.toLowerCase());
  let best: Match | undefined;
  for (let start = hay.indexOf(letters[0] ?? ""); start >= 0; start = hay.indexOf(letters[0] ?? "", start + 1)) {
    const m = matchFrom(letters, hay, start);
    if (m !== undefined && (best === undefined || m.score > best.score)) best = m;
  }
  return best;
};

export const score = (query: string, text: string): number | undefined => match(query, text)?.score;

const groupOrder = (group: Group): number => GROUPS.indexOf(group);

/**
 * A detail is a sentence, where a subsequence finds nearly anything ("dark" in "Decides whether a research
 * claim's check passed"). It counts, at half weight, only when every typed word starts one of its words.
 */
const detailScore = (query: string, detail: string): number => {
  const words = detail.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.every((t) => words.some((w) => w.startsWith(t)))) return -Infinity;
  return (score(query, detail) ?? -Infinity) / 2;
};

/** A typed match gains at most this much from use, about one consecutive letter: use decides close calls only. */
const MAX_BOOST = 8;
export const boost = (frecency: number): number => Math.min(MAX_BOOST, Math.round(4 * Math.log2(1 + frecency)));

export interface Ranked {
  /** Every bot, the one used last first, when nothing is typed: they head the list. */
  readonly bots: readonly Command[];
  /** The most used of the other items, shown next when nothing is typed. */
  readonly suggested: readonly Command[];
  /** The rest, grouped: each group appears once. */
  readonly matches: readonly Command[];
}

const SUGGESTED = 5;

/**
 * The rows for `query`. With nothing typed: the bots by last use, the most used of the rest, then everything else not
 * `searchOnly`, by group.
 * Typed: by score plus a small boost for use, then each group gathered under its best match, so a group heads the
 * list once.
 */
export const rank = (query: string, items: readonly Command[], frecency: Frecency = new Map(), limit = 60): Ranked => {
  const q = query.trim();
  if (q === "") {
    const bots = items.filter((item) => item.bot !== undefined).sort((a, b) => (b.bot?.usedAt ?? "").localeCompare(a.bot?.usedAt ?? ""));
    const suggested = items
      .filter((item) => item.bot === undefined && (frecency.get(item.id) ?? 0) > 0)
      .sort((a, b) => (frecency.get(b.id) ?? 0) - (frecency.get(a.id) ?? 0))
      .slice(0, SUGGESTED);
    const shown = new Set([...bots, ...suggested].map((item) => item.id));
    const rest = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !item.searchOnly && !shown.has(item.id))
      .sort((a, b) => groupOrder(a.item.group) - groupOrder(b.item.group) || a.index - b.index)
      .map(({ item }) => item);
    return { bots, suggested, matches: rest.slice(0, Math.max(0, limit - suggested.length)) };
  }
  const floor = 2 * Array.from(q).filter((c) => !/\s/u.test(c)).length;
  const scored: { item: Command; score: number; index: number }[] = [];
  items.forEach((item, index) => {
    const best = Math.max(
      score(q, item.title) ?? -Infinity,
      ...(item.keywords ?? []).map((k) => score(q, k) ?? -Infinity),
      detailScore(q, item.detail ?? ""),
    );
    if (best >= floor) scored.push({ item, score: best + boost(frecency.get(item.id) ?? 0), index });
  });
  scored.sort((a, b) => b.score - a.score || groupOrder(a.item.group) - groupOrder(b.item.group) || a.index - b.index);
  const top = scored.slice(0, limit).map((s) => s.item);
  // Gather by group in order of each group's best match; Array.sort is stable, so each group keeps its own order.
  const first = new Map<Group, number>();
  top.forEach((item, i) => {
    if (!first.has(item.group)) first.set(item.group, i);
  });
  return { bots: [], suggested: [], matches: top.sort((a, b) => (first.get(a.group) ?? 0) - (first.get(b.group) ?? 0)) };
};
