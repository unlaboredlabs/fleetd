import { describe, expect, it } from "vitest";
import { attentionEvent, forOthers, FALLBACK_POLICY, Notifier, type AttentionEvent, type Policy } from "./notifier";

const MIN = 60_000;
const T0 = Date.parse("2026-10-17T10:00:00.000Z");
const storefront = { machineId: "devbox", projectId: "storefront" };
const api = { machineId: "devbox", projectId: "api" };

const event = (summary: string, attention: "loud" | "urgent" | null, at: Partial<AttentionEvent> = {}): AttentionEvent => ({
  type: "chat.message",
  summary,
  attention,
  project: null,
  messageId: null,
  ...at,
});
const needed = { stillNeeded: () => true };

describe("Notifier", () => {

  it("notifies at once, then at most once per window, folding the rest into one", () => {
    const policy: Policy = { coalesceMs: 20 * MIN, quiet: [] };
    const n = new Notifier();
    n.push(event("first", "loud", { project: storefront }));
    expect(n.due(T0, policy, needed)).not.toBeNull();
    n.push(event("storefront again", "loud", { project: storefront, messageId: "m-8" }));
    n.push(event("storefront once more", "loud", { project: storefront, messageId: "m-9" }));
    expect(n.due(T0 + 19 * MIN, policy, needed)).toBeNull();
    // Two about one project open that chat, at no single message.
    expect(n.due(T0 + 20 * MIN, policy, needed)).toMatchObject({
      body: "storefront again (+1 more)",
      target: { kind: "chat", machineId: "devbox", projectId: "storefront" },
    });
    n.push(event("storefront", "loud", { project: storefront }));
    n.push(event("api", "loud", { project: api }));
    // Several projects open the first that needs you.
    expect(n.due(T0 + 40 * MIN, policy, needed)?.target).toEqual({ kind: "chat", machineId: "devbox", projectId: "storefront" });
    n.push(event("buildbox breaker open", "loud", { type: "usage.breaker" }));
    expect(n.due(T0 + 60 * MIN, policy, needed)?.target).toEqual({ kind: "machines" });
    // A hub-wide item names no project: home.
    n.push(event("the workspace restarted", "loud", { type: "outage.ended" }));
    expect(n.due(T0 + 80 * MIN, policy, needed)?.target).toEqual({ kind: "home" });
  });

  it("holds loud items in quiet windows and lets urgent ones through", () => {
    const policy: Policy = { coalesceMs: 20 * MIN, quiet: [[T0 - 60 * MIN, T0 + 60 * MIN]] };
    const n = new Notifier();
    n.push(event("loud one", "loud", { project: api }));
    expect(n.due(T0, policy, needed)).toBeNull();
    n.push(event("drop the db?", "urgent", { project: storefront }));
    expect(n.due(T0, policy, needed)?.body).toBe("drop the db?");
    expect(n.due(T0 + 60 * MIN, policy, needed)?.body).toBe("loud one");
  });

  it("says nothing about the chat you are looking at, then or later", () => {
    const n = new Notifier();
    n.push(event("storefront asks", "loud", { project: storefront }));
    expect(n.due(T0, FALLBACK_POLICY, { ...needed, looking: (p) => p.projectId === "storefront" })).toBeNull();
    expect(n.due(T0 + MIN, FALLBACK_POLICY, needed)).toBeNull();
    // Machines aren't a chat you can be looking at.
    n.push(event("devbox went offline", "loud", { type: "machine.offline", project: storefront }));
    expect(n.due(T0 + MIN, FALLBACK_POLICY, { ...needed, looking: () => true })?.body).toBe("devbox went offline");
  });

  it("leaves out the kinds Settings turned off", () => {
    const n = new Notifier();
    n.push(event("devbox went offline", "loud", { type: "machine.offline" }));
    n.push(event("Q4 opened: secret STRIPE_KEY", "loud", { type: "request.opened", project: storefront }));
    expect(n.due(T0, FALLBACK_POLICY, { ...needed, enabled: (k) => k !== "machine" })?.body).toBe("Q4 opened: secret STRIPE_KEY");
  });
});

describe("policy", () => {

  it("a deleted bot's line is only for its other people", () => {
    const erased = { seq: 7, type: "project.erased", summary: "Ada deleted the bot Shop", attention: "loud", data: { people: ["p-bea"] } };
    expect(forOthers(erased, "p-bea")).toBe(false);
    expect(forOthers(erased, "p-ada")).toBe(true);
    // A workspace from before people names no one: it shows.
    expect(forOthers(erased, undefined)).toBe(false);
    expect(forOthers({ seq: 8, type: "machine.offline", summary: "x", attention: "loud" }, "p-ada")).toBe(false);
  });

  it("notifies mentioned teammates with a direct link to the message even when the lead is idle", () => {
    const raw = {
      seq: 9,
      type: "chat.mention",
      summary: "Priya mentioned you: @Sam Ortiz can you review?",
      attention: "loud",
      data: { projectRef: storefront, messageId: "m42", seq: 42, people: ["p-sam"], text: "@Sam Ortiz can you review?" },
    };
    expect(forOthers(raw, "p-sam")).toBe(false);
    expect(forOthers(raw, "p-priya")).toBe(true);
    const ev = attentionEvent(raw);
    expect(ev).not.toBeNull();
    const n = new Notifier();
    if (ev !== null) n.push(ev);
    expect(n.due(T0, FALLBACK_POLICY, { stillNeeded: () => false, nameOf: () => "Storefront" })).toEqual({
      title: "Storefront",
      body: "Priya mentioned you: @Sam Ortiz can you review?",
      target: { kind: "chat", machineId: "devbox", projectId: "storefront", messageId: "m42" },
    });
  });
});
