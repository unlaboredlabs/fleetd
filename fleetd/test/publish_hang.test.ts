// A call to GitHub that never comes back, while publish.sh publishes an edge build for real (rollout.ts and its
// signatures too) against a stand-in `gh` that keeps each release as a directory. On Dec 25 one such call held the
// publish of 0.9.851 until its job's 10-minute limit, with the build listed and edge's copy half made. It is cut off
// and tried again, whether GitHub had done nothing, half or all of it, and the releases end as they do without it.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { verifySigned } from "../src/update/signed.ts";
import { tempHome } from "./helpers.ts";
import { signerEnv, testKey } from "./release_signing.ts";
import { RELEASE_ASSETS } from "./release_stand_in.ts";

setDefaultTimeout(60_000);
const home = tempHome();
afterAll(home.done);
const ROOT = join(import.meta.dir, "../..");
const KEY = testKey();

/** `gh release …` over `releases/<tag>/<file>`, each call logged as it starts and once GitHub is done with it. A line
 * `<when> <times> <the call's start, `*` for anything>` in `hangs` makes that many such calls hang: `before` GitHub did
 * anything, with `half` of the file there, or `after` it was all done. A space at its end counts, so that
 * `…-fleetd-linux-x64 ` isn't its .lzma too; calls are counted as release_stand_in.ts locks, without `mkdir`. */
const GH = `#!/usr/bin/env bash
${RELEASE_ASSETS}
root="$ROOT_DIR"; call="$*"
echo "ask $call" >> "$root/log"
[ "$1" = release ] || [ "$1 $2" = "api -X" ] || { echo "HTTP 404" >&2; exit 1; }
when=""
while IFS= read -r line; do
  how="\${line%% *}"; line="\${line#* }"; times="\${line%% *}"; start="\${line#* }"
  [[ "$call" == $start* ]] || continue
  n=1; until (set -C; : > "$root/hung-\${start//\\//_}-$n") 2>/dev/null; do n=$((n + 1)); done
  if [ "$n" -le "$times" ]; then when="$how"; fi
done < "$root/hangs"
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
cmd="$2"; dir="$root/releases/$3"; shift 3
case "$cmd" in
  view) [ -d "$dir" ] || { echo "release not found" >&2; exit 1; }
    [ "$*" != "--json assets" ] || release_assets "$dir" ;;
  create) mkdir "$dir" 2>/dev/null || { echo "HTTP 422: Validation Failed, tag_name already_exists" >&2; exit 1; } ;;
  edit|delete-asset) [ -d "$dir" ] || exit 1 ;;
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
    names=(); into=.; clobber=false
    while [ $# -gt 0 ]; do case "$1" in -p) names+=("$2"); shift 2;; -D) into="$2"; shift 2;; --clobber) clobber=true; shift;; *) shift;; esac; done
    got=false
    for n in "\${names[@]}"; do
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

type Published = { status: number | null; log: string; releases: Record<string, Record<string, string>>; calls: string[]; dir: string };

/** Build 0.9.12 published over 0.9.11, with `hangs` (see GH) and one second a try. */
async function publish(name: string, hangs: string[]): Promise<Published> {
  const dir = join(home.dir, name);
  const releases = join(dir, "releases");
  // The edge release is there from the start, as rollout.ts expects.
  for (const d of ["bin", "dist", "home", "releases/edge"]) mkdirSync(join(dir, d), { recursive: true });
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
  };
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env }).stdout.toString().trim();
  git("init", "-q", "-b", "main");
  git("init", "-q", "--bare", `${dir}/origin.git`);
  git("remote", "add", "origin", `${dir}/origin.git`);
  const one = async (build: string, app: boolean, limits = {}) => {
    git("commit", "-q", "--allow-empty", "-m", `Build ${build}`);
    Bun.spawnSync(["rm", "-rf", join(dir, "dist")]);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/fleetd-bun-linux-x64"), `the CLI of ${build}\n`);
    if (app) writeFileSync(join(dir, "dist/fleetd-desktop-linux-x86_64.AppImage"), `the app of ${build}\n`);
    if (app) writeFileSync(join(dir, "dist/fleetd-desktop-macos-universal.dmg"), `the Mac app of ${build}\n`);
    // Killed past any limit of its own: without one it would sit on a hanging call for ever.
    const run = Bun.spawn(["bash", join(ROOT, ".github/release/publish.sh")], {
      cwd: dir,
      env: { ...env, ...limits, VERSION: `${build}+20261225.abcdef0`, BUILD: build, APP_BUILT: String(app), RELEASE_SHA: git("rev-parse", "HEAD") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    return { exitCode: await run.exited, log: out + err };
  };
  writeFileSync(join(dir, "hangs"), "");
  const before = await one("0.9.11", true);
  if (before.exitCode !== 0) throw new Error(`0.9.11 wasn't published: ${before.log}`);
  writeFileSync(join(dir, "log"), "");
  writeFileSync(join(dir, "hangs"), hangs.map((h) => `${h}\n`).join(""));
  const ran = await one("0.9.12", false, hangs.length > 0 ? { NET_TRY: "1" } : {});
  const held = Object.fromEntries(readdirSync(releases).map((tag) => [tag, Object.fromEntries(readdirSync(join(releases, tag)).map((f) => [f, readFileSync(join(releases, tag, f), "latin1")]))]));
  return { status: ran.exitCode, log: ran.log, releases: held, calls: readFileSync(join(dir, "log"), "utf8").trim().split("\n"), dir };
}

