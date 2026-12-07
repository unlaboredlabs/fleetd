import { expect, test } from "bun:test";
import { readVerdict } from "../src/hub/reviews/verdict_input.ts";


test("a review's verdict is checked as the contract says", () => {
  expect(readVerdict({ blocking: 0, nonBlocking: 2, summary: "ok", taskId: "T4" })).toEqual({ blocking: 0, nonBlocking: 2, summary: "ok", taskId: "T4" });
  expect(() => readVerdict({ blocking: -1, nonBlocking: 0, summary: "x" })).toThrow("blocking: expected a count");
  expect(() => readVerdict({ blocking: 0, nonBlocking: 0, summary: "" })).toThrow("summary");
  expect(() => readVerdict({ blocking: 0, nonBlocking: 0, summary: "x", prHeadSha: "ABC" })).toThrow("prHeadSha");
});
