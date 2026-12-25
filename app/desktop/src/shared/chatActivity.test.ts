import { expect, it } from "vitest";
import { activeTransientStatus, keptStop, noticeStatusOf, pickTransientStatus, stoppedOf } from "./chatActivity";

it("doesn't show a status beside the line the chat keeps with the same words", () => {
  const label = "The lead kept stalling on devbox.";
  const status = noticeStatusOf({ label, tone: "danger", at: "2026-12-24T10:00:00.000Z" });
  const shown = (messages: Parameters<typeof keptStop>[0]) => activeTransientStatus(status, { nowMs: Date.parse("2026-12-24T10:00:01.000Z"), kept: keptStop(messages) });
  // An app that hasn't loaded the chat yet, or an older hub, still says it.
  expect([shown(undefined)?.label, shown([{ text: label }])?.label, shown([{ text: "Max stopped it.", stop: true }])?.label]).toEqual([label, label, label]);
  expect(shown([{ text: "Max stopped it.", stop: true }, { text: label, stop: true }, { text: "Hi" }])).toBeUndefined();
});

it("holds a stop only a person can end until its hub says it is over, whatever is sent or said meanwhile", () => {
  const at = "2026-12-24T10:00:00.000Z";
  const stop = { why: "credit" as const, provider: "Claude", line: "Claude key is out of credit" };
  const notice = { label: "Stopped: Claude key is out of credit.", tone: "danger" as const, at, stop };
  expect(stoppedOf({ waitEndedNotice: notice })).toEqual(stop);
  const newer = { label: "Remembered: ship on Fridays", tone: "warning" as const, kind: "lead" as const, eventMs: Date.parse(at) + 300_000, receivedAtMs: Date.parse(at) + 300_000, seq: 9 };
  const later = { nowMs: Date.parse(at) + 3_600_000, askedMs: Date.parse(at) + 60_000, sending: true };
  expect(activeTransientStatus(pickTransientStatus(newer, notice), later)?.label).toBe(notice.label);
  expect(activeTransientStatus(pickTransientStatus(newer, notice), { ...later, working: true })).toBeUndefined();
  // The live line of a stop that ended says nothing once the hub's state no longer does.
  expect(pickTransientStatus({ ...newer, stop }, undefined)).toBeUndefined();
});
