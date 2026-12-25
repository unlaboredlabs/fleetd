// The desktop app's renderer hot update goes out on its own (.github/workflows/desktop-renderer.yml), never behind
// edge.yml's one build slot or CI's whole run, gated only on the checks the page needs; renderer-plan.sh gives it the
// number edge's next build takes, never above that of the build that carries it, and never lets it replace a newer
// commit's page. The build that carries it lists its commit (rollout.ts `add`, rollout_release.test.ts).
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const yaml = (name: string) => Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8")) as Record<string, any>;

const MINE = "c".repeat(40);
const OLDER = "b".repeat(40);
const NEWER = "d".repeat(40);
const minor = readFileSync(join(ROOT, ".github/release/minor"), "utf8").trim();

const scratch = () => `${process.env.TMPDIR ?? "/tmp"}/fleetd-renderer-plan-${Math.random().toString(36).slice(2)}`;
const gitEnv = (dir: string) => ({ PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.invalid" });
const git = (dir: string, ...args: string[]) => {
  const ran = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitEnv(dir) });
  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.toString()}`);
  return ran.stdout.toString().trim();
};

/** A repository with the commits ONE and TWO, and an origin beside it that holds both: made once, copied for each run. */
let made: { dir: string; one: string; two: string } | undefined;
function repository(): { dir: string; one: string; two: string } {
  if (made) return made;
  const dir = scratch();
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "rel"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "one");
  const one = git(dir, "rev-parse", "HEAD");
  git(dir, "commit", "-q", "--allow-empty", "-m", "two");
  const two = git(dir, "rev-parse", "HEAD");
  git(dir, "init", "-q", "--bare", "origin.git");
  git(dir, "remote", "add", "origin", "./origin.git");
  git(dir, "push", "-q", "origin", "main");
  return (made = { dir, one, two });
}
afterAll(() => {
  if (made) rmSync(made.dir, { recursive: true, force: true });
});

/**
 * renderer-plan.sh run for MINE against stand-ins: curl answers edge's release.json (`edge`), gh the compare API by
 * `relations` ("<base>...<head>": its status, `ONE` standing for the commit the tags are on; any other pair is
 * "diverged"), and origin holds the build tags
 * `tags` and the desktop-page-<n> tags `pages`, and main at `main`: ONE, or TWO, the commit after it. gh's refs API
 * creates a tag in origin unless it is there already, or (`taken`) another run creates it just before, or (`refused`)
 * the token can't write, or (`overtaken`) it is at another commit than main's newest, as when that one changed a
 * workflow; `moves` lands TWO on main just before the first tag. Its status, stdout and stderr, the tags it asked gh to
 * create (`created`) and the desktop-page tags origin holds after it (`after`). `release: "ONE"` runs it for the commit
 * the tags are on instead of MINE.
 */
function rendererPlan(
  args: string[],
  {
    edge,
    relations = {},
    tags = [],
    held,
    pages = [],
    taken = [],
    refused = false,
    overtaken = false,
    moves = false,
    main = "ONE",
    release = MINE,
  }: { edge?: object; relations?: Record<string, string>; tags?: number[]; held?: string; pages?: Array<number | string>; taken?: number[]; refused?: boolean; overtaken?: boolean; moves?: boolean; main?: "ONE" | "TWO"; release?: string },
): { status: number; out: string; log: string; created: string[]; after: string[] } {
  const dir = scratch();
  const env = gitEnv(dir);
  const { one, two } = repository();
  cpSync(repository().dir, dir, { recursive: true });
  const named = (text: string) => text.replace("ONE", one).replace("TWO", two);
  const ref = (name: string, sha: string) => writeFileSync(join(dir, "origin.git/refs", name), `${sha}\n`);
  ref("heads/main", named(main));
  for (const tag of tags) ref(`tags/build-${minor}.${tag}`, one);
  for (const page of pages) ref(`tags/desktop-page-${page}`, one);
  if (moves) writeFileSync(join(dir, "moves"), "");
  writeFileSync(join(dir, "taken"), taken.map((n) => `refs/tags/desktop-page-${n}\n`).join(""));
  writeFileSync(join(dir, "created"), "");
  writeFileSync(join(dir, "bin/curl"), `#!/bin/sh\nprintf '%s' '${edge === undefined ? "" : JSON.stringify(edge)}'\n`);
  for (const [pair, status] of Object.entries(relations)) writeFileSync(join(dir, "rel", named(pair).replace("...", "_")), status);
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/sh\n` +
      `if [ "$3" = POST ]; then\n` +
      `  ref=; sha=; for a in "$@"; do case "$a" in ref=*) ref="\${a#ref=}";; sha=*) sha="\${a#sha=}";; esac; done\n` +
      `  echo "$ref $sha" >> "${dir}/created"\n` +
      `  if [ -f "${dir}/moves" ]; then rm "${dir}/moves"; git -C "${dir}" push -q origin "${two}:refs/heads/main"; fi\n` +
      `  ${overtaken ? `[ "$sha" = "$(git -C "${dir}/origin.git" rev-parse refs/heads/main)" ] || { echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1; }` : ""}\n` +
      `  ${refused ? `echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1\n` : ""}` +
      `  grep -qxF "$ref" "${dir}/taken" && git -C "${dir}" push -q origin "${one}:$ref" 2>/dev/null && { echo 'gh: Reference already exists (HTTP 422)' >&2; exit 1; }\n` +
      `  git -C "${dir}" ls-remote --exit-code -q origin "$ref" >/dev/null || { git -C "${dir}" push -q origin "$sha:$ref" 2>/dev/null && exit 0; }\n` +
      `  echo 'gh: Reference already exists (HTTP 422)' >&2; exit 1\n` +
      `fi\n` +
      `case "$2" in\n` +
      `  */compare/*) pair="\${2##*/compare/}"; f="${dir}/rel/$(echo "$pair" | sed 's/\\.\\.\\./_/')"; if [ -f "$f" ]; then cat "$f"; else echo diverged; fi;;\n` +
      `  *) exit 1;;\nesac\n`,
  );
  Bun.spawnSync(["chmod", "+x", join(dir, "bin/curl"), join(dir, "bin/gh")]);
  if (held !== undefined) writeFileSync(join(dir, "held.json"), JSON.stringify({ payload: JSON.stringify({ version: held }) }));
  const ran = Bun.spawnSync(["bash", join(ROOT, ".github/release/renderer-plan.sh"), ...args.map((a) => a.replace("$DIR", dir))], {
    cwd: dir,
    env: { ...env, RELEASE_SHA: named(release), GITHUB_REPOSITORY: "o/r", GH_TOKEN: "x" },
  });
  const created = readFileSync(join(dir, "created"), "utf8").replaceAll(one, "ONE").replaceAll(two, "TWO").split("\n").filter(Boolean);
  const after = git(dir, "ls-remote", "--tags", "--refs", "origin", "refs/tags/desktop-page-*")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.replace(/^.*refs\/tags\//u, ""))
    .sort();
  rmSync(dir, { recursive: true, force: true });
  return { status: ran.exitCode, out: ran.stdout.toString().trim(), log: ran.stderr.toString(), created, after };
}

