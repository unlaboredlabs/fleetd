// The rows shown before the hub answers are the ones its answer holds: by its rules, of the messages here.
import { expect, it } from "vitest";
import type { ChatFindInput, ChatMessage } from "../../../../shared/contracts";
import { atHand } from "./atHand";

const projectRef = { machineId: "devbox", projectId: "shop" };
const msg = (seq: number, text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: `m${String(seq)}`,
  projectRef,
  seq,
  author: "lead",
  text,
  attachments: [],
  createdAt: `2026-10-${String(10 + seq)}T10:00:00.000Z`,
  state: "final",
  ...more,
});
const CHAT = [
  msg(1, "The checkout page is live"),
  msg(2, "Can you check the café menu?", { author: "human", person: { personId: "p_1", name: "Ada" } }),
  msg(3, "checkout failed, see https://example.com/log"),
  msg(4, "checking", { state: "streaming" }),
  msg(5, `${"word ".repeat(80)}then the checkout`),
];
const find = (q: Partial<ChatFindInput>, limit = 20) => atHand(CHAT, { projectRef, ...q }, limit);
const ids = (q: Partial<ChatFindInput>, limit?: number) => find(q, limit).map((h) => h.messageId);

it("finds words by their start, whatever their accents and case, newest first", () => {
  expect(ids({ words: "check" })).toEqual(["m5", "m3", "m2", "m1"]);
  expect(ids({ words: "CAFE" })).toEqual(["m2"]);
  expect(ids({ words: "check" }, 2)).toEqual(["m5", "m3"]);
  // Not from a word's middle, and every word must be there.
  expect(ids({ words: "heckout" })).toEqual([]);
  expect(ids({ words: "checkout page" })).toEqual(["m1"]);
  expect(ids({ words: '"page is"' })).toEqual(["m1"]);
  expect(ids({ words: "…" })).toEqual([]);
});

it("keeps the word found in the line shown", () => {
  const [long] = find({ words: "checkout" });
  expect(long?.marks.map(([a, b]) => long.text.slice(a, b))).toEqual(["checkout"]);
});

it("goes by the filters, and leaves the pinned ones to the hub", () => {
  expect(ids({ author: "human" })).toEqual(["m2"]);
  expect(ids({ personId: "p_1", words: "check" })).toEqual(["m2"]);
  expect(ids({ has: ["link"] })).toEqual(["m3"]);
  expect(ids({ words: "checkout", since: "2026-10-11T00:00:00.000Z", until: "2026-10-13T10:00:00.000Z" })).toEqual(["m1"]);
  expect(ids({ words: "checkout", has: ["pinned"] })).toEqual([]);
});
