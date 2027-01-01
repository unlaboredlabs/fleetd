// ci.yml's `fleetd build` job, which checks the engine's types, runs on a PR or the train's batch only when one of
// .github/fleetd-scope.sh's paths, or of those the job gives it, changed, but always on main: an app file the engine reads
// outside them lets a PR pass and then turn main red. This holds that scope to every app file engine/ names by its path,
// and to what those import in turn. It is a test of the engine's, not of fleetd's (fleetd/test/ci_scope.test.ts), so it
// runs whenever one of them changes.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const SCOPE = ".github/fleetd-scope.sh";

/** The script's `paths=( … )`, comments left out, and what the job adds to them. */
function scopePaths(): string[] {
  const body = /\npaths=\(\n([\s\S]*?)\n\)\n/.exec(readFileSync(join(REPO, SCOPE), "utf8"))?.[1];
  expect(body).toBeDefined();
  const ci = Bun.YAML.parse(readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: { id?: string; run?: string }[] }> };
  const [script, ...adds] = ci.jobs.scope!.steps.find((s) => s.id === "fleetd")!.run!.trim().split(/\s+/);
  expect(script).toBe(SCOPE);
  return [...body!.replace(/#.*/g, "").split(/\s+/).filter(Boolean), ...adds];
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

test("every app file the engine reads by its path is in its job's scope, so a PR can't pass and main fail on it", () => {
  const scope = scopePaths();
  expect(scope).toContain("engine");
  const named = [...appFiles()];
  // The probe itself: a test's import by path, and what such a file imports.
  expect(named.some(([, source]) => source.startsWith("engine/test/"))).toBe(true);
  expect(named.some(([, source]) => source.startsWith("app/"))).toBe(true);
  const covered = (rel: string) => scope.some((p) => rel === p || rel.startsWith(`${p}/`));
  expect(named.filter(([rel]) => !covered(rel)).map(([rel, source]) => `the fleetd-build job's scope leaves out ${rel}, which ${source} reads`)).toEqual([]);
});
