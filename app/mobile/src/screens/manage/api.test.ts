import { describe, expect, it } from "vitest";
import type { PrRow } from "../../desktop";
import { invalidateAutomations, peekAutomations, readAutomations, readComputer, readForDelete, readInfo, readMergeSettings, readSetup, saveRules, setMyPicture, setPicture, touchesAutomations } from "./api";
import { glanceOf, mergesByDay } from "./model";
import { invalidateSkills, listSkills, peekSkill, readSkill, readSkillVersionPair, skillsUnavailable } from "./skillsApi";

describe("a picture", () => {
  it("goes up as the member signed in", async () => {
    const puts: Record<string, unknown>[] = [];
    const call = (tool: string, input: Record<string, unknown>) => {
      if (tool.startsWith("attachment_")) puts.push(input);
      return Promise.resolve({ ok: true, output: { attachmentId: "F1", bytes: 3, project: {} } });
    };
    const hub = { call, state: { me: "p_sam" } } as never;
    const crop = { x: 0, y: 0, size: 1 } as never;
    expect((await setMyPicture(hub, new Uint8Array([1, 2, 3]), "image/png", crop)).ok).toBe(true);
    expect((await setPicture(hub, { machineId: "devbox", projectId: "shop" }, new Uint8Array([1, 2, 3]), "image/png", crop)).ok).toBe(true);
    expect(puts.map((p) => p["by"])).toEqual(["p_sam", "p_sam"]);
  });
});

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

describe("saveRules", () => {
  const p = { machineId: "devbox", projectId: "shop" };
  const typed = { from: { itself: ["docs/**"], person: [] }, itself: "docs/**\n*.md", person: "" };
  /** A hub whose rules are `rules`, changed by a save. */
  const hubWith = (rules: { itself: string[]; person: string[] }) => {
    const at = { rules, sets: 0 };
    const call = async (name: string, input: { mergeRules?: typeof rules }) => {
      if (name === "project_settings_set" && input.mergeRules) {
        at.rules = input.mergeRules;
        at.sets += 1;
      }
      return { ok: true, output: { settings: { mergeRules: at.rules } } };
    };
    return { at, hub: { call } as never };
  };

  it("never writes over rules someone else saved meanwhile: both come back, to save again", async () => {
    const { at, hub } = hubWith({ itself: ["docs/**", "tests"], person: ["infra"] });
    const first = await saveRules(hub, p, typed);
    expect(at.sets).toBe(0);
    expect(first).toEqual({ ok: true, value: { from: { itself: ["docs/**", "tests"], person: ["infra"] }, itself: "docs/**\ntests\n*.md", person: "infra" } });
    if (first.ok && first.value !== null) expect(await saveRules(hub, p, first.value)).toEqual({ ok: true, value: null });
    expect(at.rules).toEqual({ itself: ["docs/**", "tests", "*.md"], person: ["infra"] });
  });

  it("saves at once when nobody else changed them", async () => {
    const { at, hub } = hubWith({ itself: ["docs/**"], person: [] });
    expect(await saveRules(hub, p, typed)).toEqual({ ok: true, value: null });
    expect(at.rules).toEqual({ itself: ["docs/**", "*.md"], person: [] });
  });
});

describe("readMergeSettings", () => {
  it("reads risk rules and merge facts in one project_settings_get call", async () => {
    let calls = 0;
    const hub = {
      call: async (name: string, input: unknown) => {
        calls++;
        expect(name).toBe("project_settings_get");
        // Nothing here is the bot's computer's to say, so it isn't waited for.
        expect(input).toEqual({ machineId: "devbox", projectId: "shop", machine: false });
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

describe("a bot's settings on the phone", () => {
  const p = { machineId: "devbox", projectId: "shop" };
  const inputs: unknown[] = [];
  const hub = { call: async (_tool: string, input: unknown) => (inputs.push(input), { ok: true, output: { settings: {} } }) };

  it("asks the bot's computer for its image and before Delete, and for nothing else", async () => {
    await readSetup(hub as never, p, "web");
    await readComputer(hub as never, p, "web");
    await readForDelete(hub as never, p);
    expect(inputs).toEqual([{ ...p, machine: false, repo: "web" }, { ...p, repo: "web" }, p]);
  });
});

describe("what a list says of itself", () => {
  const p = { machineId: "devbox", projectId: "shop" };

  it("keeps why the repo's skills are missing, until a list has them", async () => {
    let repoUnavailable: string | undefined = "devbox is offline.";
    const hub = { call: async () => ({ ok: true, output: { skills: [], ...(repoUnavailable === undefined ? {} : { repoUnavailable }) } }) } as never;
    await listSkills(hub, p);
    expect(skillsUnavailable(hub, p)).toBe("devbox is offline.");
    repoUnavailable = undefined;
    invalidateSkills(hub, p);
    await listSkills(hub, p);
    expect(skillsUnavailable(hub, p)).toBeUndefined();
  });

  it("reads automations again after an event, never joining or keeping the answer asked before it", async () => {
    const answers: ((r: unknown) => void)[] = [];
    const hub = { call: () => new Promise((resolve) => answers.push(resolve)) } as never;
    const list = (id: string) => ({ ok: true, output: { automations: [{ automationId: id }], watchable: [] } });
    const before = readAutomations(hub, p);
    invalidateAutomations(hub, p);
    const after = readAutomations(hub, p);
    expect(answers).toHaveLength(2);
    answers[1]?.(list("new"));
    await after;
    answers[0]?.(list("old"));
    await before;
    expect(peekAutomations(hub, p)).toEqual(list("new"));
  });

  it("knows this bot's automation events from another's", () => {
    const event = (type: string, projectId?: string) => ({ type, ...(projectId === undefined ? {} : { machineId: "devbox", projectId }) }) as never;
    expect(touchesAutomations(event("automation.changed", "shop"), p)).toBe(true);
    expect(touchesAutomations(event("automation.changed"), p)).toBe(true);
    expect(touchesAutomations(event("automation.changed", "blog"), p)).toBe(false);
    expect(touchesAutomations(event("task.done", "shop"), p)).toBe(false);
  });
});
