// The number an edge build goes out under and whether it is needed (.github/release/edge-plan.sh), on repositories made
// here. Builds of main run side by side, so the number is the commit's place in main's history: two builds never get the
// same one, a later commit's is always higher, and it never goes down.
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";

const home = tempHome();
afterAll(home.done);
const ROOT = join(import.meta.dir, "../..");
const SCRIPT = join(ROOT, ".github/release/edge-plan.sh");
const minor = readFileSync(join(ROOT, ".github/release/minor"), "utf8").trim();
const env = { PATH: `${home.dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home.dir, TMPDIR: home.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.invalid" };
const git = (dir: string, ...args: string[]) => {
  const ran = Bun.spawnSync(["git", ...args], { cwd: dir, env });
  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.toString()}`);
  return ran.stdout.toString().trim();
};

// main: six commits, the app changed by the second and third (the third undoes the second), and an origin that has it.
const main = join(home.dir, "main");
mkdirSync(join(main, "app/desktop"), { recursive: true });
mkdirSync(join(home.dir, "bin"));
git(main, "init", "-q", "-b", "main");
const commits: string[] = [];
for (const [i, app] of [undefined, "changed", "as before", undefined, undefined, undefined].entries()) {
  if (app !== undefined) writeFileSync(join(main, "app/desktop/page.ts"), app === "changed" ? "changed\n" : "");
  git(main, "add", "-A");
  git(main, "commit", "-q", "--allow-empty", "-m", String(i + 1));
  commits.push(git(main, "rev-parse", "HEAD"));
}
git(home.dir, "clone", "-q", "--bare", main, "origin.git");
git(home.dir, "-C", "origin.git", "config", "uploadpack.allowFilter", "true");
git(main, "remote", "add", "origin", `file://${home.dir}/origin.git`);
// gh: the two questions the script asks, answered from main's history, and edge's rollout, unless SILENT.
writeFileSync(
  join(home.dir, "bin/gh"),
  `#!/usr/bin/env bash
[ -z "\${SILENT:-}" ] || exit 1
at() { git -C "${main}" "$@"; }
if [ "$1 $2 $3" = "release download edge" ]; then
  while [ "$1" != -D ]; do shift; done
  cp "${home.dir}"/lists/rollout.* "$2" 2>/dev/null || { echo "no assets match the file pattern" >&2; exit 1; }
  exit
fi
case "$2" in
  */compare/*) pair="\${2##*/compare/}"; base="\${pair%...*}"; head="\${pair#*...}"
    at cat-file -e "$base" 2>/dev/null && at cat-file -e "$head" 2>/dev/null || exit 1
    if [ "$base" = "$head" ]; then echo identical; elif at merge-base --is-ancestor "$base" "$head"; then echo ahead
    elif at merge-base --is-ancestor "$head" "$base"; then echo behind; else echo diverged; fi ;;
  */commits\\?sha=*) sha="\${2#*sha=}"; at log -1 --format=%H "\${sha%%&*}" -- app/desktop ;;
  *) exit 1 ;;
esac
`,
  { mode: 0o755 },
);

/** edge-plan.sh run for the `n`th commit (from 1), in `cwd`: its status, what it printed and what it said. */
function plan(n: number, args: string[], { cwd = main, edge, more = {}, script = SCRIPT }: { cwd?: string; edge?: object; more?: Record<string, string>; script?: string } = {}) {
  const held = join(home.dir, "edge.json");
  writeFileSync(held, JSON.stringify(edge ?? {}));
  const ran = Bun.spawnSync(["bash", script, ...args, ...(args[0] === "number" ? [] : [held])], { cwd, env: { ...env, RELEASE_SHA: commits[n - 1]!, GITHUB_REPOSITORY: "o/r", GH_TOKEN: "x", ...more } });
  return { status: ran.exitCode, out: ran.stdout.toString().trim(), said: ran.stderr.toString() };
}
const number = (n: number, cwd = main) => plan(n, ["number"], { cwd });
/** Origin's build tags, `<number>: <nth commit>`, for the test's length; edge's rollout lists them, or `listed`: what
 * the plain and the signed file say. */
function tagged(tags: Record<string, number>, run: () => void, listed: { plain?: string[]; signed?: string[] } = { plain: Object.keys(tags) }) {
  const origin = join(home.dir, "origin.git");
  const lists = join(home.dir, "lists");
  mkdirSync(lists);
  const list = (builds: string[]) => `${JSON.stringify({ builds: builds.map((build) => ({ build })) }, null, 2)}\n`;
  if (listed.plain) writeFileSync(join(lists, "rollout.json"), list(listed.plain));
  if (listed.signed) writeFileSync(join(lists, "rollout.signed"), `fleetd rollout v1\nc2lnbmF0dXJl\n${list(listed.signed)}`);
  for (const [build, n] of Object.entries(tags)) git(origin, "update-ref", `refs/tags/build-${build}`, commits[n - 1]!);
  try {
    run();
  } finally {
    rmSync(lists, { recursive: true });
    for (const build of Object.keys(tags)) git(origin, "update-ref", "-d", `refs/tags/build-${build}`);
  }
}

test("a build's number is its commit's place in main's history: later is higher, and the same commit's is the same", () => {
  expect(commits.map((_, i) => number(i + 1).out)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `${minor}.${n}`));
  // Run again, and from a checkout of an older commit: the same.
  expect(number(3).out).toBe(`${minor}.3`);
});

