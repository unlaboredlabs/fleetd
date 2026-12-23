// Finding a connection, or something to connect, by typing: what has a word starting with each word typed; failing
// that, what has the letters anywhere. Results keep the list's order.

export interface Findable {
  /** What it is found by: its name, whose account it is, what it covers. */
  readonly words: ReadonlyArray<string | undefined>;
}

const parts = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w !== "");

export function found<T extends Findable>(items: ReadonlyArray<T>, query: string): ReadonlyArray<T> {
  const typed = parts(query);
  if (typed.length === 0) return items;
  const texts = items.map((i) => i.words.filter((w) => w !== undefined).join(" ").toLowerCase());
  const starts = items.filter((_, i) => {
    // An address's ending is no word of it: "co" is Confluence, not everyone at example.com.
    const has = parts((texts[i] ?? "").replace(/\.[a-z]{2,}(?=\s|$)/gu, ""));
    return typed.every((t) => has.some((w) => w.startsWith(t)));
  });
  return starts.length > 0 ? starts : items.filter((_, i) => typed.every((t) => texts[i]?.includes(t) === true));
}

/** The row or tile the arrow keys go to from `from`: the nearest one up or down, by where it is on screen. */
export function nextAt(root: HTMLElement, from: Element, down: boolean): HTMLElement | null {
  const at = from.getBoundingClientRect();
  let best: { el: HTMLElement; far: number } | null = null;
  for (const el of root.querySelectorAll<HTMLElement>("[data-act='open'], [data-act='add']")) {
    const box = (el.closest("li") ?? el).getBoundingClientRect();
    const dy = down ? box.top - at.bottom : at.top - box.bottom;
    if (el === from || dy < -4) continue;
    const far = dy * 10 + Math.abs(box.left - at.left);
    if (best === null || far < best.far) best = { el, far };
  }
  return best?.el ?? null;
}
