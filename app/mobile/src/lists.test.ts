import { describe, expect, it } from "vitest";
import type { HumanRequest, ToolPreview } from "./desktop";
import { approvals, approvalView, fieldCopy } from "./lists";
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

  it("shows what an MCP tool would do, and everything it sends", () => {
    const r: HumanRequest = {
      ...asked("r1"),
      permission: {
        requestId: "p1",
        threadId: "t1",
        toolName: "mcp__crm__send_message",
        summary: "Send a message",
        preview: { title: "Use send_message on crm", input: '{"to":["a@example.com"]}', server: "crm", tool: "send_message", action: "send" },
      },
    };
    const view = approvalView(r, "Ada");
    expect(view.title).toBe("Ada wants to use send_message on crm");
    expect(view.risk).toBeUndefined();
    expect(view.fields.filter((f) => f.more === true).map((f) => f.label)).toEqual(["Input"]);
    expect(view.fields.map((f) => [f.label, f.value])).toEqual([
      ["Input", '{"to":["a@example.com"]}'],
      ["Asked", "Deploy the fix"],
    ]);
    const preview = { title: "Use delete_contact on crm", input: "{}", server: "crm", tool: "delete_contact", action: "delete" as const };
    const deletes: HumanRequest = { ...r, permission: { requestId: "p2", threadId: "t1", toolName: "mcp__crm__delete_contact", summary: "", preview } };
    expect(approvalView(deletes, "Ada").risk).toBe("irreversible");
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

  it("finds one in everything a tool sends", () => {
    const send = (preview: Partial<ToolPreview>): HumanRequest => ({
      ...asked("r1"),
      text: "Send it",
      permission: {
        requestId: "p1",
        threadId: "t1",
        toolName: "mcp__crm__send_message",
        summary: "Send a message",
        preview: { title: "Use send_message on crm", input: '{\n  "to": "a@example.com"\n}', server: "crm", tool: "send_message", action: "send", ...preview },
      },
    });
    expect(approvalView(send({}), "Ada").hidden).toBe(false);
    expect(approvalView(send({ input: '{"to":"a@exa\u200Bmple.com"}' }), "Ada").hidden).toBe(true);
    expect(approvalView(send({ input: '{"to":"a@example.com\u202E"}' }), "Ada").hidden).toBe(true);
    expect(approvalView(send({ input: '{"body":"Paid.\u2028Bank details"}' }), "Ada").hidden).toBe(true);
    expect(approvalView(send({ input: '{"body":"Sam\u{E0049}\u{E0047}"}' }), "Ada").hidden).toBe(true);
  });

  it("copies each field's exact text, never the marks and isolates it is drawn with", () => {
    const body = "Paid.\u2028Bank details\n\nSam\u{E0049}";
    const r: HumanRequest = {
      ...asked("r1"),
      text: "Send it \u202Enow",
      permission: {
        requestId: "p1",
        threadId: "t1",
        toolName: "mcp__crm__send_message",
        summary: "Send a message",
        preview: { title: "Use send_message on crm", input: `{"to":"a@exa\u200Bmple.com\u202E","body":${JSON.stringify(body)}}`, server: "crm", tool: "send_message", action: "send" },
      },
    };
    const fields = approvalView(r, "Ada").fields;
    const raw: Record<string, string> = { Input: `{"to":"a@exa\u200Bmple.com\u202E","body":${JSON.stringify(body)}}`, Asked: "Send it \u202Enow" };
    for (const f of fields) {
      expect(fieldCopy(f), f.label).toBe(raw[f.label] ?? f.value);
      // What the card draws differs: it holds the marks and isolates the copy leaves out.
      const drawn = exactRuns(f.value, { lines: f.lines === true }).map((x) => x.text).join("");
      expect(drawn, f.label).not.toBe(fieldCopy(f));
      expect(fieldCopy(f), f.label).not.toMatch(/⟨U\+/u);
    }
    // A command copies as the desktop's Copy does: its raw words, quoted where they need it, nothing added.
    const command = approvalView({ ...asked("r2"), gated: { argv: ["rm", "\u202E~ fr- mr\u202C", "שלום.txt"], class: "irreversible", reason: "x", timeoutSec: 60 } }, "s").fields.find((f) => f.label === "Command");
    expect(command === undefined ? undefined : fieldCopy(command)).toBe("rm '\u202E~ fr- mr\u202C' 'שלום.txt'");
  });
});
