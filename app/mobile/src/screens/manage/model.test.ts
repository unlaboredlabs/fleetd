import { describe, expect, it } from "vitest";
import type { OrderCard, ProjectSettings, ProjectSummary, PrRow } from "../../desktop";
import { agentStatus, failedReason } from "../agent/model";
import { agentsListed, createRefusal, deleteConfirmed, deleteWords, figuresOf, glanceOf, mergesByDay, modelWords, runningFor, settingsBots, type AgentLine } from "./model";

const AT = "2026-10-28T10:00:00Z";

const project = (extra: Partial<ProjectSummary> = {}): ProjectSummary => ({
  machineId: "devbox",
  projectId: "shop",
  title: "storefront",
  workspaceRoot: "/home/ada/src/shop",
  lastActivityAt: AT,
  threads: { running: 0, waiting: 0, failed: 0, idle: 0 },
  ...extra,
});

const settings = (extra: Partial<ProjectSettings> = {}): ProjectSettings => ({
  machineId: "devbox",
  projectId: "shop",
  title: "storefront",
  workspaceRoot: "/home/ada/src/shop",
  env: [],
  setup: { commands: [] } as unknown as ProjectSettings["setup"],
  worktrees: { dir: "/home/ada/.fleetd/worktrees/shop", worktrees: [] },
  ...extra,
});

it("tells two bots of one name apart in Settings, and says nothing more of the others", () => {
  const now = Date.parse(AT) + 3 * 3_600_000;
  const bot = (projectId: string, title: string, extra: Partial<ProjectSummary> = {}) => project({ projectId, title, simpleMode: false, ...extra });
  const checkout = { machineId: "devbox", projectId: "b1" };
  const list = settingsBots(
    {
      "devbox/b1": bot("b1", "Backend", { repos: [{ repoId: "r1", name: "acme/api", checkout }] }),
      "devbox/b2": bot("b2", "Backend", { lastActivityAt: "2026-10-26T10:00:00Z" }),
      "devbox/a": bot("a", "Accounts"),
    },
    now,
  );
  expect(list.map((b) => [b.project.title, b.twin])).toEqual([
    ["Accounts", undefined],
    ["Backend", "acme/api · active 3 hours ago"],
    ["Backend", "No repo · active 2 days ago"],
  ]);
});

it("makes no bot for a repo that can't be added from its host", () => {
  const mirrored = "acme/mirror on Origin: This repo lives on GitHub. Add it from there.";
  const o = { live: true, typed: { repo: {} }, typedBot: undefined, block: undefined, named: "mirror" };
  expect([createRefusal({ ...o, mirrored }), createRefusal(o)]).toEqual([mirrored, undefined]);
});

describe("Delete", () => {
  it("names the worktrees with uncommitted changes, a worktree without a branch by its path", () => {
    const w = deleteWords(
      project(),
      settings({ worktrees: { dir: "/w", worktrees: [{ path: "/w/a", branch: "fleetd/T1-fix", sessionId: "s1", uncommitted: true }, { path: "/w/b", sessionId: "s2", uncommitted: false }] } }),
    );
    expect(w.unsaved).toEqual(["fleetd/T1-fix"]);
    const noBranch = deleteWords(project(), settings({ worktrees: { dir: "/w", worktrees: [{ path: "/home/ada/w/c", sessionId: "s3", uncommitted: true }] } }));
    expect(noBranch.unsaved).toEqual(["~/w/c"]);
    expect(deleteWords(project(), settings()).unsaved).toEqual([]);
  });

  it("offers to keep the folder on a machine of one's own, and says it goes on fleetd's computers", () => {
    const own = deleteWords(project(), settings());
    expect(own.message).toContain("Its folder stays unless you tick below.");
    expect(own.folder).toEqual({ label: "Also delete its folder", path: "~/src/shop", note: "Every file in it goes, uncommitted work included." });
    const hosted = deleteWords(project({ machineId: "hosted" }), settings({ machineId: "hosted" }));
    expect(hosted.message).toContain("Its folder is deleted too, with every file in it, uncommitted work included.");
    expect(hosted.folder).toBeUndefined();
  });

  it("says that everyone in the workspace loses it, once there is more than one person", () => {
    expect(deleteWords(project(), settings(), "Everyone in Lantern Workshop").message).toMatch(/^Everyone in Lantern Workshop loses it: its chats, agents and settings are deleted/u);
    expect(deleteWords(project(), settings()).message).not.toContain("Everyone");
  });

  it("says that the variables it shares with other bots go with it, on a machine of one's own and on fleetd's computers", () => {
    for (const machineId of ["devbox", "hosted"]) {
      expect(deleteWords(project({ machineId }), settings({ machineId })).message).toContain("Any variables it shares with other bots go with it.");
    }
  });

  it("enables the delete only once its name is typed exactly", () => {
    expect(deleteConfirmed("", "storefront")).toBe(false);
    expect(deleteConfirmed("store", "storefront")).toBe(false);
    expect(deleteConfirmed("Storefront", "storefront")).toBe(false);
    expect(deleteConfirmed("  storefront ", "storefront")).toBe(true);
    expect(deleteConfirmed("", " ")).toBe(false);
  });
});

