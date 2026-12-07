import { describe, expect, it } from "vitest";
import type { ProjectRow } from "../../src/data/selectors";
import { toSidebar, type MarksIn } from "./model";

// Rows as the data layer hands them over: by title.
const row = (projectId: string, marks: Partial<Pick<ProjectRow, "needsYou" | "working" | "leadWorking" | "status" | "running" | "lastSeq">> = {}): ProjectRow =>
  ({
    key: `devbox/${projectId}`,
    project: { machineId: "devbox", projectId, title: projectId, lastActivityAt: "2026-11-08T09:00:00.000Z" },
    needsYou: false,
    working: false,
    leadWorking: false,
    running: 0,
    state: "idle",
    ...marks,
  }) as ProjectRow;

describe("sidebar bots", () => {

  it("says why each bot wants you: a secret or approval first, then a reply, then blocked", () => {
    const ref = (projectId: string) => ({ machineId: "devbox", projectId });
    const marks: MarksIn = {
      requests: [
        { projectRef: ref("api"), kind: "approval", state: "open" },
        { projectRef: ref("api"), kind: "approval", state: "open" },
        { projectRef: ref("api"), kind: "secret", state: "stored" },
        { projectRef: ref("billing"), kind: "secret", state: "open" },
        { projectRef: ref("billing"), kind: "approval", state: "open" },
      ],
      blocked: new Map([
        ["devbox/docs", "devbox is offline"],
        ["devbox/cart", undefined],
      ]),
    };
    const rows = [row("api", { needsYou: true }), row("billing", { needsYou: true }), row("cart", { needsYou: true }), row("docs"), row("search", { lastSeq: 0 })];
    const wants = toSidebar(rows, marks)?.map((p) => [p.project.title, p.want?.word, p.want?.count, p.say]);
    expect(wants).toEqual([
      ["api", "approve", 2, { text: "2 commands to approve", tone: "want" }],
      ["billing", "secret", 1, { text: "A secret to enter", tone: "want" }],
      ["cart", "reply", 1, { text: "Waiting for your reply", tone: "want" }],
      ["docs", "blocked", 1, { lead: "Blocked:", text: "devbox is offline", tone: "want" }],
      ["search", undefined, undefined, { text: "No messages yet" }],
    ]);
  });

  it("marks a chat with a message newer than the one last seen, never the open one or one never seen", () => {
    const rows = [row("api", { lastSeq: 9 }), row("billing", { lastSeq: 4 }), row("cart", { lastSeq: 9 }), row("docs", { lastSeq: 2 })];
    const seen = { "devbox/api": 7, "devbox/billing": 4, "devbox/cart": 3 };
    const unread = toSidebar(rows, { seen, open: { machineId: "devbox", projectId: "cart" } })?.map((p) => [p.project.title, p.unread]);
    expect(unread).toEqual([["api", true], ["billing", false], ["cart", false], ["docs", false]]);
  });

  it("marks a teammate's card only on their sidebar", () => {
    const requests = [
      { projectRef: { machineId: "devbox", projectId: "api" }, kind: "approval" as const, state: "open", for: { personId: "p_dana" } },
      { projectRef: { machineId: "devbox", projectId: "web" }, kind: "secret" as const, state: "open" },
    ];
    const want = (me: string) => (toSidebar([row("api"), row("web")], { requests, me }) ?? []).map((p) => [p.project.title, p.want?.word]);
    expect(want("p_sam")).toEqual([
      ["api", undefined],
      ["web", "secret"],
    ]);
    expect(want("p_dana")).toEqual([
      ["api", "approve"],
      ["web", "secret"],
    ]);
  });
});
