// The desktop app's renderer hot update goes out on its own (.github/workflows/desktop-renderer.yml), never behind
// edge.yml's one build slot or CI's whole run, gated only on the checks the page needs; renderer-plan.sh gives it the
// version edge's build of its commit will have, and never lets it replace a newer commit's page.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
 * `relations` ("<base>...<head>": its status; any other pair is "diverged") and edge.yml's running builds (`running`),
 * and origin holds the build tags `tags`. Its status, stdout and stderr.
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
  for (const [pair, status] of Object.entries(relations)) writeFileSync(join(dir, "rel", pair.replace("...", "_")), status);
  writeFileSync(join(dir, "running"), running.join("\n"));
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

test("a renderer hot update takes the number edge's build of its commit will have", () => {
  const edge = { commit: OLDER, build: `${minor}.5` };
  // Nothing building: the number after the newest build's.
  expect(rendererPlan(["version"], { edge, tags: [4, 5] }).out).toBe(`${minor}.6+${day}.ccccccc`);
  // Edge's own build counts when its tag is missing.
  expect(rendererPlan(["version"], { edge: { commit: OLDER, build: `${minor}.7` }, tags: [4, 5] }).out).toBe(`${minor}.8+${day}.ccccccc`);
  // An older commit's build running takes that number: this commit's build comes after it.
  const behind = rendererPlan(["version"], { edge, tags: [5], running: [OLDER], relations: { [`${OLDER}...${MINE}`]: "ahead" } });
  expect(behind.out).toBe(`${minor}.7+${day}.ccccccc`);
  // A running build of this commit, or of a newer one that holds it, carries this page: no step.
  expect(rendererPlan(["version"], { edge, tags: [5], running: [MINE] }).out).toBe(`${minor}.6+${day}.ccccccc`);
  expect(rendererPlan(["version"], { edge, tags: [5], running: [NEWER], relations: { [`${NEWER}...${MINE}`]: "behind" } }).out).toBe(`${minor}.6+${day}.ccccccc`);
  // Edge's build already holds this commit: its app carries the page, and nothing is built.
  expect(rendererPlan(["version"], { edge: { commit: NEWER, build: `${minor}.6` }, tags: [6], relations: { [`${MINE}...${NEWER}`]: "ahead" } }).out).toBe("skip");
  expect(rendererPlan(["version"], { edge: { commit: MINE, build: `${minor}.6` }, tags: [6], relations: { [`${MINE}...${MINE}`]: "identical" } }).out).toBe("skip");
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
  // Edge's full build landed while this one built, holding its commit.
  expect(publishable(page(OLDER), { [`${MINE}...bbbbbbb`]: "behind", [`${MINE}...${NEWER}`]: "ahead" }, { commit: NEWER })).not.toBe(0);
});
