import { describe as group, expect, it } from "vitest";
import type { HubEvent } from "../../../shared/contracts";
import { describe, inFeed, type ActivityKind } from "./model";

const project = { machineId: "devbox", projectId: "storefront" } as const;

let seq = 0;
const ev = (type: string, at: string, data?: Record<string, unknown>, summary: string = type): HubEvent => ({
  seq: ++seq,
  at,
  type,
  summary,
  ...project,
  ...(data === undefined ? {} : { data }),
});
const today = (hhmm: string) => `2026-10-19T${hhmm}:00.000Z`;

group("describe", () => {
  it("names a secret by its key and never anything else", () => {
    const asked = describe(ev("request.opened", today("09:00"), { requestId: "R4", kind: "secret", state: "open" }, "R4 open: secret STRIPE_KEY"));
    expect(asked).toMatchObject({ text: "Secret asked for", detail: "STRIPE_KEY", tone: "needs-you" });
    const stored = describe(ev("request.updated", today("09:05"), { requestId: "R4", kind: "secret", state: "stored" }, "R4 stored: secret STRIPE_KEY"));
    expect(stored).toMatchObject({ text: "Secret stored", detail: "STRIPE_KEY" });
  });
});

group("filters", () => {
  it("keeps a streamed event when it is this bot's and of a shown kind", () => {
    const started = ev("task.started", today("10:00"), { taskId: "T1" });
    expect(inFeed(started, project, new Set())).toBe(true);
    expect(inFeed(started, project, new Set<ActivityKind>(["agents"]))).toBe(true);
    expect(inFeed(started, project, new Set<ActivityKind>(["merges"]))).toBe(false);
    expect(inFeed({ ...started, projectId: "other" }, project, new Set())).toBe(false);
    expect(inFeed({ ...started, machineId: "laptop" }, project, new Set())).toBe(false);
    expect(inFeed(ev("chat.message", today("10:00")), project, new Set())).toBe(false);
    const { machineId: _m, projectId: _p, ...paired } = ev("key.paired", today("10:00"), { deviceName: "phone" });
    expect(inFeed(paired, project, new Set())).toBe(true);
    expect(inFeed(paired, project, new Set<ActivityKind>(["agents"]))).toBe(false);
    // A web app sign-in's key is no news for a bot: every sign-in pairs one.
    expect(inFeed({ ...paired, data: { deviceName: "Chrome on Mac", web: true } }, project, new Set())).toBe(false);
    // One from before the cloud marked them: its web sign-ins were all named "Web browser".
    expect(inFeed({ ...paired, data: { deviceName: "Web browser" } }, project, new Set())).toBe(false);
  });
});
