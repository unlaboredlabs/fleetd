// machine-image.yml builds the workspace machine's image and runs its walls check only when a file under its paths
// changed. A file the machine's code loads from outside those paths could change the walls with no run of the check,
// so this holds everything that code imports, and the file its build reads its shared pins from, to the paths.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const WORKFLOW = ".github/workflows/machine-image.yml";
const VM = "fleetd/src/managed/vm";

type On = { push: { paths: string[] }; pull_request: { paths: string[] } };
const on = (Bun.YAML.parse(readFileSync(join(REPO, WORKFLOW), "utf8")) as { on: On }).on;

/** Every file the machine's code loads: its own files, and what they import, and so on. */
function loaded(): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const path = resolve(dirname(file), m[1]!);
      if (existsSync(path)) walk(path);
    }
  };
  for (const file of new Bun.Glob("**/*.ts").scanSync(join(REPO, VM))) walk(join(REPO, VM, file));
  return [...seen].map((file) => relative(REPO, file)).sort();
}

test("a pull request and main run the machine image's check for the same files", () => {
  expect(on.pull_request.paths).toEqual(on.push.paths);
  expect(on.push.paths).toContain(WORKFLOW);
});

test("every file the machine's code loads, and the one its build reads its shared pins from, is under the check's paths", () => {
  const files = loaded();
  // The probe itself: the stream's framing is today's agents' own, outside the machine's folders.
  expect(files).toContain("fleetd/src/node/sandbox/mux.ts");
  const pins = /"(\.\.\/[^"]+\/Dockerfile)"/.exec(readFileSync(join(REPO, VM, "image/build.ts"), "utf8"))?.[1];
  expect(pins).toBeDefined();
  files.push(relative(REPO, resolve(REPO, VM, "image", pins!)));
  const covered = (file: string) => on.push.paths.some((path) => new Bun.Glob(path).match(file));
  expect(files.filter((file) => !covered(file)).map((file) => `${WORKFLOW} leaves out ${file}`)).toEqual([]);
});
