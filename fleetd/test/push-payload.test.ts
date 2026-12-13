import { expect, test } from "bun:test";
import type { HubEvent } from "../src/shared/contracts.ts";
import { noticeOf } from "../src/hub/push/payload.ts";

const ev = (e: Partial<HubEvent> & Pick<HubEvent, "type">): HubEvent => ({ at: "2026-01-02T03:04:05Z", seq: 1, summary: "It happened.", ...e });
const ref = { machineId: "m", projectId: "p" };
const found = { people: ["P1"], quietNow: false, hubUrl: "https://hub.devbox" };

test("an approval collapses per request and is approvable only while open; quiet hours hold all but urgent ones", () => {
  const opened = ev({ type: "request.opened", attention: "loud", summary: "Run it?" });
  const request = { requestId: "Q1", projectRef: ref, state: "open", createdAt: "x", text: "Deploy it.", kind: "gated_run" } as const;
  const gated = { ...request, gated: { argv: ["git", "push"], class: "normal", reason: "r", timeoutSec: 60 } } as never;
  const shape = { kind: "approval", requestId: "Q1" } as const;
  const open = noticeOf(opened, shape, { ...found, request: gated, quietNow: true });
  expect(open?.payload).toMatchObject({ kind: "approval", body: "Deploy it: git push", category: "approve", requestId: "Q1", quiet: true });
  expect(open?.collapse).toMatch(/^[0-9a-f]{16}$/);
  expect(noticeOf(opened, shape, { ...found, request: { ...(gated as object), state: "answered" } as never })?.payload).toMatchObject({ body: "Run it?" });
  expect(noticeOf(opened, shape, { ...found, request: gated, title: "a‮b" })?.payload.category).toBe("review");
  const urgent = noticeOf({ ...opened, attention: "urgent" }, { kind: "alert", sessionId: "S1" }, { ...found, quietNow: true });
  expect(urgent?.payload).toMatchObject({ kind: "alert", urgent: true, sessionId: "S1" });
  expect(urgent?.payload.quiet).toBeUndefined();
  expect(urgent?.collapse).not.toBe(open?.collapse);
});

test("each push goes by one of a phone's three switches", () => {
  const msg = (text: string, reply?: "ask" | "info") => ({ messageId: "M1", author: "lead", state: "final", text, createdAt: "x", parts: reply && [{ start: 0, end: text.length, reply }] }) as never;
  const said = (text: string, reply?: "ask" | "info") => noticeOf(ev({ type: "chat.message" }), { kind: "message", project: ref }, { ...found, message: msg(text, reply) })?.turnsOff;
  expect(said("Which branch should it go on?")).toBe("needsMe");
  expect(said("Two decisions:\n1. Public or private? I’d keep it private.\n2) Ship today? I’d wait.")).toBe("needsMe");
  const update = "What changed?\n\n1. Added the trend chart.\n2. Moved details into the drilldown.";
  expect(said(update)).toBe("needsMe");
  expect(said(update, "info")).toBe("finished");
  expect(said("Send a date.", "ask")).toBe("needsMe");
  expect(said("I fixed the link to /report?period=week.")).toBe("finished");
  expect(said("Done: the fix is merged.")).toBe("finished");
  expect(noticeOf(ev({ type: "workstream.done" }), { kind: "order", project: ref }, found)?.turnsOff).toBe("finished");
  expect(noticeOf(ev({ type: "request.opened", attention: "loud" }), { kind: "approval", requestId: "Q1" }, found)?.turnsOff).toBe("needsMe");
  expect(noticeOf(ev({ type: "machine.offline", attention: "loud" }), { kind: "alert" }, found)?.turnsOff).toBe("machineOffline");
  expect(noticeOf(ev({ type: "usage.limit", attention: "loud" }), { kind: "alert" }, found)?.turnsOff).toBe("machineOffline");
  expect(noticeOf(ev({ type: "browser.session", attention: "loud" }), { kind: "alert", sessionId: "S1" }, found)?.turnsOff).toBe("needsMe");
});
