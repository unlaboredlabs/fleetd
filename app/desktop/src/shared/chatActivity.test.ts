import { expect, it } from "vitest";
import { activeTransientStatus, keptStop, noticeStatusOf } from "./chatActivity";

it("doesn't show a status beside the line the chat keeps with the same words", () => {
  const label = "The lead kept stalling on devbox.";
  const status = noticeStatusOf({ label, tone: "danger", at: "2026-12-24T10:00:00.000Z" });
  const shown = (messages: Parameters<typeof keptStop>[0]) => activeTransientStatus(status, { nowMs: Date.parse("2026-12-24T10:00:01.000Z"), kept: keptStop(messages) });
  // An app that hasn't loaded the chat yet, or an older hub, still says it.
  expect([shown(undefined)?.label, shown([{ text: label }])?.label, shown([{ text: "Max stopped it.", stop: true }])?.label]).toEqual([label, label, label]);
  expect(shown([{ text: "Max stopped it.", stop: true }, { text: label, stop: true }, { text: "Hi" }])).toBeUndefined();
});
