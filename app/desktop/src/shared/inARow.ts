// Whether a text says a search's words one after the other, as they were typed: such a find goes before one that only
// holds the words apart. The hub orders its own answer so too; the apps join it with what else they show. Compared as
// the search does (fleetd's chat/find_rules.ts): letters and numbers only, in any case, accents dropped.

const wordsOf = (s: string): readonly string[] =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/** `typed`'s words in a row in one of `texts`, the last of them maybe unfinished. False for one word: every find holds it. */
export const inARow = (typed: string, texts: readonly (string | undefined)[]): boolean => {
  const words = wordsOf(typed);
  if (words.length < 2) return false;
  const row = ` ${words.join(" ")}`;
  return texts.some((text) => text !== undefined && ` ${wordsOf(text).join(" ")}`.includes(row));
};
