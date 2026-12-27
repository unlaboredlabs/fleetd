import { expect, test } from "vitest";
import { takeSizes, type Sizes } from "./table";

const full = (room: number): Sizes => ({ natural: [40, 300], head: [30, 25], word: [38, 60], room });

test("a table is laid out once every column and its room are reported", () => {
  const sizes: Sizes = { natural: [40], head: [30, 25], word: [38, 60], room: 366 };
  expect(takeSizes(sizes, [false, false])).toBeUndefined();
  sizes.natural[1] = 300;
  expect(takeSizes(sizes, [false, true])).toEqual({
    columns: [
      { natural: 40, word: 38, numeric: false },
      { natural: 300, word: 60, numeric: true },
    ],
    room: 366,
  });
});

// Beside another app on the iPhone Duo, a table drawn at the full window's 366 points kept that room for the half
// window's 261: its cells ran out past its bubble.
test("a table whose pane changes width is laid out in the room it has then, never the one before", () => {
  const sizes = full(366);
  expect(takeSizes(sizes, [false, false])?.room).toBe(366);
  // The pane is narrower now, and the new measuring rows have reported nothing yet.
  expect(takeSizes(sizes, [false, false])).toBeUndefined();
  Object.assign(sizes, full(261));
  expect(takeSizes(sizes, [false, false])?.room).toBe(261);
});
