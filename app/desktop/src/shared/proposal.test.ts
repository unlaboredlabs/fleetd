import { describe, expect, it } from "vitest";
import type { ChatItem } from "./contracts";
import { botDetails, botLine, botStage, botStageWords, clonePercent, isBotCard, proposal, type BotStage } from "./proposal";

const ID = "6b1f0c2e-4d7a-4e19-9c3b-000000000009";
const preview = (input: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ server: "fleetd", tool: "project_propose", action: "write" as const, title: "Create the bot", input: JSON.stringify(input, null, 2), ...more });
const garden = { machineId: "devbox", path: "/home/dev/fleetd/projects/garden", repo: null, title: "Garden" };
const card = (state: string, shown = preview({ ...garden, projectId: ID })): ChatItem =>
  ({ kind: "command_approval", requestId: "Q1", machineId: "devbox", state, permission: { threadId: "t", requestId: "p", toolName: "mcp__fleetd__project_propose", summary: "", preview: shown } });
const read = (input: Record<string, unknown>) => {
  const made = proposal(preview(input));
  if (made === undefined) throw new Error("not a proposal");
  return made;
};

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
    // Only an approved card becomes the bot: what holds its id otherwise isn't what it proposed.
    ["open", undefined, true, true, "waiting"],
    ["failed", "human:Ada", true, true, "failed"],
    ["denied", "human:Ada", true, true, "declined"],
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

  it("names who answered on a workspace of several", () => {
    expect(botStageWords("created", undefined, undefined, "Ada")).toBe("Created by Ada");
    expect(botStageWords("declined", undefined, undefined, "Ada")).toBe("Declined by Ada");
    expect(botStageWords("declined", undefined)).toBe("Declined");
  });

  it("counts a clone as one, never backwards, and not before git does", () => {
    expect(clonePercent({ phase: "starting", percent: 100 })).toBeUndefined();
    const seen: (number | undefined)[] = [];
    for (const at of [{ phase: "receiving", percent: 50 }, { phase: "receiving", percent: 100 }, { phase: "resolving" }, { phase: "resolving", percent: 50 }, { phase: "checking_out", percent: 100 }, { phase: "inspecting" }, { phase: "receiving", percent: 5 }] as const) seen.push(clonePercent(at, seen[seen.length - 1]));
    expect(seen).toEqual([40, 80, 80, 86, 99, 99, 99]);
  });

  it("says in the chats list what the card says", () => {
    const line = (state: string, by = "human:Ada", repo?: string) => botLine({ ...read({ ...garden, projectId: ID }), repo }, { state, by });
    expect(line("open")).toBe("Asks for your approval");
    expect([line("approved"), line("ran"), line("failed")]).toEqual(["Creating: Garden", "Created: Garden", "Not created: Garden"]);
    expect([line("denied"), line("denied", "lead"), line("denied", "hub")]).toEqual(["Declined: Garden", "Withdrawn: Garden", "Expired: Garden"]);
    expect(line("approved", "human:Ada", "acme/shop")).toBe("Cloning: Garden");
  });

  it("lists all that will be made, with no empty facts", () => {
    const made = read({ ...garden, projectId: ID });
    expect(botDetails(made, "Devbox", "waiting").map((r) => [r.label, r.value])).toEqual([["Name", "Garden"], ["Folder", garden.path], ["Starts on", "Devbox"], ["Open to", "Everyone in this workspace"]]);
    expect(botDetails({ ...made, repo: "acme/shop" }, "Devbox", "failed", "No space.").map((r) => r.label)).toEqual(["Problem", "Name", "Repository", "Folder", "Computer", "Open to"]);
  });
});
