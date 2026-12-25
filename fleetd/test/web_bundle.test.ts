// fleetd cloud's web app goes out per merge (.github/workflows/web-bundle.yml): built stamped with its commit, packed,
// signed and put on edge by its contract, so the cloud serves a page-only change within minutes of the desktop app.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";
import { RELEASE_ASSETS } from "./release_stand_in.ts";

const home = tempHome();
afterAll(home.done);
const ROOT = join(import.meta.dir, "../..");
const PRUNE = join(ROOT, ".github/release/web-prune.sh");
const yaml = (name: string) => Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8")) as Record<string, any>;

test("the web bundle has a workflow of its own, after each merge that changed the desktop app, publishing only from main", () => {
  const w = yaml("web-bundle.yml");
  expect(w.on.push).toEqual({ branches: ["main"], paths: ["app/desktop/**"] });
  expect(w.on.pull_request.paths).toContain(".github/release/web-prune.sh");
  expect(String(w.concurrency.group)).toContain("'web-bundle'");
  expect(String(w.concurrency["cancel-in-progress"])).toContain("github.ref != 'refs/heads/main'");
  expect(w.jobs.publish.needs).toEqual(["check", "build"]);
  expect(w.jobs.publish.if).toBe("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  const build = (w.jobs.build.steps as { run?: string }[]).map((s) => s.run ?? "").join("\n");
  // Stamped with its commit, which the page compares to switch only to a newer build.
  expect(build).toContain('FLEETD_WEB_BUILD="$at.$GITHUB_SHA"');
  expect(build).toContain("scripts/web-bundle.ts pack");
  const publish = (w.jobs.publish.steps as { run?: string }[]).map((s) => s.run ?? "").join("\n");
  // The archive before the manifest that names it, and never over a newer commit's of its contract.
  expect(publish.indexOf('"$dir/$archive"')).toBeLessThan(publish.indexOf('"$dir/$manifest"'));
  expect(publish).toContain('newer "$RUNNER_TEMP/held.json"');
  expect(publish).toContain('.github/release/web-prune.sh edge "$manifest" "$archive"');
  // The signing job checks out only what signing runs, never npm's packages.
  expect(JSON.stringify(w.jobs.publish)).not.toContain("pnpm");
});

const PRUNE_GH = `#!/usr/bin/env bash
${RELEASE_ASSETS}
case "$1 $2" in
  "release view") release_assets "$RELEASE" ;;
  "release download")
    shift 3
    name="" out=""
    while [ $# -gt 0 ]; do
      case "$1" in -p) name="$2"; shift 2;; -O) out="$2"; shift 2;; *) shift;; esac
    done
    if [ -n "\${FAIL_DOWNLOAD:-}" ] && [ "$name" = "$FAIL_DOWNLOAD" ]; then echo "HTTP 502" >&2; exit 1; fi
    [ -f "$RELEASE/$name" ] || { echo "no assets match" >&2; exit 1; }
    cp "$RELEASE/$name" "$out" ;;
  "api -X") shift; release_asset_api "$@" ;;
  *) echo "unknown $*" >&2; exit 1 ;;
esac
`;

const contract = (ch: string) => ch.repeat(64);
const bin = (commit: string, ch: string) => `web-${commit}-${ch.repeat(16)}.bin`;
const manifestJson = (file: string) => JSON.stringify({ payload: JSON.stringify({ file }) });

function runPrune(name: string, files: { name: string; content: string; ageHours: number }[], currentManifest: string, currentArchive: string, env: Record<string, string> = {}) {
  const root = join(home.dir, name);
  const rel = join(root, "edge");
  for (const d of ["bin", "edge"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "bin/gh"), PRUNE_GH, { mode: 0o755 });
  const now = Date.now();
  for (const f of files) {
    const p = join(rel, f.name);
    writeFileSync(p, f.content);
    const at = new Date(now - f.ageHours * 3_600_000);
    utimesSync(p, at, at);
  }
  const proc = Bun.spawnSync(["bash", PRUNE, "edge", currentManifest, currentArchive], {
    cwd: root,
    env: { PATH: `${root}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, TMPDIR: process.env.TMPDIR ?? "/tmp", RELEASE: rel, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { status: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString(), remaining: readdirSync(rel).sort() };
}

test("web-prune.sh expires manifests after 3 days, drops superseded unreferenced archives after 2 hours, and keeps live and just-replaced archives", () => {
  const curManifest = `web-${contract("1")}.json`;
  const curBin = bin("1111111", "1");
  const recentManifest = `web-${contract("2")}.json`;
  const recentBin = bin("2222222", "2");
  const expiredManifest = `web-${contract("3")}.json`;
  const expiredBin = bin("3333333", "3");
  const justReplacedManifest = `old-20261225T210000Z-999-web-${contract("1")}.json`;
  const justReplacedBin = bin("4444444", "4");
  const orphanOldBin = bin("5555555", "5");
  const orphanFreshBin = bin("6666666", "6");
  const newerAnchorBin = bin("7777777", "7");

  const ran = runPrune(
    "prune-normal",
    [
      // Current manifest & archive (just published).
      { name: curManifest, content: manifestJson(curBin), ageHours: 0.01 },
      { name: curBin, content: "cur", ageHours: 0.01 },
      // Surviving manifest (2 days old) pointing to a 2-day-old archive: both must stay.
      { name: recentManifest, content: manifestJson(recentBin), ageHours: 48 },
      { name: recentBin, content: "recent", ageHours: 48 },
      // Expired manifest (4 days old) and its archive: both must go.
      { name: expiredManifest, content: manifestJson(expiredBin), ageHours: 96 },
      { name: expiredBin, content: "expired", ageHours: 96 },
      // Just-replaced old-* manifest kept by replace.sh for 20 minutes: protects its older archive from immediate deletion.
      { name: justReplacedManifest, content: manifestJson(justReplacedBin), ageHours: 0.1 },
      { name: justReplacedBin, content: "just-replaced", ageHours: 30 },
      // Unreferenced archive superseded > 2 hours ago by newerAnchorBin: must go.
      { name: orphanOldBin, content: "orphan-old", ageHours: 5 },
      // Anchor archive created 2.5 hours ago (marks anything older as superseded > 2 hours ago), itself not superseded > 2h.
      { name: newerAnchorBin, content: "anchor", ageHours: 2.5 },
      // Unreferenced archive created 1 hour ago (< 2 hours old): must stay.
      { name: orphanFreshBin, content: "orphan-fresh", ageHours: 1 },
      // Non-web files and web.json are untouched.
      { name: "web.json", content: manifestJson(curBin), ageHours: 96 },
      { name: "release.json", content: "{}", ageHours: 96 },
    ],
    curManifest,
    curBin,
  );

  expect(ran.status).toBe(0);
  expect(ran.remaining).toEqual([
    "release.json",
    curManifest,
    curBin,
    recentManifest,
    recentBin,
    justReplacedManifest,
    justReplacedBin,
    newerAnchorBin,
    orphanFreshBin,
    "web.json",
  ].sort());
});

test("web-prune.sh skips archive deletion if any surviving manifest fails to download", () => {
  const curManifest = `web-${contract("a")}.json`;
  const curBin = bin("aaaaaaa", "a");
  const liveManifest = `web-${contract("b")}.json`;
  const liveBin = bin("bbbbbbb", "b");
  const anchorBin = bin("ccccccc", "c");

  const ran = runPrune(
    "prune-read-fail",
    [
      { name: curManifest, content: manifestJson(curBin), ageHours: 0.01 },
      { name: curBin, content: "cur", ageHours: 0.01 },
      { name: liveManifest, content: manifestJson(liveBin), ageHours: 24 },
      { name: liveBin, content: "live", ageHours: 24 },
      { name: anchorBin, content: "anchor", ageHours: 3 },
    ],
    curManifest,
    curBin,
    { FAIL_DOWNLOAD: liveManifest },
  );

  expect(ran.status).toBe(0);
  expect(ran.out).toContain("skipping old web archive cleanup");
  expect(ran.remaining).toContain(liveBin);
});
