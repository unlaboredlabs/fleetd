// The share sheet draws each bot as the app does at rest (BotLook.swift, from botLookSwift.ts): the file is what the
// desktop's shared/bot.ts gives today, so a new shape, color or eye change reaches the sheet too.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { botLookSwift } from "./botLookSwift";

const FILE = join(__dirname, "BotLook.swift");

describe("the share sheet's bots", () => {
  it("are the app's bots: BotLook.swift is what botLookSwift.ts makes of shared/bot.ts", () => {
    if (process.env.UPDATE_BOT_LOOK === "1") writeFileSync(FILE, botLookSwift());
    expect(readFileSync(FILE, "utf8")).toBe(botLookSwift());
  });
});
