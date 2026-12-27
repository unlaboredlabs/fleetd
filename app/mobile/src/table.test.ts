import { expect, test } from "vitest";
import { columnWidths, measuredOf, roomNow, type Sizes } from "./table";

test("a table is laid out once every column and its room are reported", () => {
  const sizes: Sizes = { natural: [40], head: [30, 25], word: [38, 60], room: 366 };
  expect(measuredOf(sizes, [false, false])).toBeUndefined();
  sizes.natural[1] = 300;
  expect(measuredOf(sizes, [false, true])).toEqual({
    columns: [
      { natural: 40, word: 38, numeric: false },
      { natural: 300, word: 60, numeric: true },
    ],
    room: 366,
  });
});

const GAP = 12;
const stock = [
  { natural: 315, word: 62, numeric: false },
  { natural: 77, word: 77, numeric: true },
  { natural: 50, word: 50, numeric: true },
];
const drawn = (room: number) => columnWidths(stock, room, GAP).widths.reduce((a, b) => a + b, 2 * GAP);

// Turning an unfolded iPhone Duo puts the list beside the chat, and a table's card was measured 465 points wide on its
// way to 405: its last column was cut off, without scrolling. A bubble's 261 took a report's 353 the same way.
test("a table drawn in more room than its container has is laid out again in what it has", () => {
  for (const [first, then] of [[465, 405], [353, 261]] as const) {
    expect(drawn(first)).toBeGreaterThan(then);
    const room = roomNow(stock, first, then, GAP);
    expect(room).toBe(then);
    expect(drawn(room)).toBeLessThanOrEqual(then);
    // And it stays there.
    expect(roomNow(stock, room, then, GAP)).toBe(room);
  }
});

test("a table drawn in less room than its container has takes all of it", () => {
  expect(columnWidths(stock, 12, GAP).scrolls).toBe(true);
  expect(roomNow(stock, 12, 353, GAP)).toBe(353);
  expect(columnWidths(stock, 353, GAP).scrolls).toBe(false);
});

test("a bubble that hugs a table that fits changes nothing", () => {
  const small = [{ natural: 40, word: 38, numeric: false }, { natural: 60, word: 60, numeric: true }];
  expect(roomNow(small, 261, 112, GAP)).toBe(261);
  expect(roomNow(stock, 353, drawn(353), GAP)).toBe(353);
});
