import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPTIONS, optionsFor, searchSettings } from "./search";

describe("settings search", () => {

  it("finds every option a page marks for search, and marks every option it finds", () => {
    const screens = join(__dirname, "..");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const path = join(dir, f);
        return statSync(path).isDirectory() ? files(path) : /\.tsx?$/u.test(f) && !f.includes(".test.") ? [path] : [];
      });
    const marked = new Set<string>();
    for (const file of files(screens)) {
      const text = readFileSync(file, "utf8");
      for (const re of [/reveal="([^"]+)"/gu, /reveal=\{[^}]*?"([^"]+)"/gu, /useReveal<[^>]*>\("([^"]+)"[,)]/gu]) {
        for (const m of text.matchAll(re)) if (m[1] !== undefined) marked.add(m[1]);
      }
    }
    const keys = new Set(OPTIONS.map((o) => o.key));
    expect([...marked].filter((k) => !keys.has(k)), "marked on a page, missing from search").toEqual([]);
    const found = OPTIONS.filter((o) => o.key !== o.tab && o.opens === undefined).map((o) => o.key);
    expect(found.filter((k) => !marked.has(k)), "in search, marked on no page").toEqual([]);
  });

  it("finds the AI cards by their titles and the previous model list name", () => {
    for (const admin of [false, true]) {
      const options = optionsFor(admin);
      expect(searchSettings("your AI accounts", options)[0]?.key).toBe("accounts.plans");
      expect(searchSettings("default models", options)[0]?.key).toBe("hub.profiles");
      expect(searchSettings("available models", options)[0]?.key).toBe("ai.models");
      expect(searchSettings("models to pick from", options)[0]?.key).toBe("ai.models");
    }
  });

  it("gives every option a unique key", () => {
    expect(new Set(OPTIONS.map((o) => o.key)).size).toBe(OPTIONS.length);
  });
});
