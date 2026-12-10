// The desktop app's renderer hot update goes out on its own (.github/workflows/desktop-renderer.yml), never behind
// edge.yml's one build slot or CI's whole run, gated only on the checks the page needs; renderer-plan.sh gives it the
// number edge's next build takes, never above that of the build that carries it, and never lets it replace a newer
// commit's page. The build that carries it lists its commit (rollout.ts `add`, rollout_release.test.ts).
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appCommits } from "../../.github/release/rollout.ts";
import { pulled } from "../../app/desktop/src/main/update-stage.ts";

const ROOT = join(import.meta.dir, "../..");
const yaml = (name: string) => Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8")) as Record<string, any>;

test("the renderer hot update has a workflow of its own, waiting only on the desktop app's checks", () => {
  const w = yaml("desktop-renderer.yml");
  expect(w.on.push).toEqual({ branches: ["main"], paths: ["app/desktop/**"] });
  // Not edge's build slot: a group of its own, never cancelled on main.
  const group = String(w.concurrency.group);
  expect(group).not.toContain("release-edge");
  expect(group).toContain("'desktop-renderer'");
  expect(String(w.concurrency["cancel-in-progress"])).toContain("github.ref != 'refs/heads/main'");
  // The publish waits for its build and the page's checks, and nothing of CI's run.
  expect(w.jobs.publish.needs).toEqual(["plan", "check", "build"]);
  expect(JSON.stringify(w)).not.toContain("wait-ci.sh");
  const checks = (w.jobs.check.steps as { run?: string }[]).map((s) => s.run).filter(Boolean);
  expect(checks).toContain("pnpm typecheck");
  expect(checks).toContain("pnpm test");
  // Only main publishes; a pull request builds and checks.
  expect(w.jobs.publish.if).toBe("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  expect(w.jobs.build.if).toBe("needs.plan.outputs.version != 'skip'");
  // Its main and preload are built as every desktop build's (the bundle's contract).
  const release = yaml("build-release.yml").env as Record<string, string>;
  for (const [name, value] of Object.entries(release).filter(([n]) => n.startsWith("MAIN_VITE_"))) {
    expect([name, w.env[name]]).toEqual([name, value]);
  }
  expect(Object.keys(w.env).filter((n) => n.startsWith("MAIN_VITE_"))).toEqual(Object.keys(release).filter((n) => n.startsWith("MAIN_VITE_")));
});

const MINE = "c".repeat(40);
const OLDER = "b".repeat(40);
const NEWER = "d".repeat(40);
const minor = readFileSync(join(ROOT, ".github/release/minor"), "utf8").trim();

/**
 * renderer-plan.sh run for MINE against stand-ins: curl answers edge's release.json (`edge`), gh the compare API by
 * `relations` ("<base>...<head>": its status, `ONE` standing for the commit the tags are on; any other pair is
 * "diverged") and edge.yml's running builds (`running`, which it no longer asks), and origin holds the build tags
 * `tags`. Its status, stdout and stderr.
 */
function rendererPlan(
  args: string[],
  { edge, relations = {}, running = [], tags = [], held }: { edge?: object; relations?: Record<string, string>; running?: string[]; tags?: number[]; held?: string },
): { status: number; out: string; log: string } {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/fleetd-renderer-plan-${Math.random().toString(36).slice(2)}`;
  const env = { PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.invalid" };
  const run = (a: string[]) => Bun.spawnSync(a, { cwd: dir, env }).stdout.toString().trim();
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "rel"), { recursive: true });
  run(["git", "init", "-q", "-b", "main"]);
  run(["git", "commit", "-q", "--allow-empty", "-m", "one"]);
  const one = run(["git", "rev-parse", "HEAD"]);
  run(["git", "init", "-q", "--bare", `${dir}/origin.git`]);
  run(["git", "remote", "add", "origin", `${dir}/origin.git`]);
  for (const t of tags) run(["git", "push", "-q", "origin", `${one}:refs/tags/build-${minor}.${t}`]);
  writeFileSync(join(dir, "bin/curl"), `#!/bin/sh\nprintf '%s' '${edge === undefined ? "" : JSON.stringify(edge)}'\n`);
  for (const [pair, status] of Object.entries(relations)) writeFileSync(join(dir, "rel", pair.replace("ONE", one).replace("...", "_")), status);
  writeFileSync(join(dir, "running"), running.map((r) => r.replace("ONE", one)).join("\n"));
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/sh\ncase "$2" in\n` +
      `  */compare/*) pair="\${2##*/compare/}"; f="${dir}/rel/$(echo "$pair" | sed 's/\\.\\.\\./_/')"; if [ -f "$f" ]; then cat "$f"; else echo diverged; fi;;\n` +
      `  */edge.yml/runs*) cat "${dir}/running";;\n` +
      `  *) exit 1;;\nesac\n`,
  );
  Bun.spawnSync(["chmod", "+x", join(dir, "bin/curl"), join(dir, "bin/gh")]);
  if (held !== undefined) writeFileSync(join(dir, "held.json"), JSON.stringify({ payload: JSON.stringify({ version: held }) }));
  const ran = Bun.spawnSync(["bash", join(ROOT, ".github/release/renderer-plan.sh"), ...args.map((a) => a.replace("$DIR", dir))], {
    cwd: dir,
    env: { ...env, RELEASE_SHA: MINE, GITHUB_REPOSITORY: "o/r", GH_TOKEN: "x" },
  });
  rmSync(dir, { recursive: true, force: true });
  return { status: ran.exitCode, out: ran.stdout.toString().trim(), log: ran.stderr.toString() };
}

