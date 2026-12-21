import { expect, it } from "vitest";
import { visibleColumns } from "./grid";

it("keeps partially visible columns at their original offsets across a wide, uneven sheet", () => {
  const widths = Array.from({ length: 500 }, (_, index) => (index % 2 === 0 ? 360 : 64));
  const width = 750;
  const total = widths.reduce((sum, size) => sum + size, 0);
  for (const left of [0, 360, 29_950, total - width]) {
    const { offset, columns } = visibleColumns(widths, left, width);
    expect(columns.length).toBeLessThan(20);
    let start = 0;
    for (const [index, size] of widths.entries()) {
      if (start + size > left && start < left + width) {
        expect(columns).toContainEqual({ index, size });
        const before = columns.filter((column) => column.index < index);
        expect(before.reduce((sum, column) => sum + column.size, offset)).toBe(start);
      }
      start += size;
    }
  }
});
