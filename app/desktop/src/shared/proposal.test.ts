import { describe, expect, it } from "vitest";
import type { ChatItem } from "./contracts";
import { botDetails, botStage, botStageWords, isBotCard, proposal, type BotStage } from "./proposal";

const ID = "6b1f0c2e-4d7a-4e19-9c3b-000000000009";
const preview = (input: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ server: "fleetd", tool: "project_propose", action: "write" as const, title: "Create the bot", input: JSON.stringify(input, null, 2), ...more });
const garden = { machineId: "devbox", path: "/home/dev/fleetd/projects/garden", repo: null, title: "Garden" };
const card = (state: string, shown = preview({ ...garden, projectId: ID })): ChatItem =>
  ({ kind: "command_approval", requestId: "Q1", machineId: "devbox", state, permission: { threadId: "t", requestId: "p", toolName: "mcp__fleetd__project_propose", summary: "", preview: shown } }) as ChatItem;

describe("a proposed bot's card", () => {
  it("reads the reserved id, and none from an older hub", () => {
    expect(proposal(preview({ ...garden, projectId: ID }))).toEqual({ title: "Garden", repo: undefined, machineId: "devbox", path: garden.path, projectId: ID });
    expect(proposal(preview(garden))?.projectId).toBeUndefined();
  });

  it("is a bot's card only with a reserved id, from fleetd's own tool", () => {
    expect(isBotCard(card("denied"))).toBe(true);
    expect(isBotCard(card("denied", preview(garden)))).toBe(false);
    expect(isBotCard(card("denied", preview({ ...garden, projectId: ID }, { server: "crm" })))).toBe(false);
    // A name can't pass for the id.
    expect(isBotCard(card("denied", preview({ ...garden, title: '"projectId":' })))).toBe(false);
  });

  it.each<[string, string | undefined, boolean, boolean, BotStage]>([
    ["open", undefined, true, false, "waiting"],
    ["approved", "human:Ada", true, false, "creating"],
    ["approved", "human:Ada", false, false, "approved"],
    ["approved", "human:Ada", true, true, "created"],
    ["ran", "human:Ada", true, false, "created"],
    ["failed", "human:Ada", true, false, "failed"],
    ["denied", "human:Ada", true, false, "declined"],
    ["denied", undefined, true, false, "declined"],
    ["denied", "hub", true, false, "expired"],
    ["denied", "lead", true, false, "withdrawn"],
  ])("%s by %s (id reserved: %s, bot there: %s) is %s", (state, by, reserved, exists, stage) => {
    expect(botStage({ state, by, reserved, exists })).toBe(stage);
  });

  it("says how far a clone is only when it knows, and never clones a bot with no repo", () => {
    expect(botStageWords("creating", "acme/shop", 42.7)).toBe("Cloning 42%");
    expect(botStageWords("creating", "acme/shop")).toBe("Cloning");
    expect(botStageWords("creating", undefined, 42)).toBe("Creating");
    expect(botStageWords("waiting", undefined)).toBe("");
  });

  it("lists all that will be made, with no empty facts", () => {
    const made = proposal(preview({ ...garden, projectId: ID }))!;
    expect(botDetails(made, "Devbox").map((r) => [r.label, r.value])).toEqual([["Name", "Garden"], ["Folder", garden.path], ["Computer", "Devbox"], ["Open to", "Everyone in this workspace"]]);
    expect(botDetails({ ...made, repo: "acme/shop" }, "Devbox", "No space.").map((r) => r.label)).toEqual(["Name", "Repository", "Folder", "Computer", "Open to", "Problem"]);
  });
});
