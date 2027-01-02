// A call to GitHub that never comes back, while publish.sh publishes an edge build for real (rollout.ts and its
// signatures too) against a stand-in `gh` that keeps each release as a directory. On Dec 25 one such call held the
// publish of 0.9.851 until its job's 10-minute limit, with the build listed and edge's copy half made. It is cut off
// and tried again, whether GitHub had done nothing, half or all of it, and the releases end as they do without it.
import { afterAll, expect, setDefaultTimeout } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout, pick } from "../src/update/rollout.ts";
import { verifySigned } from "../src/update/signed.ts";
import { tempHome } from "./helpers.ts";
import { signerEnv, testKey } from "./release_signing.ts";
import { RELEASE_ASSETS } from "./release_stand_in.ts";

export let home: ReturnType<typeof tempHome>;
export function setup() {
  // A file's tests start together and wait for each other's publishes, so this is the whole file's time; one publish that
  // hangs is killed at 30 s.
  setDefaultTimeout(240_000);
  home = tempHome();
  afterAll(home.done);
}

export const ROOT = join(import.meta.dir, "../..");
export const KEY = testKey();

/** `gh release …` over `releases/<tag>/<file>`, each call logged as it starts and once GitHub is done with it. A line
 * `<when> <times> <the call's start, `*` for anything>` in `hangs` makes that many such calls hang: `before` GitHub did
 * anything, with `half` of the file there, or `after` it was all done; and `502` or `lost` makes them fail with GitHub's
 * 502 or with gh's "release not found", which it also says when a lookup failed. A space at its end counts, so that
 * `…-fleetd-linux-x64 ` isn't its .lzma too; calls are counted as release_stand_in.ts locks, without `mkdir`. */
