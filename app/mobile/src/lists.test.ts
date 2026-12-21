import { describe, expect, it } from "vitest";
import type { ChatMessage, HumanRequest, ProjectSummary } from "./desktop";
import { approvals, approvalView, chatList } from "./lists";
import { noPrefs } from "./prefs";
import { initial } from "./store";
import { exactRuns } from "./exact";

const AT = "2026-10-28T10:00:00Z";

const asked = (requestId: string, createdAt = AT): HumanRequest => ({
  requestId,
  kind: "approval",
  state: "open",
  projectRef: { machineId: "m1", projectId: "shop" },
  createdAt,
  text: "Deploy the fix",
});

// Its text as the workspace writes it for a command: every part of it is on the card already.
const gated = (requestId: string, createdAt = AT): HumanRequest => ({
  ...asked(requestId, createdAt),
  text: "Run vercel deploy --prod on m1 in /home/devbox/shop: Ship the checkout fix",
  gated: { argv: ["vercel", "deploy", "--prod"], class: "irreversible", reason: "Ship the checkout fix", timeoutSec: 600, cwd: "/home/devbox/shop" },
});

describe("approvals", () => {
  it("lists open approvals oldest first, without secrets", () => {
    const secret: HumanRequest = { ...asked("s1"), kind: "secret" };
    const out = approvals([gated("r2", "2026-10-28T11:00:00Z"), gated("r1"), secret, { ...gated("r3"), state: "approved" }]);
    expect(out.map((r) => r.requestId)).toEqual(["r1", "r2"]);
  });

  it("shows the linked computer, unshortened folder and whole command even past the clipped summary", () => {
    const argv = ["echo", "a".repeat(520), "last"];
    const cwd = "/home/devbox/work/writer";
    const view = approvalView({
      ...asked("Q1"), text: `Run echo ${argv[1]}`.slice(0, 500),
      taskGated: { taskId: "T4", machineId: "devbox", machineName: "Build computer", confirmationId: "this-card", argv, cwd, class: "credential", reason: "Check", timeoutSec: 60 },
    }, "Shop");
    const visible = view.fields.filter((f) => !f.more);
    expect(visible).toContainEqual(expect.objectContaining({ label: "On", value: "Build computer (devbox)" }));
    expect(visible).toContainEqual(expect.objectContaining({ label: "In", value: cwd }));
    expect(visible).toContainEqual(expect.objectContaining({ label: "Command", value: argv.join(" "), words: argv }));
    expect(view.fields.some((f) => f.label === "Asked")).toBe(false);
  });

  it("shows a multi-line command on its lines, warning only of a break that can hide or redraw text", () => {
    const script = (s: string): HumanRequest => ({ ...asked("r1"), gated: { argv: ["sh", "-c", s], class: "irreversible", reason: "Tag the release", timeoutSec: 60, cwd: "/srv/app" } });
    const plain = approvalView(script("set -e\ngit fetch origin\ngit push origin v2.4.0"), "storefront");
    expect(plain.hidden).toBe(false);
    const command = plain.fields.find((f) => f.label === "Command");
    expect(command?.words).toEqual(["sh", "-c", "'set -e\ngit fetch origin\ngit push origin v2.4.0'"]);
    // As the card draws it: the line breaks as written, no mark.
    const drawn = (command?.words ?? []).flatMap((w) => exactRuns(w, { lines: command?.lines === true, ltr: true }));
    expect(drawn.some((r) => r.mark)).toBe(false);
    expect(drawn.map((r) => r.text).join("")).toContain("set -e\ngit fetch origin");
    // A carriage return, a vertical tab, a form feed, NEL or a line separator still warns, the command closed or not.
    for (const c of ["\r", "\u000B", "\u000C", "\u0085", "\u2028", "\u2029"]) {
      expect(approvalView(script(`set -e\nrm -rf build${c}echo ok`), "storefront").hidden, JSON.stringify(c)).toBe(true);
    }
    expect(approvalView(script("set -e\necho \u200Bok"), "storefront").hidden).toBe(true);
  });
});

