import { describe, expect, it } from "vitest";
import type { ToolPreview } from "../../../shared/contracts";
import { proposal } from "../../../shared/proposal";
import { previewNeedsConfirm } from "./toolPreview";

const send: ToolPreview = {
  server: "crm",
  tool: "send_message",
  action: "send",
  title: "Use send_message on crm",
  input: '{\n  "to": "ana@example.com"\n}',
};

describe("an integration's approval card", () => {
  it("asks once more only for a delete or a spend", () => {
    expect(previewNeedsConfirm(send)).toBe(false);
    expect(previewNeedsConfirm({ ...send, action: "delete" })).toBe(true);
    expect(previewNeedsConfirm({ ...send, action: "spend" })).toBe(true);
  });
});

describe("a lead's proposal for a new bot", () => {
  const shown = { machineId: "devbox", path: "/home/dev/src/pricing-page", repo: "acme/pricing-page", title: "Pricing page" };
  const card = (input: unknown, more: Partial<ToolPreview> = {}): ToolPreview => ({
    server: "fleetd",
    tool: "project_propose",
    action: "write",
    title: "Create the bot “Pricing page”",
    input: typeof input === "string" ? input : JSON.stringify(input),
    ...more,
  });
  it("is no proposal from another server's tool of that name, or with a card it can't read", () => {
    expect(proposal(card(shown, { server: "crm" }))).toBeUndefined();
    expect(proposal(card(shown, { tool: "project_setup" }))).toBeUndefined();
    expect(proposal(card("not json"))).toBeUndefined();
    expect(proposal(card("null"))).toBeUndefined();
    expect(proposal(card({ title: "Pricing page" }))).toBeUndefined();
    expect(proposal(send)).toBeUndefined();
  });
});