export const GH = `#!/usr/bin/env bash
${RELEASE_ASSETS}
root="$ROOT_DIR"; call="$*"
echo "ask $call" >> "$root/log"
case "$call" in
  "workflow run"*) [ -z "\${NO_DISPATCH:-}" ] || { echo "HTTP 403" >&2; exit 1; }; echo "done $call" >> "$root/log"; exit ;;
  # wait-ci.sh: CI ends as CI says, and what GitHub holds while it still runs is kept in \`waiting\`.
  "api repos/"*/ci.yml/runs*) (cd "$root" && ls drafts releases/edge; cat releases/edge/rollout.json) > "$root/waiting"; echo "completed $CI https://ci"; exit ;;
esac
when=""
while IFS= read -r line; do
  how="\${line%% *}"; line="\${line#* }"; times="\${line%% *}"; start="\${line#* }"
  [[ "$call" == $start* ]] || continue
  n=1; until (set -C; : > "$root/hung-\${start//\\//_}-$n") 2>/dev/null; do n=$((n + 1)); done
  if [ "$n" -le "$times" ]; then when="$how"; fi
done < "$root/hangs"
case "$when" in
  502) echo "HTTP 502: Bad Gateway (https://api.github.com/)" >&2; exit 1 ;;
  lost) echo "release not found" >&2; exit 1 ;;
esac
case "$call" in
  "api repos/"*/releases/tags/*) [ -d "$root/releases/\${2##*/}" ] && [ ! -e "$root/drafts/\${2##*/}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }; echo "{}"; exit ;;
  # edge-plan.sh app, from the test's own history.
  "api repos/"*/commits\\?sha=*) sha="\${2#*sha=}"; git -C "$root" log -1 --format=%H "\${sha%%&*}" -- app/desktop; exit ;;
  "api repos/"*/compare/*) of="\${2##*/}"; base="\${of%...*}"; head="\${of#*...}"
    if [ "$base" = "$head" ]; then echo identical; elif git -C "$root" merge-base --is-ancestor "$base" "$head"; then echo ahead; else echo behind; fi; exit ;;
esac
[ "$1" = release ] || [ "$1 $2" = "api -X" ] || { echo "HTTP 404" >&2; exit 1; }
if [ "$when" = before ]; then
  if [ "\${SIM_HANG:-}" = 1 ]; then exit 124; fi
  exec sleep 600
fi
if [ "$1" = api ]; then
  shift; release_asset_api "$@" || exit 1
  if [ "$when" = after ]; then
    if [ "\${SIM_HANG:-}" = 1 ]; then exit 124; fi
    exec sleep 600
  fi
  echo "done $call" >> "$root/log"; exit
fi
if [ "$2" = list ]; then
  # A draft says when it was made, or it was just now.
  for t in $(ls "$root/releases"); do
    at="$(cat "$root/drafts/$t" 2>/dev/null)"
    jq -n --arg t "$t" --arg at "\${at:-$(date -u +%FT%TZ)}" --argjson d "$([ -e "$root/drafts/$t" ] && echo true || echo false)" '{tagName: $t, isDraft: $d, createdAt: $at}'
  done | jq -s .
  exit
fi
cmd="$2"; tag="$3"; dir="$root/releases/$3"; shift 3
case "$cmd" in
  view) [ -d "$dir" ] || { echo "release not found" >&2; exit 1; }
    case "$*" in "--json assets") release_assets "$dir" ;; "--json assets -q .assets[].name") ls "$dir" ;; *isDraft*) [ -e "$root/drafts/$tag" ] && echo true || echo false ;; esac ;;
  create)
    # Not there when the publish looked, and out by now.
    if [ -n "\${OUT_BY_CREATE:-}" ] && [ "$tag" = build-0.9.12 ]; then mkdir "$dir"; echo "being downloaded" > "$dir/fleetd-bun-linux-x64-0000000000000000"; fi
    mkdir "$dir" 2>/dev/null || { echo "HTTP 422: Validation Failed, tag_name already_exists" >&2; exit 1; }
    case " $* " in *" --draft "*) mkdir -p "$root/drafts"; : > "$root/drafts/$tag" ;; esac ;;
  delete) rm -r "$dir" "$root/drafts/$tag" ;;
  delete-asset) rm "$dir/$1" 2>/dev/null || { echo "asset $1 not found in release $tag" >&2; exit 1; } ;;
  edit) [ -d "$dir" ] || exit 1; [ "$*" != --draft=false ] || rm -f "$root/drafts/$tag" ;;
  upload)
    [ -d "$dir" ] || { echo "release not found" >&2; exit 1; }
    clobber=false; files=()
    for a in "$@"; do if [ "$a" = --clobber ]; then clobber=true; else files+=("$a"); fi; done
    for f in "\${files[@]}"; do
      to="$dir/$(basename "$f")"
      if [ -e "$to" ]; then [ "$clobber" = true ] || { echo "asset under the same name already exists" >&2; exit 1; }; rm "$to"; fi
      if [ "$when" = half ]; then
        head -c 3 "$f" > "$to"
        if [ "\${SIM_HANG:-}" = 1 ]; then exit 124; fi
        exec sleep 600
      fi
      cp "$f" "$to"
    done ;;
  download)
    [ -d "$dir" ] || { echo "release not found" >&2; exit 1; }
    names=(); into=.; clobber=false
    while [ $# -gt 0 ]; do case "$1" in -p) names+=("$2"); shift 2;; --pattern=*) names+=("\${1#*=}"); shift;; -D) into="$2"; shift 2;; --clobber) clobber=true; shift;; *) shift;; esac; done
    got=false
    for n in $(cd "$dir" && for n in "\${names[@]}"; do compgen -G "$n"; done); do
      [ -f "$dir/$n" ] || continue
      if [ "$when" = half ]; then
        head -c 3 "$dir/$n" > "$into/$n"
        if [ "\${SIM_HANG:-}" = 1 ]; then exit 124; fi
        exec sleep 600
      fi
      [ ! -e "$into/$n" ] || [ "$clobber" = true ] || { echo "$into/$n already exists" >&2; exit 1; }
      mkdir -p "$into"; cp "$dir/$n" "$into/$n"; got=true
    done
    [ "$got" = true ] || { echo "no assets match the file pattern" >&2; exit 1; } ;;
esac
if [ "$when" = after ]; then
  if [ "\${SIM_HANG:-}" = 1 ]; then exit 124; fi
  exec sleep 600
fi
echo "done $call" >> "$root/log"
`;

export type Published = { status: number | null; log: string; releases: Record<string, Record<string, string>>; calls: string[]; dir: string };

export type Step = "" | "files" | "out";
/** A repository whose releases hold nothing but an empty edge, and what publishes builds there: a build's commit is made
 * by its first step, or by `commit` before it, and changes app/desktop unless told not to. With `feeds`, the app's packages have the feeds that offer them. */