describe("a lead's proposal for a new bot", () => {
  const card = (shown: Record<string, unknown>): HumanRequest => ({
    ...asked("r1"),
    text: "mcp__fleetd__project_propose: Proposes a new bot",
    permission: {
      requestId: "p1",
      threadId: "t1",
      toolName: "mcp__fleetd__project_propose",
      summary: "Proposes a new bot",
      preview: { title: "Create the bot “Pricing page”", input: JSON.stringify(shown, null, 2), server: "fleetd", tool: "project_propose", action: "write" },
    },
  });

  it("shows a card it can't read as any change, with everything it sends", () => {
    const view = approvalView(card({ title: "Pricing page" }), "storefront");
    expect(view.fields.map((f) => f.label)).toEqual(["Input", "Asked"]);
  });
});

describe("an approval whose fields hide or reorder text", () => {
  it("says so, and keeps each command word whole and quoted for the card to isolate", () => {
    const r: HumanRequest = {
      ...asked("r1"),
      gated: { argv: ["rm", "-rf", "\u202E~ fr- mr\u202C", "שלום.txt", "עולם.txt"], class: "irreversible", reason: "Clear the cache", timeoutSec: 60, cwd: "/srv/app" },
    };
    const view = approvalView(r, "storefront");
    expect(view.hidden).toBe(true);
    const command = view.fields.find((f) => f.label === "Command");
    expect(command?.words).toEqual(["rm", "-rf", "'\u202E~ fr- mr\u202C'", "'שלום.txt'", "'עולם.txt'"]);
    // The words run exactly as given: only the card draws them otherwise.
    expect(r.gated?.argv[2]).toBe("\u202E~ fr- mr\u202C");
  });
});

describe("chatList indexing and preview cache", () => {
  const proj = (id: string, title: string): ProjectSummary => ({
    machineId: "m1",
    projectId: id,
    title,
    repos: [],
    lastActivityAt: AT,
    threads: { running: 0, waiting: 0, failed: 0, idle: 0 },
    workspaceRoot: `/srv/${id}`,
  });
  const chatMsg = (id: string, seq: number, text: string, createdAt: string): ChatMessage => ({
    messageId: `msg-${id}-${String(seq)}`,
    projectRef: { machineId: "m1", projectId: id },
    seq,
    author: "lead",
    text,
    state: "final",
    createdAt,
  });

  it("indexes open approvals per bot and updates cached previews when latest or sends change", () => {
    const aKey = "m1/alpha";
    const bKey = "m1/beta";
    const base = {
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      projects: { [aKey]: proj("alpha", "Alpha"), [bKey]: proj("beta", "Beta") },
      latest: {
        [aKey]: [chatMsg("alpha", 1, "Initial alpha reply", "2026-12-01T10:00:00Z")],
        [bKey]: [chatMsg("beta", 1, "Initial beta reply", "2026-12-01T09:00:00Z")],
      },
      requests: [
        { ...asked("r1", "2026-12-01T10:01:00Z"), projectRef: { machineId: "m1", projectId: "beta" } },
        { ...asked("r2", "2026-12-01T10:02:00Z"), projectRef: { machineId: "m1", projectId: "beta" } },
        { ...asked("r3", "2026-12-01T10:03:00Z"), projectRef: { machineId: "m1", projectId: "alpha" }, state: "approved" as const },
      ],
    };
    const first = chatList(base, noPrefs, "all", []);
    expect(first?.map((r) => [r.key, r.approvals])).toEqual([[bKey, 2], [aKey, 0]]);
    expect(first?.find((r) => r.key === aKey)?.preview).toBe("Initial alpha reply");

    const updated = {
      ...base,
      latest: {
        ...base.latest,
        [aKey]: [chatMsg("alpha", 2, "Updated alpha reply", "2026-12-01T10:05:00Z")],
      },
    };
    const second = chatList(updated, noPrefs, "all", []);
    expect(second?.find((r) => r.key === aKey)?.preview).toBe("Updated alpha reply");
    expect(second?.find((r) => r.key === bKey)?.preview).toBe("Initial beta reply");
  });
});
