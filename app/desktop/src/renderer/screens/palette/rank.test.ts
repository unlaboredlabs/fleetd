import { expect, it } from "vitest";
import { match, rank } from "./rank";
import type { Command } from "./registry";

const command = (title: string, extra: Partial<Command> = {}): Command => ({ id: title, title, group: "actions", run: () => undefined, ...extra });

it("finds a name by its words' starts, a word's letters, or part of a word", () => {
  for (const [query, title] of [
    ["dn", "desktop-notify"],
    ["setpro", "Settings, Providers"],
    ["apie", "apple pie"],
    ["notify", "desktop-notify"],
    ["dark theme", "Switch to the dark theme"],
  ] as const)
    expect(match(query, title), query).toBeDefined();
  expect(match("fleetd", "Prompts for fleetd")?.at).toEqual([12, 13, 14, 15, 16, 17]);
});

it("offers nothing for a name whose letters only happen to be in a title", () => {
  const all = [command("Switch to the dark theme"), command("Show archived chats"), command("Members and who has what role"), command("Use the system’s theme")];
  expect(rank("Shah", all).matches).toEqual([]);
  expect(rank("landlord", [...all, command("Language and region, plan, order")]).matches).toEqual([]);
});
