// ci.yml's `fleetd build` job, which checks the engine's types, isn't run again on the files it passed on: an app file the engine
// reads that isn't among the job's inputs lets a PR pass and then turn main red. This holds them (fleetd/scripts/reuse/jobs.ts) to
// every app file engine/ names by its path, and to what those import in turn.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { outside } from "../../fleetd/scripts/reuse/closure.ts";
import { inputs, JOBS } from "../../fleetd/scripts/reuse/jobs.ts";
import { Tree } from "../../fleetd/scripts/reuse/record.ts";

const REPO = resolve(import.meta.dir, "../..");

/** The job's inputs, of the files that are here. */
function scopePaths(): string[] {
  const files = ["app/desktop/src", "engine/src", "engine/test", "engine/scripts", "fleetd/src", "fleetd/test", "fleetd/scripts"].flatMap((folder) => [...new Bun.Glob(`${folder}/**/*`).scanSync(REPO)]);
  const tree = new Tree("", files.map((path) => `100644 blob 1\t${path}\0`).join(""));
  return inputs(JOBS["fleetd-build"]!, (folders) => outside(REPO, tree, folders)).filter((input) => input.endsWith("/**")).map((input) => input.slice(0, -3));
}

/** Each app file engine/ names by its path, and each one those import, with the source naming it. */
function appFiles(): Map<string, string> {
  const out = new Map<string, string>();
  const todo = [...new Bun.Glob("{src,test,scripts}/**/*.ts").scanSync(join(REPO, "engine"))].map((f) => `engine/${f}`);
  for (let source = todo.pop(); source; source = todo.pop()) {
    const file = join(REPO, source);
    for (const m of readFileSync(file, "utf8").matchAll(/["'`](?:\$\{import\.meta\.dir\}\/)?(\.{1,2}\/[^"'`$\s]+)["'`]/g)) {
      const named = resolve(dirname(file), m[1]!);
      const path = ["", ".ts", ".tsx", "/index.ts"].map((end) => named + end).find((p) => /\.tsx?$/.test(p) && existsSync(p));
      const rel = relative(REPO, path ?? named);
      if (!path || !rel.startsWith("app/") || out.has(rel)) continue;
      out.set(rel, source);
      todo.push(rel);
    }
  }
  return out;
}

test("every app file the engine reads by its path is one of its job's inputs, so a PR can't pass and main fail on it", () => {
  const scope = scopePaths();
  expect(scope).toContain("engine");
  const named = [...appFiles()];
  // The probe itself: a test's import by path, and what such a file imports.
  expect(named.some(([, source]) => source.startsWith("engine/test/"))).toBe(true);
  expect(named.some(([, source]) => source.startsWith("app/"))).toBe(true);
  const covered = (rel: string) => scope.some((p) => rel === p || rel.startsWith(`${p}/`));
  expect(named.filter(([rel]) => !covered(rel)).map(([rel, source]) => `the fleetd-build job's inputs leave out ${rel}, which ${source} reads`)).toEqual([]);
});