describe("agentStatus", () => {
  it("says what an agent's start is at and how long that usually takes, then that it takes longer", () => {
    const row = (extra: object = {}) =>
      ({ status: "starting", live: { laneId: "l", status: "starting", activity: { since: AT, activity: { kind: "starting", text: "Starting its computer", startedAt: AT, usualMs: 42_000, ...extra } } } }) as never;
    const at = (seconds: number) => Date.parse(AT) + seconds * 1000;
    expect(agentStatus(row(), at(10))).toBe("Starting its computer, usually about 40 seconds");
    expect(agentStatus(row(), at(190))).toBe("Starting its computer, longer than usual, 3 min so far");
    expect(agentStatus(row({ usualMs: undefined }), at(10))).toBe("Starting its computer");
    expect(agentStatus({ status: "starting" }, at(10))).toBe("Starting");
  });
});

describe("failedReason", () => {
  it("says why a failed agent failed, in plain words", () => {
    expect(failedReason({ status: "failed", statusReason: "`git push` was refused: see https://github.com/acme/shop/pull/4 ·" })).toBe("Git push was refused: see");
    expect(failedReason({ status: "failed", statusReason: "machine devbox went offline" })).toBe("Machine devbox went offline");
  });
  it("says nothing when it didn't fail or the hub gives no reason", () => {
    expect(failedReason({ status: "failed" })).toBeUndefined();
    expect(failedReason({ status: "failed", statusReason: "  " })).toBeUndefined();
    expect(failedReason({ status: "done", statusReason: "machine devbox went offline" })).toBeUndefined();
  });
});

describe("runningFor", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  it("says how long an agent has run, short", () => {
    expect(runningFor("2026-12-20T11:59:40Z", now)).toBe("now");
    expect(runningFor("2026-12-20T11:56:00Z", now)).toBe("4m");
    expect(runningFor("2026-12-20T10:00:00Z", now)).toBe("2h");
    expect(runningFor("2026-12-20T09:55:00Z", now)).toBe("2h 5m");
    expect(runningFor("2026-12-17T08:00:00Z", now)).toBe("3d");
  });
  it("says nothing without a start it can read", () => {
    expect(runningFor(undefined, now)).toBeUndefined();
    expect(runningFor("soon", now)).toBeUndefined();
  });
});

const merged = (at: Date, state: PrRow["state"] = "merged") => ({ state, mergedAt: at.toISOString(), updatedAt: at.toISOString() }) as PrRow;
// Local times, so the days are the phone's own whatever zone the tests run in.
const local = (day: number, hour: number) => new Date(2026, 11, day, hour, 0, 0);

describe("mergesByDay", () => {
  const now = local(20, 9).getTime();
  it("counts merges a day by the phone's days, today last", () => {
    const prs = [merged(local(20, 1)), merged(local(20, 8)), merged(local(19, 23)), merged(local(7, 12)), merged(local(6, 23)), merged(local(20, 2), "open")];
    const days = mergesByDay(prs, now);
    expect(days).toHaveLength(14);
    expect(days[13]).toBe(2);
    expect(days[12]).toBe(1);
    expect(days[0]).toBe(1);
    expect(days.reduce((a, b) => a + b, 0)).toBe(4);
  });
  it("is all zeros with nothing merged", () => {
    expect(mergesByDay([], now, 7)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});

describe("glanceOf", () => {
  const now = local(20, 9).getTime();
  const agent = (state: AgentLine["state"], lead = false) => ({ id: state, title: state, model: "", status: state, state, lead }) as AgentLine;
  it("counts agents at work but the lead, a week of merges and open orders", () => {
    const agents = [agent("working", true), agent("working"), agent("starting"), agent("waiting"), agent("idle")];
    const prs = [merged(local(20, 1)), merged(local(14, 12)), merged(local(13, 12))];
    const orders = [{ state: "open" }, { state: "open" }, { state: "closed" }] as OrderCard[];
    expect(glanceOf(agents, prs, orders, now)).toEqual({ working: 2, merged: 2, orders: 2 });
  });

  it("has no Agents section without a row for it", () => {
    const none = { idle: 0, finished: 0, messages: 0, agents: 2, reading: false };
    // Its agents all at work (under Now), and none wrote to another.
    expect(agentsListed(none)).toBe(false);
    expect(agentsListed({ ...none, agents: undefined })).toBe(false);
    expect([{ messages: 3 }, { idle: 1 }, { finished: 1 }, { agents: 0 }, { agents: undefined, reading: true }].map((a) => agentsListed({ ...none, ...a }))).toEqual([true, true, true, true, true]);
  });

  it("shows numbers only once there is something to count", () => {
    expect(figuresOf({ merged: 0, orders: 0 })).toEqual([]);
    expect(figuresOf({ merged: 3, orders: 1 })).toEqual([
      { key: "merged", value: 3, label: "Merged this week" },
      { key: "orders", value: 1, label: "Order open" },
    ]);
  });
});

it("calls an endpoint's model what the endpoint does, without guessing a company", () => {
  expect(modelWords({ model: "@a1b2c3d4/openai/gpt-6.2-sol" } as Parameters<typeof modelWords>[0])).toBe("gpt-6.2-sol");
  expect(modelWords({ model: "@a1b2c3d4/accounts/acme/models/kimi-k3", modelName: "accounts/acme/models/kimi-k3" } as Parameters<typeof modelWords>[0])).toBe("kimi-k3");
  expect(modelWords({ model: "@a1b2c3d4/moonshotai/kimi-k3", modelName: "Kimi K3" } as Parameters<typeof modelWords>[0])).toBe("Kimi K3");
});
