// The bundle for a phone holds the desktop's modules only from the folders Metro watches: one missing there fails the
// app's build on a Mac, and nothing before it.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const app = fileURLToPath(new URL("..", import.meta.url));

it("watches the folder of every desktop module the app runs", () => {
  const { watchFolders } = createRequire(import.meta.url)("../metro.config.js") as { watchFolders: string[] };
  const source = readFileSync(resolve(app, "src/desktop.ts"), "utf8");
  const folders = [...source.matchAll(/^export (?!type\b)[^;]*?from "(\.[^"]+)";/gmu)].map((m) => dirname(resolve(app, "src", m[1]!)));
  expect(folders.length).toBeGreaterThan(20);
  expect(folders.filter((f) => !watchFolders.some((w) => f === w || f.startsWith(w + sep)))).toEqual([]);
});
