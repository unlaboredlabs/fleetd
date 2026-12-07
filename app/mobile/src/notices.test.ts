// The open-source notices Settings shows (notices.json, from scripts/notices.ts): current with what's installed, so a
// dependency added or moved without `npm run notices` fails here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import notices from "./notices.json";

const ROOT = join(import.meta.dirname, "..");
/** Dependencies only the build uses: config plugins, never in the bundle or the native build. */
const BUILD_ONLY = ["expo-build-properties"];

describe("notices.json", () => {
  it("lists each shipped package at the version installed: after a dependency moves, run npm run notices", () => {
    for (const p of notices.packages) {
      const installed = JSON.parse(readFileSync(join(ROOT, "node_modules", p.name, "package.json"), "utf8")) as { version: string };
      expect(`${p.name} ${p.version}`).toBe(`${p.name} ${installed.version}`);
    }
  });

  it("lists every dependency the app ships: after adding one, run npm run notices", () => {
    const deps = Object.keys((JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies);
    const listed = new Set(notices.packages.map((p) => p.name));
    expect(deps.filter((d) => !listed.has(d) && !BUILD_ONLY.includes(d))).toEqual([]);
  });
});
