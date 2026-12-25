import { expect, test } from "bun:test";
import type { HubEvent } from "../src/shared/contracts.ts";
import { noticeOf } from "../src/hub/push/payload.ts";

const ev = (e: Partial<HubEvent> & Pick<HubEvent, "type">): HubEvent => ({ at: "2026-01-02T03:04:05Z", seq: 1, summary: "It happened.", ...e });
const ref = { machineId: "m", projectId: "p" };
const found = { people: ["P1"], quietNow: false, hubUrl: "https://hub.devbox" };

test("an approval collapses per request and is approvable only while open; quiet hours hold all but urgent ones", () => {
  const opened = ev({ type: "request.opened", attention: "loud", summary: "Q1 open: git push" });
  const request = { requestId: "Q1", projectRef: ref, state: "open", createdAt: "x", text: "Deploy it.", kind: "gated_run" } as const;
  const gated = { ...request, gated: { argv: ["git", "push"], class: "normal", reason: "r", timeoutSec: 60 } } as never;
  const shape = { kind: "approval", requestId: "Q1" } as const;
  const open = noticeOf(opened, shape, { ...found, request: gated, quietNow: true });
  expect(open?.payload).toMatchObject({ kind: "approval", body: "Deploy it: git push", category: "approve", requestId: "Q1", quiet: true });
  expect(open?.collapse).toMatch(/^[0-9a-f]{16}$/);
  expect(noticeOf(opened, shape, { ...found, request: { ...(gated as object), state: "answered" } as never })?.payload).toMatchObject({ body: "Asks for your approval" });
  expect(noticeOf(opened, shape, { ...found, request: gated, title: "a‮b" })?.payload.category).toBe("review");
  const urgent = noticeOf({ ...opened, attention: "urgent" }, { kind: "alert", sessionId: "S1" }, { ...found, quietNow: true });
  expect(urgent?.payload).toMatchObject({ kind: "alert", urgent: true, sessionId: "S1" });
  expect(urgent?.payload.quiet).toBeUndefined();
  expect(urgent?.collapse).not.toBe(open?.collapse);
});
