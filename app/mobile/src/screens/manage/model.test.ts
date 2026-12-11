import { describe, expect, it } from "vitest";
import type { AgentRow, ProjectSettings, ProjectSummary } from "../../desktop";
import { agentLines, deleteConfirmed, deleteWords, modelWords } from "./model";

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


describe("Agents", () => {
  const row = (laneId: string, role: AgentRow["role"], ran: { model?: string; modelName?: string; profile?: string } = {}): AgentRow => ({
    laneId,
    role,
    title: `${laneId} work`,
    status: "working",
    projectRef: { machineId: "devbox", projectId: "shop" },
    projectTitle: "storefront",
    ...ran,
  });

  it("says the model each agent runs on by its short name, never its profile or its kind", () => {
    const lines = agentLines([
      // A hub with Leads and Agents picks names the model; the profile it still sends is an internal label.
      row("T1", "implementer", { model: "claude-opus-5-5", modelName: "Opus 5.5", profile: "high" }),
      row("lead:devbox/shop", "lead", { model: "gpt-6.2-sol", modelName: "GPT-6.2 Sol", profile: "sol" }),
      // An older hub sends the raw id and a profile name.
      row("T2", "reviewer", { model: "claude-sonnet-5-5", profile: "quick" }),
      row("T3", "implementer", { profile: "high" }),
    ]);
    expect(lines.map((l) => [l.title, l.model])).toEqual([
      ["Lead", "GPT-6.2 Sol"],
      ["T1 work", "Opus 5.5"],
      ["T2 work", "Sonnet 5.5"],
      ["T3 work", ""],
    ]);
  });
});

describe("modelWords", () => {
  it("takes the hub's short name, adding Fast for fast mode once", () => {
    expect(modelWords({ model: "claude-opus-5-5", modelName: "Opus 5.5" })).toBe("Opus 5.5");
    expect(modelWords({ model: "claude-opus-5-5", modelName: "Opus 5.5", fast: true })).toBe("Opus 5.5 Fast");
    expect(modelWords({ model: "claude-opus-5-5", modelName: "Opus 5.5 Fast", fast: true })).toBe("Opus 5.5 Fast");
    expect(modelWords({ model: "gpt-6.2-sol", modelName: "GPT-6.2 Sol", fast: true, ultrafast: true })).toBe("GPT-6.2 Sol Ultrafast");
    expect(modelWords({ model: "gpt-6.2-sol", ultrafast: true })).toBe("GPT-6.2 Sol Ultrafast");
  });

  it("makes one from an older hub's raw id, never showing the id", () => {
    const words = (model: string) => modelWords({ model });
    expect(words("claude-opus-5-5")).toBe("Opus 5.5");
    expect(words("claude-fable-5-1")).toBe("Fable 5.1");
    expect(words("claude-opus-5")).toBe("Opus 5");
    expect(words("claude-opus-4-8-20260101")).toBe("Opus 4.8");
    expect(words("gpt-6.2-sol")).toBe("GPT-6.2 Sol");
    expect(words("openai/gpt-6-luna")).toBe("GPT-6 Luna");
    expect(words("gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(words("antigravity/gemini-3.8-flash")).toBe("Gemini 3.8 Flash");
  });

  it("says nothing when the hub names no model", () => {
    expect(modelWords({})).toBe("");
    expect(modelWords({ model: "", modelName: "" })).toBe("");
  });
});
