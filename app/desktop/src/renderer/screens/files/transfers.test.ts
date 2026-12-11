// What a file card says while its file comes: how much of how much, in the unit of its size, said once.
import { expect, it } from "vitest";
import { transferShare, transferWords, type Transfer } from "./transfers";

const t = (done: number | undefined, total: number): Transfer => ({ id: "x", what: "save", done, total });
const MB = 1_048_576;

it("says the bytes come of the file's size", () => {
  expect(transferWords(t(undefined, 0), 20 * MB)).toBeUndefined();
  expect(transferWords(t(4.1 * MB, 20.3 * MB), 20.3 * MB)).toBe("4.1 of 20.3 MB");
  expect(transferWords(t(20.3 * MB, 20.3 * MB), 20.3 * MB)).toBe("20.3 of 20.3 MB");
  expect(transferWords(t(0, 20.3 * MB), 20.3 * MB)).toBe("0.0 of 20.3 MB");
  expect(transferWords(t(100 * 1024, 300 * 1024), 300 * 1024)).toBe("100 of 300 KB");
});

it("counts a file sent in pieces against the size the card knows, else as a percent", () => {
  expect(transferWords(t(0.5, 1), 20 * MB)).toBe("10.0 of 20.0 MB");
  expect(transferWords(t(0.25, 1), undefined)).toBe("25%");
  expect(transferShare(t(0.25, 1))).toBe(0.25);
  expect(transferShare(t(5, 20))).toBe(0.25);
  expect(transferShare(t(undefined, 20))).toBe(0);
});