const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");

test("a renderer hot update takes the number edge's next build takes, never one above its own build's", () => {
  const edge = { commit: OLDER, build: `${minor}.5` };
  // Nothing building: the number after the newest build's, as build-release.yml's plan gives the next build.
  expect(rendererPlan(["version"], { edge, tags: [4, 5] }).out).toBe(`${minor}.6+${day}.ccccccc`);
  // Edge's own build counts when its tag is missing.
  expect(rendererPlan(["version"], { edge: { commit: OLDER, build: `${minor}.7` }, tags: [4, 5] }).out).toBe(`${minor}.8+${day}.ccccccc`);
  // An older commit's build still running, its tag already made (publish.sh tags it, then publishes for minutes): it
  // has its number, and this commit's build takes the next, this page's. Counted once, never twice.
  const tagged = rendererPlan(["version"], { edge, tags: [6], running: ["ONE"], relations: { [`ONE...${MINE}`]: "ahead" } });
  expect(tagged.out).toBe(`${minor}.7+${day}.ccccccc`);
  // One not tagged yet takes this number first: the page goes out under it, below its own build's (that build lists it).
  expect(rendererPlan(["version"], { edge, tags: [5], running: [OLDER], relations: { [`${OLDER}...${MINE}`]: "ahead" } }).out).toBe(`${minor}.6+${day}.ccccccc`);
  // Edge's build already holds this commit: its app carries the page, and nothing is built.
  expect(rendererPlan(["version"], { edge: { commit: NEWER, build: `${minor}.6` }, tags: [6], relations: { [`${MINE}...${NEWER}`]: "ahead" } }).out).toBe("skip");
  expect(rendererPlan(["version"], { edge: { commit: MINE, build: `${minor}.6` }, tags: [6], relations: { [`${MINE}...${MINE}`]: "identical" } }).out).toBe("skip");
});

test("a page goes with the pull of the build that holds its commit, when edge batched its commit or the day turned", () => {
  // The page of c, as renderer-plan.sh gives it, and the versions the build carrying c can have (build-release.yml's
  // plan: the same next number, its own commit and day).
  const page = rendererPlan(["version"], { edge: { commit: OLDER, build: `${minor}.5` }, tags: [5] }).out;
  expect(page).toBe(`${minor}.6+${day}.ccccccc`);
  const at = "2026-12-11T10:00:00Z";
  const change = (commit: string, areas = ["app"]) => ({ commit, areas });
  for (const [why, version, range] of [
    ["the same commit's build", page, [change(MINE), change(OLDER)]],
    ["a newer commit's build that carries c (edge.yml builds the newest waiting commit)", `${minor}.6+${day}.ddddddd`, [change(NEWER, ["hub"]), change(MINE), change(OLDER)]],
    ["the same commit's build after midnight", `${minor}.6+29991231.ccccccc`, [change(MINE), change(OLDER)]],
  ] as const) {
    const commits = appCommits([...range]);
    expect([why, commits.includes(MINE)]).toEqual([why, true]);
    expect([why, pulled({ builds: [{ appVersion: version, appCommits: commits }] }, page)]).toEqual([why, false]);
    expect([why, pulled({ builds: [{ appVersion: version, appCommits: commits, pulledAt: at }] }, page)]).toEqual([why, true]);
    expect([why, pulled({ builds: [{ appVersion: version, appCommits: commits, appPulledAt: at }] }, page)]).toEqual([why, true]);
  }
  // Only the commits that changed the app are listed; a build without c (the one before it) doesn't carry it.
  expect(appCommits([change(NEWER, ["hub", "other"]), change(MINE)])).toEqual([MINE]);
  expect(pulled({ builds: [{ appVersion: `${minor}.5+${day}.${OLDER.slice(0, 7)}`, appCommits: [OLDER], pulledAt: at }] }, page)).toBe(false);
});

test("a renderer hot update never replaces a newer commit's page", () => {
  const edge = { commit: OLDER, build: `${minor}.5` };
  const page = (sha: string) => `${minor}.6+${day}.${sha.slice(0, 7)}`;
  const publishable = (held: string | undefined, relations: Record<string, string>, e: object = edge) =>
    rendererPlan(["publishable", "$DIR/held.json"], { edge: e, held, relations }).status;
  // No page yet, or an older commit's: this one goes up.
  expect(publishable(undefined, {})).toBe(0);
  expect(publishable(page(OLDER), { [`${MINE}...bbbbbbb`]: "behind" })).toBe(0);
  // The same commit's (a re-run), or a newer one's: it stays.
  expect(publishable(page(MINE), { [`${MINE}...ccccccc`]: "identical" })).not.toBe(0);
  expect(publishable(page(NEWER), { [`${MINE}...ddddddd`]: "ahead" })).not.toBe(0);
  // Commits that can't be placed on one line: it stays, and says so.
  expect(publishable(page(NEWER), {})).not.toBe(0);
  // A build that holds this commit was tagged while this one built: its app carries the page already.
  const tagged = rendererPlan(["publishable", "$DIR/held.json"], { edge, held: page(OLDER), tags: [6], relations: { [`${MINE}...bbbbbbb`]: "behind", [`${MINE}...ONE`]: "ahead" } });
  expect([tagged.status, tagged.log]).toEqual([1, expect.stringContaining("newest build tag")]);
  // Edge's full build landed while this one built, holding its commit.
  expect(publishable(page(OLDER), { [`${MINE}...bbbbbbb`]: "behind", [`${MINE}...${NEWER}`]: "ahead" }, { commit: NEWER })).not.toBe(0);
});
