// Pure prose-matching helper for structured `@Name` mentions inside rendered Markdown bubbles.
// Kept in its own small module so `MarkdownBody` (lazy-loaded) does not pull composer mention logic into the first load.

const BEFORE_AT = /[\s([{"'/]$/u;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

export interface NamedMention {
  readonly name: string;
}

/**
 * Splits a plain-text prose node around `@Name` occurrences that belong to `mentions` (longest name first,
 * respecting boundaries before `@` and after `Name`). Plain `@foo` not in `mentions` is left untouched.
 */
export function splitMentionsInText<T extends NamedMention>(
  text: string,
  mentions: readonly T[],
): Array<string | { readonly mention: T; readonly text: string }> {
  if (mentions.length === 0 || !text.includes("@")) return [text];
  const ordered = [...mentions].filter((m) => m.name !== "").sort((a, b) => b.name.length - a.name.length);
  if (ordered.length === 0) return [text];
  const lowerText = text.toLowerCase();
  const lowered = ordered.map((m) => ({ mention: m, needle: `@${m.name.toLowerCase()}` }));

  const out: Array<string | { readonly mention: T; readonly text: string }> = [];
  let plainStart = 0;
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf("@", i);
    if (at === -1) break;
    if (at > 0 && !BEFORE_AT.test(text.slice(0, at))) {
      i = at + 1;
      continue;
    }
    let matched: { readonly mention: T; readonly end: number } | undefined;
    for (const { mention, needle } of lowered) {
      if (!lowerText.startsWith(needle, at)) continue;
      const end = at + needle.length;
      const after = text[end];
      if (after !== undefined && WORD_CHAR.test(after)) continue;
      matched = { mention, end };
      break;
    }
    if (matched === undefined) {
      i = at + 1;
      continue;
    }
    if (at > plainStart) out.push(text.slice(plainStart, at));
    out.push({ mention: matched.mention, text: text.slice(at, matched.end) });
    plainStart = matched.end;
    i = matched.end;
  }
  if (plainStart === 0) return [text];
  if (plainStart < text.length) out.push(text.slice(plainStart));
  return out;
}
