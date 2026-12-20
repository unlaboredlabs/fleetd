import { describe, expect, it } from "vitest";
import type { PrRow } from "../../desktop";
import { readInfo } from "./api";
import { glanceOf, mergesByDay } from "./model";

describe("readInfo", () => {
  it("reads every page of a busy bot's PRs, so its merges count them all", async () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    // 140 merges, 10 a day over 14 days, newest first, served 60 to a page as the hub does.
    const all = Array.from({ length: 140 }, (_, i) => {
      const at = new Date(now - Math.floor(i / 10) * 86_400_000 - 60_000).toISOString();
      return { repo: "acme/shop", number: 1000 - i, title: `PR ${String(i)}`, state: "merged", mergedAt: at, updatedAt: at } as PrRow;
    });
    const hub = {
      call: async (name: string, args: { cursor?: string }) => {
        if (name !== "pr_list") return { ok: true, output: { agents: [], items: [], orders: [] } };
        const from = Number(args.cursor ?? 0);
        const next = from + 60;
        return { ok: true, output: { prs: all.slice(from, next), ...(next < all.length ? { nextCursor: String(next) } : {}) } };
      },
    };
    const info = await readInfo(hub as never, { machineId: "devbox", projectId: "shop" }, now, { skills: false, dms: false });
    expect(info.prs).toHaveLength(140);
    expect(mergesByDay(info.prs ?? [], now)).toEqual(Array.from({ length: 14 }, () => 10));
    expect(glanceOf([], info.prs ?? [], [], now).merged).toBe(70);
  });
});
