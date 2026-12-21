import { describe, expect, it } from "vitest";
import type { ChatMessage } from "./desktop";
import { matchesName, queryOf, searchMessages, snippetOf } from "./search";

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
    const bold = snippetOf("See **deploy pipeline** for details", "deploy pipeline", true);
    expect(bold?.snippet).toBe("See deploy pipeline for details");
    expect(bold?.snippet.slice(bold.match[0], bold.match[1])).toBe("deploy pipeline");

    const block = 'Done.\n```fleetd-block\n{"v":1,"kind":"stats","items":[{"label":"SecretToken","value":"1"}]}\n```';
    expect(snippetOf(block, "SecretToken", true)).toBeUndefined();
    expect(snippetOf(block, "SecretToken", false)).toBeDefined();
    expect(snippetOf(block, "done", true)).toBeDefined();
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
  });
});
