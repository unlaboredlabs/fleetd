import { describe, expect, it } from "vitest";
import type { ChatMessage } from "./desktop";
import { matchesName, queryOf, searchMessages } from "./search";

const REF = { machineId: "m1", projectId: "inv" };

const msg = (id: string, seq: number, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: id,
  projectRef: REF,
  seq,
  author: "lead",
  text,
  state: "final",
  createdAt: `2026-12-01T10:00:${String(seq % 60).padStart(2, "0")}Z`,
  ...extra,
});

describe("search", () => {
  it("normalises queries and matches names case-insensitively", () => {
    expect(queryOf("  hello   world\n")).toBe("hello world");
    expect(matchesName("Inventory", "inv")).toBe(true);
    expect(matchesName("Inventory", "")).toBe(false);
    expect(matchesName("Inventory", "billing")).toBe(false);
  });

  it("matches across markdown formatting and ignores fleetd-block JSON for non-human authors", () => {
    const bold = searchMessages({ a: [msg("m1", 1, "See **deploy pipeline** for details")] }, "deploy pipeline")[0];
    expect(bold?.snippet).toBe("See deploy pipeline for details");
    expect(bold?.snippet.slice(...bold.marks[0]!)).toBe("deploy pipeline");

    const block = 'Done.\n```fleetd-block\n{"v":1,"kind":"stats","items":[{"label":"SecretToken","value":"1"}]}\n```';
    expect(searchMessages({ a: [msg("m1", 1, block)] }, "SecretToken")).toEqual([]);
    expect(searchMessages({ a: [msg("m1", 1, block, { author: "human" })] }, "SecretToken")).toHaveLength(1);
    expect(searchMessages({ a: [msg("m1", 1, block)] }, "done")).toHaveLength(1);
  });

  it("deduplicates by messageId, skips streaming, orders newest first, and caps at 60", () => {
    const shared = msg("dup", 1, "needle shared", { createdAt: "2026-12-01T10:00:01Z" });
    const newer = msg("m2", 2, "needle newer", { createdAt: "2026-12-02T10:00:01Z" });
    const streaming = msg("m3", 3, "needle streaming", { state: "streaming", createdAt: "2026-12-03T10:00:01Z" });
    const hits = searchMessages({ a: [shared, streaming], b: [shared, newer] }, "NEEDLE");
    expect(hits.map((h) => h.messageId)).toEqual(["m2", "dup"]);

    // Repeated calls against the same ChatMessage objects reuse the cached plain text cleanly.
    expect(searchMessages({ a: [shared, newer] }, "newer").map((h) => h.messageId)).toEqual(["m2"]);
    expect(searchMessages({ a: [shared, newer] }, "absent")).toEqual([]);
    expect(searchMessages({ a: [shared, newer] }, "")).toEqual([]);

    const many = Array.from({ length: 80 }, (_, i) =>
      msg(`x${String(i)}`, i + 1, `alpha ${String(i)}`, {
        createdAt: `2026-12-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`,
      }),
    );
    const capped = searchMessages({ a: many }, "alpha");
    expect(capped).toHaveLength(60);
    expect(capped[0]?.messageId).toBe("x79");
    expect(capped[59]?.messageId).toBe("x20");
  });

  it("returns the exact 60 newest hits across multiple chats regardless of chat key order", () => {
    const oldChat = Array.from({ length: 70 }, (_, i) =>
      msg(`old-${String(i)}`, i + 1, `warehouse old ${String(i)}`, {
        createdAt: `2026-11-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`,
      }),
    );
    const midChat = Array.from({ length: 30 }, (_, i) =>
      msg(`mid-${String(i)}`, i + 1, `warehouse mid ${String(i)}`, {
        createdAt: `2026-11-15T00:${String(i).padStart(2, "0")}:00Z`,
      }),
    );
    const freshChat = Array.from({ length: 35 }, (_, i) =>
      msg(`new-${String(i)}`, i + 1, `warehouse fresh ${String(i)}`, {
        createdAt: `2026-12-01T00:${String(i).padStart(2, "0")}:00Z`,
      }),
    );
    const hits = searchMessages({ aOld: oldChat, bMid: midChat, cFresh: freshChat }, "warehouse");
    expect(hits).toHaveLength(60);
    expect(hits[0]?.messageId).toBe("new-34");
    expect(hits[34]?.messageId).toBe("new-0");
    expect(hits[35]?.messageId).toBe("mid-29");
    expect(hits[59]?.messageId).toBe("mid-5");
    expect(hits.some((h) => h.key === "aOld")).toBe(false);
  });
});
