import { describe, expect, it } from "vitest";
import type { PrRow } from "../../desktop";
import { readInfo, readMergeSettings } from "./api";
import { glanceOf, mergesByDay } from "./model";
import { invalidateSkills, peekSkill, readSkill, readSkillVersionPair } from "./skillsApi";

describe("readInfo", () => {
  it("reads every page of a busy bot's PRs, so its merges count them all", async () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    // 140 merges, 10 a day over 14 days, newest first, served 60 to a page as the hub does.
    const all = Array.from({ length: 140 }, (_, i) => {
      const at = new Date(now - Math.floor(i / 10) * 86_400_000 - 60_000).toISOString();
      return { repo: "acme/shop", number: 1000 - i, title: `PR ${String(i)}`, state: "merged", mergedAt: at, updatedAt: at } as PrRow;
    });
    const tools: string[] = [];
    let ordersInput: unknown;
    const prParts: number[] = [];
    const hub = {
      call: async (name: string, args: { cursor?: string; projectRef?: unknown }) => {
        tools.push(name);
        if (name === "orders_board") {
          ordersInput = args;
          return { ok: true, output: { orders: [{ workstreamId: "W1", title: "Ship fix", state: "open" }] } };
        }
        if (name !== "pr_list") return { ok: true, output: { agents: [], items: [], orders: [] } };
        const from = Number(args.cursor ?? 0);
        const next = from + 60;
        return { ok: true, output: { prs: all.slice(from, next), ...(next < all.length ? { nextCursor: String(next) } : {}) } };
      },
    };
    const info = await readInfo(hub as never, { machineId: "devbox", projectId: "shop" }, now, { skills: false, dms: false }, (part) => {
      if (part.prs !== undefined) prParts.push(part.prs.length);
    });
    expect(tools).toContain("orders_board");
    expect(ordersInput).toEqual({ projectRef: { machineId: "devbox", projectId: "shop" } });
    expect(info.orders).toHaveLength(1);
    expect(prParts).toEqual([60, 140]);
    expect(info.prs).toHaveLength(140);
    expect(mergesByDay(info.prs ?? [], now)).toEqual(Array.from({ length: 14 }, () => 10));
    expect(glanceOf([], info.prs ?? [], [], now).merged).toBe(70);
  });
});

describe("readMergeSettings", () => {
  it("reads risk rules and merge facts in one project_settings_get call", async () => {
    let calls = 0;
    const hub = {
      call: async (name: string) => {
        calls++;
        expect(name).toBe("project_settings_get");
        return {
          ok: true,
          output: {
            settings: {
              mergeRules: { itself: ["docs/**"], person: ["infra/**"] },
              mergeShared: { mode: "fleetd", repos: ["acme/shop"] },
              upToDate: [],
            },
          },
        };
      },
    };
    const res = await readMergeSettings(hub as never, { machineId: "devbox", projectId: "shop" });
    expect(calls).toBe(1);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.rules?.itself).toEqual(["docs/**"]);
      expect(res.value.shared).toEqual({ mode: "fleetd", repos: ["acme/shop"] });
    }
  });
});

describe("skillsApi cache & parallel version diff", () => {
  it("reuses cached skill versions and reads predecessor without redundant current fetch", async () => {
    const p = { machineId: "devbox", projectId: "shop" };
    const versions = [
      { version: 3, author: "person", why: "v3", at: "2026-12-20T00:00:00Z" },
      { version: 2, author: "person", why: "v2", at: "2026-12-19T00:00:00Z" },
    ];
    let calls = 0;
    const hub = {
      call: async (_tool: string, input: { version?: number }) => {
        calls++;
        const v = input.version ?? 3;
        return {
          ok: true,
          output: {
            skill: { origin: "project", name: "deploy", description: "Deploy" },
            text: `body v${String(v)}`,
            versions,
          },
        };
      },
    };
    const cur = await readSkill(hub as never, p, "project", "deploy");
    expect(cur.ok).toBe(true);
    expect(calls).toBe(1);
    expect(peekSkill(hub as never, p, "project", "deploy")?.ok).toBe(true);

    // Version 3 is already cached as current, so only version 2 hits the hub.
    const pair = await readSkillVersionPair(hub as never, p, "project", "deploy", 3);
    expect(calls).toBe(2);
    expect(pair).toEqual({
      ok: true,
      value: {
        after: { skill: { origin: "project", name: "deploy", description: "Deploy" }, text: "body v3", versions },
        before: "body v2",
      },
    });

    invalidateSkills(hub as never, p);
    expect(peekSkill(hub as never, p, "project", "deploy")).toBeUndefined();
  });
});