test("a checkout without main's whole history fetches it, and fails when it can't rather than count a small number", () => {
  const shallow = join(home.dir, "shallow");
  git(home.dir, "clone", "-q", "--depth=1", `file://${home.dir}/origin.git`, "shallow");
  expect(git(shallow, "rev-list", "--count", "HEAD")).toBe("1");
  const cut = join(home.dir, "cut");
  cpSync(shallow, cut, { recursive: true });
  expect(number(6, shallow)).toMatchObject({ status: 0, out: `${minor}.6` });
  git(cut, "remote", "set-url", "origin", `file://${home.dir}/nowhere.git`);
  expect(plan(6, ["number"], { cwd: cut, more: { NET_TRY: "2" } })).toEqual({ status: 1, out: "", said: expect.stringContaining("doesn't have main's whole history") });
});

test("a commit builds once, and an older one not after a later one's build is out", () => {
  const verdict = (n: number, edge?: object) => plan(n, ["verdict", `${minor}.${n}`], { edge });
  expect(verdict(4)).toMatchObject({ status: 0, out: "build" });
  tagged({ [`${minor}.3`]: 3 }, () => {
    expect([verdict(4).out, verdict(3).out, verdict(2).out]).toEqual(["build", "out", "older"]);
    // Edge's own build counts, should its tag be missing.
    expect(verdict(4, { build: `${minor}.5`, commit: commits[4] }).out).toBe("older");
  });
  // Day-numbered builds, from before 0.MINOR.PATCH, are no higher: hubs read them as older (version.ts).
  tagged({ "2026.11.23.7": 2 }, () => expect(verdict(4, { build: "2026.11.23.8", commit: commits[2] }).out).toBe("build"));
});

test("a build whose publish failed before it was listed is built again, and an older commit still builds meanwhile", () => {
  const verdict = (n: number, edge?: object) => plan(n, ["verdict", `${minor}.${n}`], { edge });
  const before = { build: `${minor}.3`, commit: commits[2] };
  const tags = { [`${minor}.3`]: 3, [`${minor}.5`]: 5 };
  tagged(tags, () => expect([5, 4, 3].map((n) => verdict(n, before).out)).toEqual(["build", "build", "out"]), { plain: [`${minor}.3`], signed: [`${minor}.3`] });
  // Listed by a publish that failed right after, before edge's release.json or even the plain list said so: it is out.
  for (const signed of [undefined, [`${minor}.5`, `${minor}.3`]]) {
    tagged(tags, () => expect([5, 4].map((n) => verdict(n, before).out)).toEqual(["out", "older"]), { plain: signed ? [`${minor}.3`] : [`${minor}.5`], signed });
  }
  // A list that can't be read decides nothing.
  for (const listed of [{}, { plain: [] }]) {
    tagged(tags, () => expect(verdict(5, before)).toEqual({ status: 1, out: "", said: expect.stringContaining("couldn't read which builds are listed") }), listed);
  }
});

test("a number never goes down or to a second build: such a build stops at its plan", () => {
  const verdict = (n: number, more = {}) => plan(n, ["verdict", `${minor}.${n}`], { more });
  // The number is another commit's.
  tagged({ [`${minor}.4`]: 2 }, () => expect(verdict(4)).toEqual({ status: 1, out: "", said: expect.stringContaining(`build ${minor}.4 is ${commits[1]}'s already`) }));
  // An older commit's build has a higher number, as if MINOR went down or main lost commits.
  tagged({ [`${minor}.900`]: 2 }, () => expect(verdict(4)).toEqual({ status: 1, out: "", said: expect.stringContaining("would go down") }));
  // GitHub doesn't say whether the higher one is of a later commit, or lists no tags.
  tagged({ [`${minor}.6`]: 6 }, () => expect(verdict(4, { SILENT: "1" })).toMatchObject({ status: 1, out: "" }));
  const lost = join(home.dir, "lost");
  git(home.dir, "clone", "-q", `file://${home.dir}/origin.git`, "lost");
  git(lost, "remote", "set-url", "origin", `file://${home.dir}/nowhere.git`);
  expect(plan(4, ["verdict", `${minor}.4`], { cwd: lost })).toEqual({ status: 1, out: "", said: expect.stringContaining("couldn't list the build-* tags") });
});

test("the desktop app is built unless edge's was built from its newest change", () => {
  const app = (n: number, appCommit?: number, more = {}) => plan(n, ["app"], { edge: appCommit === undefined ? {} : { appCommit: commits[appCommit - 1] }, more }).out;
  expect([app(5, 3), app(5, 4), app(3, 3)]).toEqual(["false", "false", "false"]);
  expect([app(5, 1), app(5, 2), app(2, 1), app(5)]).toEqual(["true", "true", "true", "true"]);
  // The third commit undoes the second: its app is the first's, file for file, and is built all the same, as the second
  // commit's build may be about to put its own out.
  expect(git(main, "diff", "--stat", commits[0]!, commits[2]!, "--", "app/desktop/other")).toBe("");
  expect(app(3, 1)).toBe("true");
  // A question GitHub doesn't answer builds it.
  expect(app(5, 3, { SILENT: "1" })).toBe("true");
});

test("a page's version has the number its own commit's build takes", () => {
  // renderer-plan.sh beside its scripts, with no edge release to read.
  writeFileSync(join(home.dir, "bin/curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
  const ran = plan(5, ["version"], { script: join(ROOT, ".github/release/renderer-plan.sh") });
  rmSync(join(home.dir, "bin/curl"));
  expect(ran).toMatchObject({ status: 0, out: expect.stringMatching(new RegExp(`^${minor.replace(".", "\\.")}\\.5\\+\\d{8}\\.${commits[4]!.slice(0, 7)}$`)) });
});
