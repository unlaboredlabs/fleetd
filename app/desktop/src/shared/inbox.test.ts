import { expect, test } from "vitest";
import { asksBack, inboxCount, inboxDated, inboxHeld, inboxList, inboxNext, inboxStep, type InboxLike } from "./inbox";

const item = (id: string, at: string, more: Partial<InboxLike> = {}): InboxLike => ({ id, kind: "question", at, state: "waiting", ...more });
const ids = (items: readonly InboxLike[]) => items.map((i) => i.id).join(" ");

const all = [
  item("old", "2026-12-21T09:00:00Z"),
  item("mid", "2026-12-28T10:00:00Z"),
  item("new", "2026-12-28T11:00:00Z"),
  item("bad", "2026-12-28T08:00:00Z", { kind: "failure" }),
  item("sent", "2026-12-28T12:00:00Z", { state: "answered" }),
  item("held", "2026-12-28T10:30:00Z", { state: "held" }),
];

test("failures come first, then the newest; what was sent is gone and what can be undone stays", () => {
  expect(ids(inboxList(all))).toBe("bad new held mid old");
  expect(inboxCount(all)).toBe(4);
});

test("the next one is a failure if one waits, else the one after, and from the top again past the end", () => {
  const list = inboxList(all);
  expect(inboxNext(list, "mid")?.id).toBe("bad");
  const calm = list.filter((i) => i.id !== "bad");
  expect(inboxNext(calm, "new")?.id).toBe("mid");
  expect(inboxNext(calm, "old")?.id).toBe("new");
  expect(inboxNext([item("one", "2026-12-28T10:00:00Z", { state: "held" })], "one")).toBeUndefined();
});

test("arrow keys stop at the ends", () => {
  const list = inboxList(all);
  expect(inboxStep(list, "bad", -1)?.id).toBe("bad");
  expect(inboxStep(list, "bad", 1)?.id).toBe("new");
  expect(inboxStep(list, "old", 1)?.id).toBe("old");
});

test("under the pointer nothing comes, leaves or changes place", () => {
  const shown = inboxList(all);
  const now = [item("newest", "2026-12-28T13:00:00Z"), item("mid", "2026-12-28T10:00:00Z", { state: "answered" })];
  const held = inboxHeld(shown, now);
  expect(ids(held)).toBe(ids(shown));
  expect(held.find((i) => i.id === "mid")?.state).toBe("answered");
});

test("a question back isn't an answer, and only an older day is dated", () => {
  expect([asksBack("Which one is cheaper? "), asksBack("Yes, both")]).toEqual([true, false]);
  const now = new Date(2026, 11, 28, 0, 5);
  expect([inboxDated(new Date(2026, 11, 28, 0, 1).toISOString(), now), inboxDated(new Date(2026, 11, 27, 23, 59).toISOString(), now), inboxDated("", now)]).toEqual([false, true, false]);
});
