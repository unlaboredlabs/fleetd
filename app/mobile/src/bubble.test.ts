import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import Yoga, { Align, Edge, MeasureMode, type Node } from "yoga-layout";
import { bubble, bubbleMax, fitWidth, threadLeast, wordsMax } from "./bubble";

const WORDS = "The stock count finished early this morning, and every shelf now matches the warehouse sheet.";
const LETTER = 8;

/** The widths of `text`'s lines in `room` points, as iOS breaks them: between words, and inside one that doesn't fit. */
const lines = (text: string, room: number): number[] => {
  const most = Math.max(1, Math.floor(room / LETTER));
  const out: number[] = [];
  let line = 0;
  for (let { length } of text.split(" ")) {
    if (line > 0 && line + 1 + length <= most) {
      line += 1 + length;
      continue;
    }
    if (line > 0) out.push(line);
    for (; length > most; length -= most) out.push(most);
    line = length;
  }
  return [...out, line].map((n) => n * LETTER);
};

/**
 * The widest line of a reply's words, as its Text reports them, in a chat whose pane is `room` points wide on a screen
 * iOS holds at `screen`: Chat's list and row, Bubble, and the words, laid out by React Native's own layout engine.
 */
const reported = (screen: number, room: number, least: number): number => {
  const box = (parent: Node | undefined, set: (node: Node) => void) => {
    const node = Yoga.Node.create();
    set(node);
    parent?.insertChild(node, parent.getChildCount());
    return node;
  };
  const page = box(undefined, (n) => n.setWidth(screen));
  const list = box(page, (n) => {
    n.setPadding(Edge.Horizontal, bubble.margin);
    n.setMinWidth(least);
  });
  const row = box(list, (n) => {
    n.setAlignItems(Align.FlexStart);
    n.setPadding(Edge.Right, 56);
  });
  const around = box(row, (n) => {
    n.setMaxWidth(bubbleMax(room));
    n.setPadding(Edge.Horizontal, bubble.padX);
  });
  const words = box(around, (n) =>
    n.setMeasureFunc((width, mode) => {
      const at = lines(WORDS, mode === MeasureMode.Undefined ? Infinity : width);
      return { width: Math.max(...at), height: at.length * bubble.lineHeight };
    }),
  );
  page.calculateLayout(undefined, undefined);
  const widest = Math.max(...lines(WORDS, words.getComputedWidth()));
  page.freeRecursive();
  return widest;
};

// The iPhone Duo's half window: 469 points, less the strip its screen keeps out of. From the full window, iOS lays the
// chat out once more beside the list (341 points) in the new window, before it gives it the whole of it.
const ROOM = 385;
const STALE = 469 - 341;

test("a reply measured before iOS resizes its screen keeps the width it draws at after", () => {
  // The app keeps the first report for a pane's width, so it has to be the one at rest.
  const kept = fitWidth([reported(STALE, ROOM, threadLeast(ROOM))], 3);
  expect(kept).toBe(fitWidth([reported(ROOM, ROOM, 0)], 3));
  expect(kept).toBeGreaterThan(wordsMax(ROOM) * 0.8);
  // Without the least width: one letter to a line.
  expect(reported(STALE, ROOM, 0)).toBe(LETTER);
});

test("the least width changes nothing at rest", () => {
  for (const room of [385, 402, 466, 469, 525.3333, 609]) {
    expect(threadLeast(room)).toBeLessThanOrEqual(room);
    expect(reported(room, room, threadLeast(room))).toBe(reported(room, room, 0));
  }
});

test("the chat's thread lays out in its pane's width", () => {
  const chat = readFileSync(path.join(import.meta.dirname, "screens/Chat.tsx"), "utf8");
  expect(chat).toContain("const paneWidth = usePaneWidth();");
  expect(chat).toContain("contentContainerStyle={[styles.list, { minWidth: threadLeast(paneWidth) }]}");
});
