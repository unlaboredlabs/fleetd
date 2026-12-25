// When a preview link ends, as its card in the chat and the admins' list say it.
import { expect, it } from "vitest";
import { endText } from "./previewLink";

const now = new Date(2026, 11, 25, 9, 0).getTime();
const at = new Date(2026, 11, 25, 11, 30).toISOString();
const time = new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

it("an agent's link promises its time only as long as its work is open", () => {
  const link = { expiresAt: at, createdBy: { kind: "agent" as const, name: "An agent" } };
  expect(endText(link, true, now)).toBe(`ends ${time}, sooner if its work closes`);
  expect(endText(link, false, now)).toBe(`until ${time}, sooner if its work closes`);
});

it("a person's link lasts its time, whatever closes", () => {
  expect(endText({ expiresAt: at, createdBy: { kind: "person", name: "Alice", personId: "p_1" } }, true, now)).toBe(`ends ${time}`);
});