export function releasesAt(name: string, feeds = false) {
  const dir = join(home.dir, name);
  const releases = join(dir, "releases");
  // The edge release is there from the start, as rollout.ts expects.
  // So is nightly for a build with feeds, which go there before the rest.
  for (const d of ["bin", "dist", "home", "releases/edge", ...(feeds ? ["releases/nightly"] : [])]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "bin/gh"), GH, { mode: 0o755 });
  const env = {
    PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: join(dir, "home"),
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    ROOT_DIR: dir,
    ...signerEnv(dir, KEY.key, [KEY.cert]),
    GITHUB_REPOSITORY: "unlaboredlabs/fleetd",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "a",
    GIT_AUTHOR_EMAIL: "a@example.invalid",
    GIT_COMMITTER_NAME: "a",
    GIT_COMMITTER_EMAIL: "a@example.invalid",
    CHANNEL: "edge",
    CLI_PUBLISH: "true",
    GH_TOKEN: "x",
    ROLLOUT_SETTLE_MS: "0",
    ROLLOUT_GH_RETRY_MS: "0",
    // A killed call's turn (replace.sh), which the next one waits out.
    TURN_S: "1",
  };
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env }).stdout.toString().trim();
  git("init", "-q", "-b", "main");
  git("init", "-q", "--bare", `${dir}/origin.git`);
  git("remote", "add", "origin", `${dir}/origin.git`);
  git("remote", "set-url", "origin", `${dir}/origin.git`);
  const commits = new Map<string, string>();
  // A copy of another's (`with11`, `inTurn`) has its commits.
  for (const [, sha, build] of git("log", "--format=%H %s").matchAll(/^(\S+) Build (\S+)$/gm)) commits.set(build!, sha!);
  const commit = (build: string, app = true) => {
    if (!commits.has(build)) {
      mkdirSync(join(dir, "app/desktop"), { recursive: true });
      writeFileSync(join(dir, app ? "app/desktop/page" : "page"), build);
      git("add", app ? "app/desktop/page" : "page");
      git("commit", "-q", "-m", `Build ${build}`);
      commits.set(build, git("rev-parse", "HEAD"));
    }
    return commits.get(build)!;
  };
  const one = async (build: string, app: boolean, more: Record<string, string> = {}, step: Step = "") => {
    const sha = commit(build);
    // The Mac's signing says when, so two runs of one commit make files that differ.
    const signedAt = more.SIGNED_AT ?? "";
    Bun.spawnSync(["rm", "-rf", join(dir, "dist")]);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/fleetd-bun-linux-x64"), `the CLI of ${build}\n`);
    if (signedAt !== "") writeFileSync(join(dir, "dist/fleetd-bun-darwin-arm64"), `the Mac CLI of ${build}, signed ${signedAt}\n`);
    if (app) writeFileSync(join(dir, "dist/fleetd-desktop-linux-x86_64.AppImage"), `the app of ${build}\n`);
    // A Mac app build ships no disk image when Apple outlasts its wait.
    if (app && more.NO_DMG !== "true") writeFileSync(join(dir, "dist/fleetd-desktop-macos-universal.dmg"), `the Mac app of ${build}\n`);
    if (app && feeds) {
      writeFileSync(join(dir, "dist/fleetd-app-linux-x64.tar.gz"), `the old CLIs' app of ${build}\n`);
      writeFileSync(join(dir, "dist/fleetd-desktop-linux-amd64.deb"), `the Debian app of ${build}\n`);
      writeFileSync(join(dir, "dist/fleetd-desktop-shell.json"), `the shell of ${build}\n`);
      writeFileSync(join(dir, "dist/fleetd-desktop-macos-universal.zip"), `the Mac app of ${build}, zipped${signedAt}\n`);
      for (const [feed, base, ext] of [["mac", "fleetd-desktop-macos-universal", ".zip"], ["linux", "fleetd-desktop-linux-x86_64", ".AppImage"]] as const) {
        const url = `${base}-${new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, `dist/${base}${ext}`))).digest("hex").slice(0, 16)}${ext}`;
        writeFileSync(join(dir, `dist/latest-${feed}.yml`), `version: ${build}\nfiles:\n  - url: ${url}\n    sha512: x\n    size: 1\npath: ${url}\nsha512: x\n`);
      }
    }
    await turn();
    // Killed past any limit of its own: without one it would sit on a hanging call for ever.
    const run = Bun.spawn(["bash", join(ROOT, ".github/release/publish.sh"), ...(step === "" ? [] : [step])], {
      cwd: dir,
      env: { ...env, ...more, VERSION: `${build}+20261225.abcdef0`, BUILD: build, APP_BUILT: String(app), RELEASE_SHA: sha },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    const exitCode = await run.exited;
    done();
    return { exitCode, log: out + err };
  };
  writeFileSync(join(dir, "hangs"), "");
  /** What GitHub holds now, and what a run said. */
  const now = (ran: { exitCode: number | null; log: string }): Published => ({
    status: ran.exitCode,
    log: ran.log,
    releases: Object.fromEntries(readdirSync(releases).map((tag) => [tag, Object.fromEntries(readdirSync(join(releases, tag)).map((f) => [f, readFileSync(join(releases, tag, f), "latin1")]))])),
    calls: readFileSync(join(dir, "log"), "utf8").trim().split("\n"),
    dir,
  });
  return { dir, commit, one, now };
}

// A publish is about a thousand processes, and CI runs four files at once on 4 cores, each process traced: two at once, or
// the tests beside them run into their limits.
let free = 2;
const waiting: (() => void)[] = [];
const turn = async () => {
  if (free > 0) free--;
  else await new Promise<void>((go) => waiting.push(go));
};
const done = () => {
  const next = waiting.shift();
  if (next === undefined) free++;
  else next();
};

/** `releasesAt` with 0.9.11 out, which a file's tests publish once and copy. */
export async function with11(name: string, feeds = false) {
  const first = (firsts[String(feeds)] ??= (async () => {
    const { dir, one } = releasesAt(`first-${feeds}`, feeds);
    const ran = await one("0.9.11", true);
    if (ran.exitCode !== 0) throw new Error(`0.9.11 wasn't published: ${ran.log}`);
    return dir;
  })());
  Bun.spawnSync(["cp", "-a", await first, join(home.dir, name)]);
  return releasesAt(name, feeds);
}
const firsts: Record<string, Promise<string>> = {};

/** Build 0.9.12 published over 0.9.11, with `hangs` (see GH) and one second a try, `more` in its environment, and what
 * `first` left on GitHub before it. */
export async function publish(name: string, hangs: string[], more: Record<string, string> = {}, first?: (dir: string) => void): Promise<Published> {
  const { dir, one, now } = await with11(name);
  writeFileSync(join(dir, "log"), "");
  writeFileSync(join(dir, "hangs"), hangs.map((h) => `${h}\n`).join(""));
  first?.(dir);
  return now(await one("0.9.12", false, hangs.length > 0 ? { NET_TRY: "1", ...more } : more));
}
export const signed = (p: Published, name: "release" | "rollout") => new TextDecoder().decode(verifySigned(name, Buffer.from(p.releases.edge![`${name}.signed`]!, "latin1"), [KEY.cert]));
/** Edge's signed files check, say what the plain ones beside them do, and name only files that are there. */
export function consistent(p: Published) {
  const release = signed(p, "release");
  expect(release).toBe(p.releases.edge!["release.json"]!);
  const pins = Object.entries((JSON.parse(release) as { sha256: Record<string, string> }).sha256);
  expect(pins.length).toBeGreaterThan(0);
  for (const [name, sha] of pins) {
    const pin = name.replace(/(\.AppImage|\.zip)?$/, (ext) => `-${sha.slice(0, 16)}${ext}`);
    expect(new Bun.CryptoHasher("sha256").update(Buffer.from(p.releases.edge![pin] ?? "", "latin1")).digest("hex")).toBe(sha);
  }
  const rollout = signed(p, "rollout");
  expect(rollout).toBe(p.releases.edge!["rollout.json"]!);
  for (const b of parseRollout(rollout).builds) {
    for (const [name, sha] of Object.entries(b.sha256)) if (name.startsWith("fleetd-bun-")) expect(p.releases[`build-${b.build}`]).toHaveProperty(`${name}-${sha.slice(0, 16)}`);
  }
  const { build, appVersion, sha256 } = JSON.parse(release) as { build: string; appVersion: string; sha256: Record<string, string> };
  return { release: { build, appVersion, sha256 }, builds: parseRollout(rollout).builds.map((b) => b.build) };
}

/** The releases still drafts: GitHub has no tag for one, and answers 404 for its files to who can't write to the repo. */
export const drafts = (p: Published) => readdirSync(join(p.dir, "drafts")).sort();

// Two builds side by side (edge.yml): each sends its files (`files`) when they are ready, and goes out (`out`) one at a
// time, in whatever order they come. A step is `<build> <files|out>`, or `… red`: its commit's CI failed. `… <kind> <call>`
// has calls to GitHub fail in that step (the kit's `hangs`). 0.9.13 changes the app as 0.9.12 does, or not (`sameApp`).
export async function inOrder(name: string, steps: string[], first?: (dir: string) => void, { sameApp = false, more = {} }: { sameApp?: boolean; more?: Record<string, string> } = {}) {
  const start = first === undefined ? `in-order-${sameApp}` : name;
  const begin = ({ dir, commit }: ReturnType<typeof releasesAt>) => {
    commit("0.9.12");
    commit("0.9.13", !sameApp);
    first?.(dir);
  };
  const runs = steps.map((line) => {
    const [build, step, red, ...call] = line.split(" ") as [string, Step, string | undefined, ...string[]];
    const env = { WAIT_FOR_CI: "true", CI: red === "red" ? "failure" : "success", ...(step === "out" ? more : {}) };
    return { build, step, env, hangs: call.length > 0 ? call.join(" ").split(" + ").map((c) => `${red} 99 ${c}`) : [] };
  });
  return inTurn(start, begin, runs);
}

export type Run = { build: string; step: Step; env: Record<string, string>; hangs: string[] };
const left = new Map<string, Promise<Published>>();
const begun = new Map<string, Promise<string>>();
/** What each of these runs left, one after the other, from 0.9.11 and what `begin` adds (`start` names it). A run starts
 * from a copy of what the one before it left, so a file's tests that begin alike share those runs. */
export function inTurn(start: string, begin: (at: ReturnType<typeof releasesAt>) => void, runs: Run[]): Promise<Published[]> {
  let key = start;
  const first = begun.get(start) ?? with11(`${start}-first`, true).then((at) => {
    begin(at);
    writeFileSync(join(at.dir, "log"), "");
    return at.dir;
  });
  begun.set(start, first);
  let before = first;
  return Promise.all(
    runs.map((run) => {
      key += `\n${JSON.stringify(run)}`;
      const from = before;
      let state = left.get(key);
      if (state === undefined) {
        const name = `run-${left.size}`;
        state = (async () => {
          Bun.spawnSync(["cp", "-a", await from, join(home.dir, name)]);
          const { dir, one, now } = releasesAt(name, true);
          writeFileSync(join(dir, "hangs"), run.hangs.map((h) => `${h}\n`).join(""));
          return now(await one(run.build, true, { SIM_HANG: "1", ...run.env }, run.step));
        })();
        left.set(key, state);
      }
      const ran = state;
      before = ran.then((p) => p.dir);
      return ran;
    }),
  );
}
/** Everything an install can read says one build: edge's and nightly's own files and lists, the desktop app's feeds for
 * every stage, and what a hub of the first ring is offered. */
export function offers(p: Published, build: string) {
  const edge = p.releases.edge!;
  const feeds = Object.keys(edge).filter((f) => /^(latest|stage\d+)-(mac|linux)\.yml$/.test(f)).sort();
  expect(feeds).toEqual(["latest-linux.yml", "latest-mac.yml", "stage10-linux.yml", "stage10-mac.yml", "stage50-linux.yml", "stage50-mac.yml"]);
  for (const feed of feeds) expect([feed, edge[feed]!.split("\n")[0], edge[feed]]).toEqual([feed, `version: ${build}`, expect.stringContaining(`build-${build}/`)]);
  for (const to of ["edge", "nightly"]) {
    for (const feed of ["latest-linux.yml", "latest-mac.yml"]) expect([to, p.releases[to]![feed]]).toEqual([to, edge[feed]]);
    expect([to, p.releases[to]!["fleetd-bun-linux-x64"], p.releases[to]!["fleetd-desktop-macos-universal.dmg"]]).toEqual([to, `the CLI of ${build}\n`, `the Mac app of ${build}\n`]);
    expect((JSON.parse(p.releases[to]!["release.json"]!) as { build: string }).build).toBe(build);
  }
  const { release, builds } = consistent(p);
  expect([release.build, builds[0]]).toEqual([build, build]);
  const list = parseRollout(signed(p, "rollout"));
  const on = (version: string) => pick(list, { ring: "first", bucket: 0, speed: "fast" }, `${version}+20261225.abcdef0`, Date.now());
  expect(on(build).kind).toBe("stay");
  if (build !== "0.9.11") expect(on("0.9.11")).toMatchObject({ kind: "move", back: false, build: { build } });
}

/** A call that never comes back once the signed list is up and the plain one isn't. */
export const afterSigned = "before 99 release upload edge */next-*-rollout.json";
/** Nightly's checksums are those of the files it holds. */
export const nightlyMatches = (p: Published) => {
  const files = p.releases.nightly!;
  const lines = [...files.SHA256SUMS!.matchAll(/^(\S+) {2}(\S+)$/gm)];
  expect(lines.length).toBeGreaterThan(0);
  for (const [, sum, file] of lines) expect([file, sum]).toEqual([file, new Bun.CryptoHasher("sha256").update(Buffer.from(files[file!] ?? "", "latin1")).digest("hex")]);
};
/** Two builds that both built the app of one change (`inOrder`). */
export const sideBySide = ["0.9.12 files", "0.9.13 files", "0.9.12 out", "0.9.13 out"];
