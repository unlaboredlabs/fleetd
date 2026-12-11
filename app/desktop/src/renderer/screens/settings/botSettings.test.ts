import { describe, expect, it } from "vitest";
import type { ProjectSettings } from "../../../shared/contracts";
import { mergeSettings } from "./botSettings";

const quick: ProjectSettings = { machineId: "devbox", projectId: "p1", title: "storefront", workspaceRoot: "/w", setup: { commands: ["bun i"], inputs: [] }, env: [] };
const worktrees = { dir: "/w/wt", worktrees: [{ sessionId: "t1", path: "/w/wt/t1", branch: "fleetd/T1-cart", uncommitted: true }] };
const full: ProjectSettings = { ...quick, setup: { commands: [], inputs: [] }, worktrees };

describe("a bot's settings read quick and whole", () => {
  it("keeps what only its machine said when a save reads both again and the quick answer comes first", () => {
    // The save's quick read (newer) has the new setup; the machine's working copies stay known from the last full read.
    const merged = mergeSettings({ data: { settings: quick }, at: 20 }, { data: { settings: full }, at: 10 });
    expect(merged?.settings.setup.commands).toEqual(["bun i"]);
    expect(merged?.settings.worktrees).toBe(worktrees);
    // Once the full read is the newer, it is taken whole.
    expect(mergeSettings({ data: { settings: quick }, at: 20 }, { data: { settings: full }, at: 30 })?.settings).toBe(full);
  });
});
