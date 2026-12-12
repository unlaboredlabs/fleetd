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
  // The publish waits for its generation, its build and the page's checks, and nothing of CI's run.
  expect(w.jobs.publish.needs).toEqual(["plan", "sequence", "check", "build"]);
  expect(JSON.stringify(w)).not.toContain("wait-ci.sh");
  const checks = (w.jobs.check.steps as { run?: string }[]).map((s) => s.run).filter(Boolean);
  expect(checks).toContain("pnpm typecheck");
  expect(checks).toContain("pnpm test");
  // Only main publishes; a pull request builds and checks.
  expect(w.jobs.publish.if).toBe("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  // A pull request's build runs without a generation; a failed one stops main's.
  expect(w.jobs.build.needs).toEqual(["plan", "sequence"]);
  expect(w.jobs.build.if).toBe("${{ !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.version != 'skip' && needs.sequence.result != 'failure' }}");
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
 * `tags` and the desktop-page-<n> tags `pages`. gh's refs API creates a tag in origin unless it is there already, or
 * (`taken`) another run creates it just before, or (`refused`) the token can't write. Its status, stdout and stderr, the
 * tags it asked gh to create (`created`) and the desktop-page tags origin holds after it (`after`). `release: "ONE"` runs
 * it for the commit the tags are on instead of MINE.
 */
function rendererPlan(
  args: string[],
  {
    edge,
    relations = {},
    running = [],
    tags = [],
    held,
    pages = [],
    taken = [],
    refused = false,
    release = MINE,
  }: { edge?: object; relations?: Record<string, string>; running?: string[]; tags?: number[]; held?: string; pages?: Array<number | string>; taken?: number[]; refused?: boolean; release?: string },
): { status: number; out: string; log: string; created: string[]; after: string[] } {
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
  for (const p of pages) run(["git", "push", "-q", "origin", `${one}:refs/tags/desktop-page-${p}`]);
  writeFileSync(join(dir, "taken"), taken.map((n) => `refs/tags/desktop-page-${n}\n`).join(""));
  writeFileSync(join(dir, "created"), "");
  writeFileSync(join(dir, "bin/curl"), `#!/bin/sh\nprintf '%s' '${edge === undefined ? "" : JSON.stringify(edge)}'\n`);
  for (const [pair, status] of Object.entries(relations)) writeFileSync(join(dir, "rel", pair.replace("ONE", one).replace("...", "_")), status);
  writeFileSync(join(dir, "running"), running.map((r) => r.replace("ONE", one)).join("\n"));
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/sh\n` +
      `if [ "$3" = POST ]; then\n` +
      `  ref=; sha=; for a in "$@"; do case "$a" in ref=*) ref="\${a#ref=}";; sha=*) sha="\${a#sha=}";; esac; done\n` +
      `  echo "$ref $sha" >> "${dir}/created"\n` +
      `  ${refused ? `echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1\n` : ""}` +
      `  grep -qxF "$ref" "${dir}/taken" && git -C "${dir}" push -q origin "${one}:$ref" 2>/dev/null && { echo 'gh: Reference already exists (HTTP 422)' >&2; exit 1; }\n` +
      `  git -C "${dir}" ls-remote --exit-code -q origin "$ref" >/dev/null || { git -C "${dir}" push -q origin "${one}:$ref" 2>/dev/null && exit 0; }\n` +
      `  echo 'gh: Reference already exists (HTTP 422)' >&2; exit 1\n` +
      `fi\n` +
      `case "$2" in\n` +
      `  */compare/*) pair="\${2##*/compare/}"; f="${dir}/rel/$(echo "$pair" | sed 's/\\.\\.\\./_/')"; if [ -f "$f" ]; then cat "$f"; else echo diverged; fi;;\n` +
      `  */edge.yml/runs*) cat "${dir}/running";;\n` +
      `  *) exit 1;;\nesac\n`,
  );
  Bun.spawnSync(["chmod", "+x", join(dir, "bin/curl"), join(dir, "bin/gh")]);
  if (held !== undefined) writeFileSync(join(dir, "held.json"), JSON.stringify({ payload: JSON.stringify({ version: held }) }));
  const ran = Bun.spawnSync(["bash", join(ROOT, ".github/release/renderer-plan.sh"), ...args.map((a) => a.replace("$DIR", dir))], {
    cwd: dir,
    env: { ...env, RELEASE_SHA: release.replace("ONE", one), GITHUB_REPOSITORY: "o/r", GH_TOKEN: "x" },
  });
  const created = readFileSync(join(dir, "created"), "utf8").split("\n").filter(Boolean);
  const after = run(["git", "ls-remote", "--tags", "--refs", "origin", "refs/tags/desktop-page-*"])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.replace(/^.*refs\/tags\//u, ""))
    .sort();
  rmSync(dir, { recursive: true, force: true });
  return { status: ran.exitCode, out: ran.stdout.toString().trim(), log: ran.stderr.toString(), created, after };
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

test("each page main publishes takes a generation above every one before: the next desktop-page tag, never one reused", () => {
  const generation = (o: Parameters<typeof rendererPlan>[1] = {}) => rendererPlan(["generation"], o);
  // The first page: generation 1, tagged at its commit.
  expect(generation()).toMatchObject({ status: 0, out: "1", created: [`refs/tags/desktop-page-1 ${MINE}`], after: ["desktop-page-1"] });
  // One past the highest by number, never by name; a tag that isn't a generation counts for nothing.
  expect(generation({ pages: [3, 12, 7, "0", "013", "9x"] })).toMatchObject({ status: 0, out: "13", created: [`refs/tags/desktop-page-13 ${MINE}`] });
  // Another run took the number first: the tags are read again and the next one taken, never the same one twice.
  const raced = generation({ pages: [4], taken: [5] });
  expect(raced).toMatchObject({ status: 0, out: "6", after: ["desktop-page-4", "desktop-page-5", "desktop-page-6"] });
  expect(raced.created).toEqual([`refs/tags/desktop-page-5 ${MINE}`, `refs/tags/desktop-page-6 ${MINE}`]);
  expect(raced.log).toContain("desktop-page-5 is already taken");
  // A tag it can't create (no write, a server error) stops the run: no page without a generation.
  const refused = generation({ pages: [4], refused: true });
  expect(refused).toMatchObject({ status: 1, out: "", after: ["desktop-page-4"] });
  expect(refused.log).toContain("couldn't create the desktop-page-5 tag: gh: Resource not accessible by integration (HTTP 403)");
});

test("a page goes out only while its generation is the newest reserved, whatever edge's renderer.json says", () => {
  const latest = (generation: number, o: Parameters<typeof rendererPlan>[1]) => rendererPlan(["latest", String(generation)], { release: "ONE", ...o });
  // The first page, and a page whose generation the run before it left a gap below.
  expect(latest(1, { pages: [1] }).status).toBe(0);
  expect(latest(5, { pages: [3, 5] }).status).toBe(0);
  // A re-run of only failed jobs still holds 2 while later runs reserved 3 and 4 (and may have published them, their
  // renderer.json since lost to a failed upload): it doesn't go out.
  const stale = latest(2, { pages: [2, 3, 4] });
  expect(stale.status).toBe(1);
  expect(stale.log).toContain("generation 2 isn't the newest reserved (desktop-page-4)");
  // The newest tag, but another commit's.
  expect(latest(5, { pages: [5], release: MINE }).status).toBe(1);
  expect(latest(5, { pages: [] }).status).toBe(1);
});

test("main publishes only a sequenced page, its generation taken where nothing of npm's runs", () => {
  const w = yaml("desktop-renderer.yml");
  const sequence = w.jobs.sequence;
  expect(sequence.needs).toBe("plan");
  expect(sequence.if).toBe("needs.plan.outputs.version != 'skip' && github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  expect(sequence.permissions).toEqual({ contents: "write" });
  expect(JSON.stringify(sequence.steps)).not.toMatch(/pnpm|npm |setup-node/u);
  expect(sequence.steps.at(-1).run).toContain(".github/release/renderer-plan.sh generation");
  // The build, which runs npm's packages, never holds a token that writes.
  expect(w.jobs.build.permissions).toBeUndefined();
  expect(w.permissions).toEqual({ contents: "read" });
  expect(w.jobs.build.env.GENERATION).toBe("${{ needs.sequence.outputs.generation }}");
  const build = (w.jobs.build.steps as { run?: string }[]).map((s) => s.run ?? "").join("\n");
  expect(build).toContain('pack out "$FLEETD_VERSION" "$RUNNER_TEMP/renderer" ${GENERATION:+--generation "$GENERATION" --commit "$GITHUB_SHA"}');
  // The publish signs and puts up only the page of this run's generation and commit.
  const publish = (w.jobs.publish.steps as { name?: string; run?: string; env?: Record<string, string> }[]).find((s) => s.name === "Publish");
  expect(publish?.env?.GENERATION).toBe("${{ needs.sequence.outputs.generation }}");
  const run = publish?.run ?? "";
  const guard = run.indexOf('if [ "$generation" != "$GENERATION" ]');
  expect(guard).toBeGreaterThan(run.indexOf("renderer-plan.sh publishable"));
  expect(guard).toBeLessThan(run.indexOf("gh release upload"));
  const latest = run.indexOf('.github/release/renderer-plan.sh latest "$GENERATION"');
  expect(latest).toBeGreaterThan(guard);
  expect(latest).toBeLessThan(run.indexOf("gh release upload"));
});

test("the publish refuses a page that isn't this run's generation and commit, or not above the page edge serves", () => {
  const w = yaml("desktop-renderer.yml");
  const publish = (w.jobs.publish.steps as { name?: string; run?: string }[]).find((s) => s.name === "Publish")?.run ?? "";
  // The step as the workflow runs it, up to the upload, with edge's release and the plan's checks faked.
  const upTo = publish.slice(0, publish.indexOf('archive="$(jq -r .file'));
  const dir = `${process.env.TMPDIR ?? "/tmp"}/fleetd-renderer-guard-${Math.random().toString(36).slice(2)}`;
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, ".github/release"), { recursive: true });
  mkdirSync(join(dir, "renderer"), { recursive: true });
  writeFileSync(join(dir, ".github/release/renderer-plan.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/sh
case "$1 $2" in
  "release view") [ -z "$VIEW_FAILS" ] || exit 1; echo renderer-x.bin; [ ! -f "$HELD" ] || echo renderer.json ;;
  "release download") while [ "$1" != -O ]; do shift; done; cp "$HELD" "$2" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const ran = (payload: object, o: { generation?: string; held?: object; viewFails?: boolean } = {}) => {
    rmSync(join(dir, "held.json"), { force: true });
    rmSync(join(dir, "served.json"), { force: true });
    if (o.held !== undefined) writeFileSync(join(dir, "served.json"), JSON.stringify({ payload: JSON.stringify(o.held) }));
    writeFileSync(join(dir, "renderer/payload.json"), JSON.stringify(payload));
    const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${upTo}\necho ok`], {
      cwd: dir,
      env: {
        PATH: `${dir}/bin:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: "o/r",
        HELD: join(dir, "served.json"),
        GENERATION: o.generation ?? "7",
        RELEASE_SHA: MINE,
        VIEW_FAILS: o.viewFails === true ? "1" : "",
      },
    });
    return { out: r.stdout.toString().trim(), status: r.exitCode };
  };
  const page = { version: "1", generation: 7, commit: MINE };
  expect(ran(page)).toEqual({ out: "ok", status: 0 });
  expect(ran(page, { held: { version: "0", generation: 6, commit: OLDER } }).out).toBe("ok");
  expect(ran(page, { held: { version: "0" } }).out).toBe("ok");
  expect(ran({ version: "1" }).out).toContain("::error::the page isn't sequenced as generation 7");
  expect(ran({ version: "1", generation: 6, commit: MINE }).out).toContain("::error::");
  expect(ran({ version: "1", generation: 7, commit: NEWER }).out).toContain("::error::");
  expect(ran({ version: "1" }, { generation: "" }).out).toContain("::error::");
  // A re-run of only the failed jobs keeps its first attempt's generation, 2, while an older commit's full re-run has
  // published 3 since: apps that took 3 would refuse 2, so it doesn't go out.
  const stale = ran({ version: "1", generation: 2, commit: MINE }, { generation: "2", held: { version: "0", generation: 3, commit: OLDER } });
  expect(stale.status).toBe(1);
  expect(stale.out).toContain("::error::edge serves generation 3, not below this run's 2");
  expect(ran(page, { held: { version: "0", generation: 7, commit: OLDER } }).status).toBe(1);
  expect(ran(page, { held: { version: "0", generation: "x", commit: OLDER } }).status).toBe(1);
  // Edge's release unread is no proof it serves nothing newer.
  expect(ran(page, { held: { version: "0", generation: 9, commit: OLDER }, viewFails: true }).status).not.toBe(0);
  rmSync(dir, { recursive: true, force: true });
});
