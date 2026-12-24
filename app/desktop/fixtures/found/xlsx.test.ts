import { expect, it } from "vitest";
import { STYLE, workbookOf } from "../kit/xlsx.ts";
import { runsTo, widthsOf } from "../../src/renderer/screens/files/grid.ts";
import { openWorkbook, readSheet, type Sheet } from "../../src/renderer/screens/files/xlsx.ts";

const opened = async (bytes: Uint8Array) => {
  const file = { size: bytes.length, range: (offset: number, length: number) => Promise.resolve(bytes.subarray(offset, offset + length)) };
  const book = await openWorkbook(file);
  return readSheet(file, book, book.sheets[0] as Sheet, 100);
};

const FEES = workbookOf(
  "Fees",
  [
    [{ v: "Autumn clubs: type what each family paid in the yellow box", s: STYLE.title }],
    [{ v: "Family", s: STYLE.heading }, { v: "Notes", s: STYLE.heading }, { v: "Paid", s: STYLE.heading }, { v: "Owes", s: STYLE.heading }],
    ["Okafor", null, { v: null, s: STYLE.box }, { v: 42.5, s: STYLE.owed }],
  ],
  [18, 0, 10],
);

it("keeps a sheet's fills, text colours and bold, an empty box to fill in among them, and leaves white and black plain", async () => {
  const { rows, looks } = await opened(FEES);
  expect(rows[2]).toEqual(["Okafor", "", "", "42.5"]);
  expect(looks[2]?.[2]).toEqual({ fill: "#fff2a8" });
  expect(looks[2]?.[3]).toEqual({ color: "#c00000" });
  // The theme's blue a quarter darker, under white bold.
  expect(looks[1]?.[0]).toEqual({ fill: "#335693", color: "#ffffff", bold: true });
  expect(looks[0]?.[0]).toEqual({ bold: true });
  expect(looks[2]?.[0]).toBeUndefined();
});

it("takes the columns' widths from the file, and from their text where it sets none", async () => {
  const { rows, widths } = await opened(FEES);
  expect(widths).toEqual([131, 0, 75]);
  const drawn = widthsOf(rows, 4, widths);
  expect(drawn.slice(0, 3)).toEqual([131, 0, 75]);
  expect(drawn[3]).toBe(64);
  // The title makes no column wide: it runs on over the empty cells beside it, and a name stops at its own.
  expect(widthsOf(rows, 4)[0]).toBe(64);
  expect(runsTo(rows[0] as string[], 0, drawn)).toBe(3);
  expect(runsTo(rows[2] as string[], 0, drawn)).toBe(0);
});
