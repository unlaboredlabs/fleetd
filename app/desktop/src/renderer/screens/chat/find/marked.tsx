// A line with the words a search found marked, wherever a search shows one.
import type { ReactNode } from "react";

/** A row shows at least this much of its line, whatever the window's width. */
const SHOWS = 32;
/** What is kept before the first word found, when it would fall past that. */
const BEFORE = 16;

/** Where to begin the line so its first mark is in view: at its start, or a word a little before the mark. */
const from = (text: string, [a, b]: readonly [number, number]): number => {
  if (b <= SHOWS) return 0;
  const space = text.indexOf(" ", a - BEFORE);
  return space >= 0 && space < a ? space + 1 : a;
};

/** The line with its marks, on one row that is cut at its end: the first word found is always in view. */
export function marked(text: string, marks: readonly (readonly [number, number])[]): ReactNode[] {
  const out: ReactNode[] = [];
  let i = marks[0] === undefined ? 0 : from(text, marks[0]);
  if (i > 0) out.push("…");
  for (const [a, b] of marks) {
    if (a > i) out.push(text.slice(i, a));
    out.push(<mark key={a}>{text.slice(a, b)}</mark>);
    i = b;
  }
  if (i < text.length) out.push(text.slice(i));
  return out;
}
