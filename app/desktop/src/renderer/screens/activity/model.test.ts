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

  it("describes chat.activity events and legacy system chat.message events while keeping Undo metadata", () => {
    const mem = describe(
      ev("chat.activity", today("09:10"), { projectRef: project, kind: "memory", label: "Remembered: Use pnpm.", memoryId: "m12" }),
    );
    expect(mem).toMatchObject({ kind: "other", text: "Remembered: Use pnpm.", undo: { kind: "memory", id: "m12" } });

    const setup = describe(
      ev("chat.activity", today("09:12"), { projectRef: project, kind: "setup", label: "Added the repo api", setupId: "m13", setupKind: "repo_added" }),
    );
    expect(setup).toMatchObject({ kind: "other", text: "Added the repo api", undo: { kind: "setup", id: "m13", setupKind: "repo_added" } });

    const undone = describe(
      ev("chat.activity", today("09:13"), { projectRef: project, kind: "setup", label: "Undid: Added the repo api", setupId: "m13", undone: true }),
    );
    expect(undone).toMatchObject({ kind: "other", text: "Undid: Added the repo api", undoes: "m13" });

    const legacy = describe(
      ev("chat.message", today("09:00"), {
        messageId: "m2",
        projectRef: project,
        author: "system",
        text: "Remembered: Use pnpm.",
        remembered: { scope: "project", text: "Use pnpm." },
      }),
    );
    expect(legacy).toMatchObject({ kind: "other", text: "Remembered: Use pnpm.", undo: { kind: "memory", id: "m2" } });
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
    expect(inFeed(ev("chat.activity", today("10:00"), { projectRef: project, kind: "memory", label: "Remembered: Use pnpm." }), project, new Set())).toBe(true);
    expect(inFeed(ev("chat.message", today("10:00"), { author: "system", text: "The lead restarted on devbox." }), project, new Set())).toBe(true);
    // Held memory rules waiting on admin OK live in chat, not Activity.
    expect(
      inFeed(
        ev("chat.message", today("10:00"), { author: "system", text: "Needs admin OK", remembered: { scope: "project", text: "x", hold: "waiting" } }),
        project,
        new Set(),
      ),
    ).toBe(false);
    const { machineId: _m, projectId: _p, ...paired } = ev("key.paired", today("10:00"), { deviceName: "phone" });
    expect(inFeed(paired, project, new Set())).toBe(true);
    expect(inFeed(paired, project, new Set<ActivityKind>(["agents"]))).toBe(false);
    // A web app sign-in's key is no news for a bot: every sign-in pairs one.
    expect(inFeed({ ...paired, data: { deviceName: "Chrome on Mac", web: true } }, project, new Set())).toBe(false);
    // One from before the cloud marked them: its web sign-ins were all named "Web browser".
    expect(inFeed({ ...paired, data: { deviceName: "Web browser" } }, project, new Set())).toBe(false);
  });
});

it("describes one reviewer's new findings, not approval or a request for the person", () => {
  const report = (data: Record<string, unknown>) => describe(ev("review.verdict", today("09:00"), { pr: "https://github.com/acme/inventory/pull/21", ...data }));
  expect(report({ blocking: 0, nonBlocking: 0 })).toMatchObject({ text: "Reviewer reported on #21", tone: "quiet", link: { tab: "prs" } });
  expect(report({})).toMatchObject({ text: "Reviewer reported on #21", tone: "quiet" });
  expect(report({ blocking: 1, nonBlocking: 2 })).toMatchObject({ detail: "1 new blocking finding · 2 new suggestions", tone: "quiet" });
});
