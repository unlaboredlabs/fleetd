import { describe, expect, it } from "vitest";
import { benignError } from "./benignError";

describe("a benign window error", () => {
  it("is Chromium's ResizeObserver notice, which carries no error", () => {
    expect(benignError({ error: null, message: "ResizeObserver loop completed with undelivered notifications." })).toBe(true);
    expect(benignError({ error: undefined, message: "ResizeObserver loop limit exceeded" })).toBe(true);
  });

  it("is never a real error, whatever its message says", () => {
    expect(benignError({ error: new Error("ResizeObserver loop completed with undelivered notifications."), message: "ResizeObserver loop completed with undelivered notifications." })).toBe(false);
    expect(benignError({ error: null, message: "Script error." })).toBe(false);
    expect(benignError({ error: new TypeError("x is undefined"), message: "Uncaught TypeError: x is undefined" })).toBe(false);
  });
});
