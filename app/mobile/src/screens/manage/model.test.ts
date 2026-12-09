import { describe, expect, it } from "vitest";
import type { AgentRow, ProfilesListOutput, ProjectSettings, ProjectSummary } from "../../desktop";
import { agentLines, deleteConfirmed, deleteWords, profileLines, profilesValue } from "./model";

type Profile = ProfilesListOutput["profiles"][number];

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

describe("Delete", () => {

  it("names the worktrees with uncommitted changes, a worktree without a branch by its path", () => {
    const w = deleteWords(
      project(),
      settings({ worktrees: { dir: "/w", worktrees: [{ path: "/w/a", branch: "fleetd/T1-fix", sessionId: "s1", uncommitted: true }, { path: "/w/b", sessionId: "s2", uncommitted: false }] } }),
      "devbox",
    );
    expect(w.unsaved).toEqual(["fleetd/T1-fix"]);
    const noBranch = deleteWords(project(), settings({ worktrees: { dir: "/w", worktrees: [{ path: "/home/ada/w/c", sessionId: "s3", uncommitted: true }] } }), "devbox");
    expect(noBranch.unsaved).toEqual(["~/w/c"]);
    expect(deleteWords(project(), settings(), "devbox").unsaved).toEqual([]);
  });

  it("enables the delete only once its name is typed exactly", () => {
    expect(deleteConfirmed("", "storefront")).toBe(false);
    expect(deleteConfirmed("store", "storefront")).toBe(false);
    expect(deleteConfirmed("Storefront", "storefront")).toBe(false);
    expect(deleteConfirmed("  storefront ", "storefront")).toBe(true);
    expect(deleteConfirmed("", " ")).toBe(false);
  });
});


describe("profileLines", () => {
  const profile = (name: string, isDefault = false): Profile => ({ id: 1, name, model: "claude-opus-5-5", effort: "high", fast: false, default: isDefault, updatedAt: AT });
  const view = (profiles: Profile[]): ProfilesListOutput => ({ profiles, allowed: ["high", "medium"], efforts: [], models: [], modelsFrom: "builtin" });

  it("reads no note: a hub without one and an older hub still sending one give the same lines", () => {
    const now = view([profile("high", true), profile("medium"), profile("quick")]);
    // An older hub's profiles still carry their "Use for" note; the phone shows none of it.
    const older = view(now.profiles.map((p) => ({ ...p, note: p.name === "medium" ? "Only renames." : "" }) as Profile));
    const lines = [
      { name: "high", checked: true, fixed: true },
      { name: "medium", checked: true, fixed: false },
      { name: "quick", checked: false, fixed: false },
    ];
    expect(profileLines(now)).toEqual(lines);
    expect(profileLines(older)).toEqual(lines);
    expect(JSON.stringify(profileLines(now))).not.toContain("undefined");
    expect(profilesValue(now)).toBe("high, medium");
  });
});

describe("Agents", () => {
  const row = (laneId: string, role: AgentRow["role"], profile?: string): AgentRow => ({
    laneId,
    role,
    title: `${laneId} work`,
    status: "working",
    projectRef: { machineId: "devbox", projectId: "shop" },
    projectTitle: "storefront",
    ...(profile === undefined ? {} : { profile }),
  });

  it("says the profile each agent runs on, never its kind", () => {
    const lines = agentLines([row("T1", "implementer", "opus"), row("lead:devbox/shop", "lead", "high"), row("T2", "reviewer")]);
    expect(lines.map((l) => [l.title, l.profile])).toEqual([
      ["Lead", "high"],
      ["T1 work", "opus"],
      ["T2 work", ""],
    ]);
  });
});
