// The release pipeline's own supply chain (.github/workflows, .github/actions). Its jobs hold what every install
// trusts: the token that writes the edge release (the CLI's updater and the installer take that release's own
// checksums as the truth) and the keys that sign the apps and their updates.
//
// An action named by a tag is whatever its repository's owner, or whoever took that repository over, points the tag
// at next: a moved `v2` runs in the publish job with the release's write token on the next merge. So an action from
// outside GitHub's own `actions` organization is named by its commit, which can't move, with the tag beside it as a
// comment. And a value read from a release's files or a step's output goes into a script through `env`, never written
// into the script's text, where its quotes and `$(...)` would be shell.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "../..");

const yamlUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return yamlUnder(path);
    return /\.ya?ml$/u.test(name) ? [path] : [];
  });

type Step = { uses?: string; run?: string };
type Doc = { jobs?: Record<string, { uses?: string; steps?: Step[] }>; runs?: { steps?: Step[] } };

const FILES = [...yamlUnder(join(ROOT, ".github/workflows")), ...yamlUnder(join(ROOT, ".github/actions"))].map((path) => {
  const doc = Bun.YAML.parse(readFileSync(path, "utf8")) as Doc;
  const jobs = Object.values(doc.jobs ?? {});
  return { name: relative(ROOT, path), steps: [...jobs.flatMap((j) => j.steps ?? []), ...(doc.runs?.steps ?? [])], calls: jobs.flatMap((j) => (j.uses === undefined ? [] : [j.uses])) };
});

test("the workflows are read", () => {
  expect(FILES.length).toBeGreaterThan(10);
  expect(FILES.flatMap((f) => f.steps).filter((s) => s.uses !== undefined).length).toBeGreaterThan(100);
});

test("an action from outside GitHub's own is named by its commit, never by a tag that can move", () => {
  const movable = FILES.flatMap((f) =>
    [...f.steps.flatMap((s) => (s.uses === undefined ? [] : [s.uses])), ...f.calls]
      // This repository's own actions and workflows, at the commit that runs, and GitHub's own.
      .filter((uses) => !uses.startsWith("./") && !uses.startsWith("actions/"))
      .filter((uses) => !/@[0-9a-f]{40}$/u.test(uses))
      .map((uses) => `${f.name}: ${uses}`),
  );
  expect(movable).toEqual([]);
});

test("no step output, event payload or input is written into a script's text", () => {
  // What a workflow's own author fixes (the matrix, the event's name, a boolean or constant input) is not data.
  const fixed = /^(?:matrix\.[\w-]+|github\.event_name|inputs\.(?:macos|packs))$/u;
  const inlined = FILES.flatMap((f) =>
    f.steps.flatMap((s) =>
      [...(s.run ?? "").matchAll(/\$\{\{([^}]*)\}\}/gu)]
        .map((m) => (m[1] ?? "").trim())
        .filter((expr) => !fixed.test(expr))
        .map((expr) => `${f.name}: ${expr}`),
    ),
  );
  expect(inlined).toEqual([]);
});