/** What the releases hold, but for what names the moment it was written, and what was replaced (replace.sh). */
const lasting = (p: Published) =>
  Object.fromEntries(
    Object.entries(p.releases).map(([tag, files]) => [
      tag,
      Object.fromEntries(Object.entries(files).filter(([f]) => !/^(old|next)-/.test(f)).map(([f, bytes]) => [f, /^(release|rollout|changes)\.(json|signed)$|^SHA256SUMS$/.test(f) ? (JSON.stringify(bytes).length > 0 ? "listed" : "") : bytes])),
    ]),
  );
const signed = (p: Published, name: "release" | "rollout") => new TextDecoder().decode(verifySigned(name, Buffer.from(p.releases.edge![`${name}.signed`]!, "latin1"), [KEY.cert]));
/** Edge's signed files check, say what the plain ones beside them do, and name only files that are there. */
function consistent(p: Published) {
  const release = signed(p, "release");
  expect(release).toBe(p.releases.edge!["release.json"]!);
  const pins = Object.entries((JSON.parse(release) as { sha256: Record<string, string> }).sha256);
  expect(pins.length).toBeGreaterThan(0);
  for (const [name, sha] of pins) {
    const pin = name.replace(/(\.AppImage)?$/, (ext) => `-${sha.slice(0, 16)}${ext}`);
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

const HANGS = [
  // The build before's lists, half downloaded.
  "half 1 release download edge -p SHA256SUMS",
  // Its own release made, its answer lost: it is there, and never made twice.
  "after 1 release create build-0.9.12",
  // The signed rollout, half there.
  "half 1 release upload edge */next-*-rollout.signed ",
  // As on Dec 25: one of edge's files, half there; and one whose upload was whole.
  "half 1 release upload edge */next-*-fleetd-linux-x64 ",
  "after 1 release upload edge */next-*-fleetd-bun-linux-x64 ",
  // A file that has its new name, its answer lost: the old one, and the new one.
  "after 1 api -X PATCH */releases/edge/* -f name=old-*-SHA256SUMS ",
  "after 1 api -X PATCH */releases/edge/* -f name=fleetd-linux-x64 ",
];

test.concurrent("a call that hangs is cut off and tried again, and the releases end as without it", async () => {
  const [clean, hung] = await Promise.all([publish("clean", []), publish("hung", HANGS)]);
  expect([clean.status, consistent(clean).builds]).toEqual([0, ["0.9.12", "0.9.11"]]);
  // The Mac's disk image is under edge's name, and in its build's own release, which nothing replaces.
  for (const tag of ["edge", "build-0.9.11"]) expect(clean.releases[tag]).toHaveProperty(["fleetd-desktop-macos-universal.dmg"], "the Mac app of 0.9.11\n");
  expect(hung.log).toContain("GitHub didn't answer within 1 s");
  expect(hung.status).toBe(0);
  expect(lasting(hung)).toEqual(lasting(clean));
  // The app 0.9.12 didn't build is still 0.9.11's: what the half-downloaded lists said of it carried on.
  expect(consistent(hung)).toEqual(consistent(clean));
  expect(hung.calls.filter((c) => c.startsWith("ask release create build-0.9.12"))).toHaveLength(1);
  // Edge's lists went up only once every file they name had.
  const last = hung.calls.findLastIndex((c) => /^(ask|done) release upload edge .*-fleetd-linux-x64 /.test(c));
  const lists = hung.calls.findLastIndex((c) => /^ask release upload edge .*-release\.json /.test(c));
  expect([last > 0, last < lists]).toEqual([true, true]);
});

test.concurrent("an upload GitHub never answers ends the publish after four tries, and nothing is listed that isn't there", async () => {
  const stuck = await publish("stuck", ["half 99 release upload edge */next-*-fleetd-linux-x64 "]);
  expect(stuck.status).toBe(1);
  expect(stuck.calls.filter((c) => /^ask release upload edge .*-fleetd-linux-x64 /.test(c))).toHaveLength(4);
  // Edge still has the file of the build before, whole.
  expect(stuck.releases.edge!["fleetd-linux-x64"]).toBe("the CLI of 0.9.11\n");
  // The build was listed before edge's own copy, and is whole; edge's lists stay the build before's.
  expect(consistent(stuck)).toMatchObject({ release: { build: "0.9.11" }, builds: ["0.9.12", "0.9.11"] });
});

test.concurrent("an upload GitHub stalls three times running is still published, by a fourth try that outlasts a stall", async () => {
  const stalled = await publish("stalled", ["half 3 release upload edge */next-*-fleetd-linux-x64 "]);
  expect([stalled.status, consistent(stalled).builds]).toEqual([0, ["0.9.12", "0.9.11"]]);
  expect(stalled.releases.edge!["fleetd-linux-x64"]).toBe("the CLI of 0.9.12\n");
  // The limit of each try of a call that is always cut off, as net.sh asks `timeout` for it.
  const limits = async (call: string, env: Record<string, string> = {}) => {
    const script = `. "${ROOT}/.github/release/net.sh"; timeout() { echo "$3" >&3; return 124; }; ${call} 3>&1 2>/dev/null; echo "ended $?"`;
    const run = Bun.spawn(["bash", "-c", script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, stdout: "pipe", stderr: "ignore" });
    return (await new Response(run.stdout).text()).trim().split("\n");
  };
  const upload = "gh release upload edge ./file --clobber";
  expect(await limits(upload)).toEqual(["30", "30", "30", "100", "ended 124"]);
  // A caller's shorter limit holds for every try, and no try goes past the time a publish has left.
  expect(await limits(upload, { NET_TRY: "20" })).toEqual(["20", "20", "20", "20", "ended 124"]);
  expect(Number((await limits(upload, { NET_BUDGET: "60" }))[3])).toBeLessThanOrEqual(60);
  expect(await limits("gh release download edge -p file")).toEqual(["45", "45", "45", "ended 124"]);
});

test.concurrent("a publish that can't read what the build before holds puts nothing up: it is no first build", async () => {
  const blind = await publish("blind", ["before 99 release download edge -p SHA256SUMS"]);
  expect([blind.status, blind.log]).toEqual([1, expect.stringContaining("nothing was published")]);
  expect(blind.calls.filter((c) => /release (create|upload|edit)/.test(c))).toEqual([]);
  expect(existsSync(join(blind.dir, "releases/build-0.9.12"))).toBe(false);
});

test.concurrent("default cut-offs cut hung uploads at <= 30 s (<= 20 s for small files and reads) so 3 hangs fit in one publish", async () => {
  const dir = join(home.dir, "default-limits");
  const releases = join(dir, "releases");
  for (const d of ["bin", "dist", "home", "releases/edge"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "bin/gh"), GH, { mode: 0o755 });
  // Stand-in `timeout` that records the real default cut-off each net.sh call chooses (no NET_TRY override).
  const TIMEOUT = `#!/usr/bin/env bash
if [ "$1" = -k ]; then shift 2; fi
limit="$1"; shift
echo "try $limit $*" >> "$ROOT_DIR/timeouts"
"$@"
rc=$?
if [ "$rc" -eq 124 ]; then echo "cut $limit $*" >> "$ROOT_DIR/timeouts"; fi
exit "$rc"
`;
  writeFileSync(join(dir, "bin/timeout"), TIMEOUT, { mode: 0o755 });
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
  };
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env }).stdout.toString().trim();
  git("init", "-q", "-b", "main");
  git("init", "-q", "--bare", `${dir}/origin.git`);
  git("remote", "add", "origin", `${dir}/origin.git`);
  const big = (label: string) => Buffer.alloc(1_050_000, label.charCodeAt(0));
  const runOne = async (build: string, simHang: boolean) => {
    git("commit", "-q", "--allow-empty", "-m", `Build ${build}`);
    Bun.spawnSync(["rm", "-rf", join(dir, "dist")]);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/fleetd-bun-linux-x64"), big(build.slice(-1)));
    writeFileSync(join(dir, "dist/fleetd-desktop-linux-x86_64.AppImage"), big(build.slice(-1)));
    const run = Bun.spawn(["bash", join(ROOT, ".github/release/publish.sh")], {
      cwd: dir,
      env: { ...env, ...(simHang ? { SIM_HANG: "1" } : {}), VERSION: `${build}+20261225.abcdef0`, BUILD: build, APP_BUILT: "true", RELEASE_SHA: git("rev-parse", "HEAD") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    return { exitCode: await run.exited, log: out + err };
  };
  writeFileSync(join(dir, "hangs"), "");
  writeFileSync(join(dir, "timeouts"), "");
  const first = await runOne("0.9.11", false);
  if (first.exitCode !== 0) throw new Error(`0.9.11 failed: ${first.log}`);
  writeFileSync(join(dir, "log"), "");
  writeFileSync(join(dir, "timeouts"), "");
  // Three distinct large uploads and one small-file upload hang once each under production defaults.
  writeFileSync(
    join(dir, "hangs"),
    [
      "half 1 release upload build-0.9.12 */fleetd-bun-linux-x64-*",
      "half 1 release upload edge */next-*-fleetd-linux-x64 ",
      "half 1 release upload edge */next-*-fleetd-desktop-linux-x86_64.AppImage ",
      "half 1 release upload edge */next-*-release.json ",
    ].join("\n") + "\n",
  );
  const ran = await runOne("0.9.12", true);
  expect(ran.exitCode).toBe(0);
  const lines = readFileSync(join(dir, "timeouts"), "utf8").trim().split("\n");
  const cuts = lines.filter((l) => l.startsWith("cut "));
  expect(cuts).toHaveLength(4);
  const largeCuts = cuts.filter((l) => /fleetd-(bun-)?linux-x64|AppImage/.test(l)).map((l) => Number(l.split(" ")[1]));
  const smallCuts = cuts.filter((l) => /release\.json/.test(l)).map((l) => Number(l.split(" ")[1]));
  const viewLimits = lines.filter((l) => /^try \d+ gh release view edge --json assets$/.test(l)).map((l) => Number(l.split(" ")[1]));
  expect(largeCuts).toHaveLength(3);
  expect(smallCuts).toHaveLength(1);
  expect(viewLimits.length).toBeGreaterThan(0);
  for (const s of largeCuts) expect(s).toBeLessThanOrEqual(30);
  for (const s of [...smallCuts, ...viewLimits]) expect(s).toBeLessThanOrEqual(20);
  // Three hung large uploads plus a clean publish (~162 s) stay well under NET_BUDGET (360 s); at 90 s each it was 432 s.
  const threeHangSeconds = largeCuts.reduce((a, b) => a + b, 0);
  expect(threeHangSeconds).toBeLessThanOrEqual(90);
  expect(162 + threeHangSeconds).toBeLessThan(360);
  const held = Object.fromEntries(readdirSync(releases).map((tag) => [tag, Object.fromEntries(readdirSync(join(releases, tag)).map((f) => [f, readFileSync(join(releases, tag, f), "latin1")]))]));
  expect(consistent({ status: ran.exitCode, log: ran.log, releases: held, calls: [], dir }).builds).toEqual(["0.9.12", "0.9.11"]);
  const { GH_TRY_MS } = await import("../../.github/release/rollout.ts");
  expect(GH_TRY_MS).toBeLessThanOrEqual(45_000);
});