const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");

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
  const generation = (o: Parameters<typeof rendererPlan>[1] = {}) => rendererPlan(["generation"], { release: "ONE", ...o });
  // One past the highest by number, never by name; a tag that isn't a generation counts for nothing.
  expect(generation({ pages: [3, 12, 7, "0", "013", "9x"] })).toMatchObject({ status: 0, out: "13", created: ["refs/tags/desktop-page-13 ONE"] });
  // Another run took the number first: the tags are read again and the next one taken, never the same one twice.
  const raced = generation({ pages: [4], taken: [5] });
  expect(raced).toMatchObject({ status: 0, out: "6", after: ["desktop-page-4", "desktop-page-5", "desktop-page-6"] });
  expect(raced.created).toEqual(["refs/tags/desktop-page-5 ONE", "refs/tags/desktop-page-6 ONE"]);
  // A tag it can't create (no write, a server error) stops the run: no page without a generation.
  const refused = generation({ pages: [4], refused: true });
  expect(refused).toMatchObject({ status: 1, out: "", after: ["desktop-page-4"], created: ["refs/tags/desktop-page-5 ONE"] });
});

test("a page whose merge was overtaken by one that changed a workflow still takes its generation, and goes out", () => {
  // As on Dec 24: ten seconds after the merge, another changed workflows, and GitHub refused the page's tag at the
  // first. The tag goes on main's newest commit, so the page needs no newer run, which only app/desktop would start.
  const relations = { "ONE...TWO": "ahead" };
  const page = { release: "ONE", overtaken: true, relations };
  expect(rendererPlan(["generation"], { ...page, main: "TWO", pages: [4] })).toMatchObject({ status: 0, out: "5", created: ["refs/tags/desktop-page-5 TWO"] });
  // Main moved between the read and the tag: the tag is tried again where main is now.
  expect(rendererPlan(["generation"], { ...page, moves: true, pages: [4] })).toMatchObject({
    status: 0,
    out: "5",
    created: ["refs/tags/desktop-page-5 ONE", "refs/tags/desktop-page-5 TWO"],
  });
  // The publish takes a tag at a later commit of main as this page's.
  expect(rendererPlan(["latest", "5"], { release: MINE, pages: [3, 5], relations: { [`${MINE}...ONE`]: "ahead" } }).status).toBe(0);
  // A token that can't write is refused at main's newest commit too: an error, overtaken or not.
  const refused = rendererPlan(["generation"], { ...page, main: "TWO", refused: true, pages: [4] });
  expect(refused).toMatchObject({ status: 1, out: "", after: ["desktop-page-4"] });
  expect(refused.log).toContain("::error::couldn't create the desktop-page-5 tag");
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
  // The newest tag, but at a commit that doesn't hold this one.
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
  expect(guard).toBeLessThan(run.indexOf("release/replace.sh edge"));
  const latest = run.indexOf('.github/release/renderer-plan.sh latest "$GENERATION"');
  expect(latest).toBeGreaterThan(guard);
  expect(latest).toBeLessThan(run.indexOf("release/replace.sh edge"));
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
