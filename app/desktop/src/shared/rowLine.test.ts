import { expect, it } from "vitest";
import { blockOf, lineWords, rowLine, waitsOnYou, type Asked, type WaitsIn } from "./rowLine";

type Request = Asked & { readonly kind: "secret" | "approval" };
const nothing: WaitsIn<Request> = { needsYou: false, requests: [], admin: true };
const kindOf = (i: Partial<WaitsIn<Request>>) => waitsOnYou({ ...nothing, ...i })?.kind;
const site = { name: "Shop" };

it("puts what is most pressing first, and lights nothing when nothing waits", () => {
  // Each cause with all that come after it.
  const all: Partial<WaitsIn<Request>>[] = [
    { stopped: "Claude key is out of credit", needsYou: true },
    { requests: [{ kind: "secret", secureInput: { label: "Key", site } }, { kind: "approval" }] },
    { requests: [{ kind: "approval" }] },
    { needsYou: true },
    { toMerge: 1 },
    { block: { why: "devbox is offline", fix: "open_machine" } },
  ];
  expect(all.map((_, i) => kindOf(Object.assign({}, ...all.slice(i).toReversed()) as Partial<WaitsIn<Request>>))).toEqual(["stopped", "secret", "approve", "reply", "merge", "blocked"]);
  expect(kindOf({})).toBeUndefined();
  expect(kindOf({ toMerge: 0 })).toBeUndefined();
});

it("counts only what this person can act on", () => {
  // Stopped, and somebody else ends it.
  expect(kindOf({ stopped: "Claude key is out of credit" })).toBeUndefined();
  // Questions put away here; a card and a change to merge are not questions.
  expect(kindOf({ needsYou: true, hidden: true })).toBeUndefined();
  expect(kindOf({ needsYou: true, hidden: true, toMerge: 1 })).toBe("merge");
  expect(kindOf({ needsYou: true, hidden: true, requests: [{ kind: "approval" }] })).toBe("approve");
  // Not read yet what it is.
  expect(kindOf({ needsYou: true, requests: undefined })).toBe("unknown");
  const block = (fix: string | undefined, admin: boolean) => kindOf({ block: { why: "Why", fix }, admin });
  for (const fix of ["open_machine", "switch_on_model", "billing"]) expect([block(fix, true), block(fix, false)], fix).toEqual(["blocked", undefined]);
  // A usage limit or pause ends by itself.
  expect([block("resume", true), block(undefined, true)]).toEqual([undefined, undefined]);
});

it("reads a block off Status, also behind a question, and none while no model is connected", () => {
  expect(blockOf({ state: "blocked", blockedReason: "devbox is offline", blockedFix: "open_machine" })).toEqual({ why: "devbox is offline", fix: "open_machine" });
  expect(blockOf({ state: "needs_you", blockedReason: "devbox is offline", blockedFix: "open_machine" })).toEqual({ why: "devbox is offline", fix: "open_machine" });
  expect(blockOf({ state: "blocked", blockedReason: "Weekly limit reached" })).toEqual({ why: "Weekly limit reached", fix: undefined });
  expect(blockOf({ state: "blocked", blockedReason: "No model is connected", blockedFix: "connect_model" })).toBeUndefined();
  expect(blockOf({ state: "working" })).toBeUndefined();
});

it("says a block in the row whoever can fix it, under what waits on you", () => {
  const block = { why: "Weekly limit reached" };
  const plain = rowLine({ block, leadWorking: true, newest: "Hello" });
  expect([lineWords(plain), plain.tone]).toEqual(["Blocked: Weekly limit reached", undefined]);
  expect(lineWords(rowLine({ block, waiting: { kind: "merge", count: 1 }, leadWorking: false, newest: "Hello" }))).toBe("A change to merge");
});
