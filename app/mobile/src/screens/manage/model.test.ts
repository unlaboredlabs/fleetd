import { describe, expect, it } from "vitest";
import type { ProjectSettings, ProjectSummary } from "../../desktop";
import { deleteConfirmed, deleteWords } from "./model";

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

