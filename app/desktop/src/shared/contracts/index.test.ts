import { describe, expect, it } from "vitest";
import { eventData, isEvent, type HubEvent } from "./index";

const event = (type: string, data?: unknown): HubEvent => ({
  seq: 7,
  at: "2026-10-19T00:00:00.000Z",
  type,
  summary: type,
  ...(data === undefined ? {} : { data }),
});

describe("hub events", () => {

  it("treats data the hub cut for size as absent, and a newer hub's type as generic", () => {
    const cut = event("pr.merged", { truncated: true });
    expect(isEvent(cut, "pr.merged") && eventData(cut)).toBeUndefined();
    expect(isEvent(event("rocket.launched", { x: 1 }), "pr.merged")).toBe(false);
  });
});
