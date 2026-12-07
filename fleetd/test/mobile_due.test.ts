// Mobile release after a merge (mobile-merged.yml, mobile-release.yml, .github/release/mobile-due.sh): it releases the
// very commit CI passed on, only when the files the phone app is built from changed since the commit the last release
// was of, and as an over-the-air update when the native fingerprint is the newest TestFlight build's, else as a new
// build (D800); runs by hand still build whatever they're asked. That it watches every file the app imports:
// app/mobile/scripts/release.test.ts.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const SCRIPT = join(ROOT, ".github/release/mobile-due.sh");
const WORKFLOW = readFileSync(join(ROOT, ".github/workflows/mobile-release.yml"), "utf8");

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const MERGED = readFileSync(join(ROOT, ".github/workflows/mobile-merged.yml"), "utf8");

test("TestFlight gets only the commit CI passed on: the dispatch names it and every job checks it out", () => {
  // The dispatch passes the commit CI passed on, never main's newest.
  expect(MERGED).toContain("SHA: ${{ github.event.workflow_run.head_sha }}");
  expect(MERGED).toContain('gh workflow run mobile-release.yml --ref main -f sha="$SHA" -f testflight=true -f only_if_changed=true');
  expect(WORKFLOW).toMatch(/^ {6}sha:$/m);
  // Every job builds from that commit, and the gates compare it.
  const checkouts = [...WORKFLOW.matchAll(/- uses: actions\/checkout@[^\n]+\n((?: {8}.*\n)*)/g)].map(([, w]) => w!);
  expect(checkouts.length).toBe(7);
  // `signing`, `decide`, `testflight` and `update` run scripts from the workflow's own commit, which this workflow calls
  // (build 36 failed running fb11f5e's older mobile-due.sh); `runtime` (which exports the update), `android` and `ios`
  // build `sha`.
  const [gate, runtime, decide, android, ios, testflight, update] = checkouts;
  for (const w of [gate, decide, testflight, update]) expect(w).not.toContain("ref:");
  for (const w of [runtime, android, ios]) expect(w).toContain("ref: ${{ inputs.sha || github.sha }}");
  expect(WORKFLOW).toContain("BUILD_SHA: ${{ inputs.sha || github.sha }}");
  // A commit not on the branch fails the run before anything is built; the run's name says which commit it built.
  expect(WORKFLOW).toContain("run: .github/release/mobile-due.sh commit");
  expect(WORKFLOW).toContain("run-name: ${{ inputs.sha && format('Mobile release of {0}', inputs.sha) || 'Mobile release' }}");
});

/** A run of the workflow as GitHub lists it, newest first: its head, the commit its name says it built, the steps its `ios`
 * job ran, and whether its `update` job published an over-the-air update. */
type Run = { id: number; sha: string; built?: string; steps?: string[]; updated?: boolean };

/** A repo with main's commits (each its files). Returns its dir and main's commits. */
function repo(commits: Record<string, string>[]): [string, string[]] {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mobile-due-"));
  dirs.push(dir);
  const work = join(dir, "repo");
  mkdirSync(work);
  const git = (...args: string[]) => spawnSync("git", ["-C", work, ...args], { encoding: "utf8" }).stdout.trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  git("remote", "add", "origin", work);
  const shas: string[] = [];
  for (const files of commits) {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      writeFileSync(join(work, file), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    shas.push(git("rev-parse", "HEAD"));
  }
  return [dir, shas];
}

/**
 * mobile-due.sh `command` in `dir`'s repo, building `build` with main at `head`, with a fake `gh` that lists `runs` and
 * compares commits as git does: its exit code, output and summary line.
 */
function script(command: string, dir: string, build: string, runs: Run[], upload = "true", head = build, env: Record<string, string> = {}): [number | null, string, string] {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const title = (r: Run) => (r.built ? `Mobile release of ${r.built}` : "Mobile release");
  // A run's number is its build's (FLEETD_BUILD_NUMBER): here its id plus 100.
  writeFileSync(
    join(dir, "runs.json"),
    JSON.stringify({ workflow_runs: runs.map((r) => ({ id: r.id, head_sha: r.sha, display_title: title(r), run_number: r.id + 100 })) }),
  );
  for (const r of runs) {
    const steps = (r.steps ?? []).map((name) => ({ name, conclusion: "success" }));
    const update = r.updated ? [{ name: "update", steps: [{ name: "Publish the update", conclusion: "success" }] }] : [];
    writeFileSync(join(dir, `jobs-${r.id}.json`), JSON.stringify({ jobs: [{ name: "ios", steps }, ...update] }));
  }
  // gh api <path> --jq <expression>; a compare's status from git, as GitHub gives it.
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/usr/bin/env bash",
      "set -e",
      'if [[ "$2" =~ compare/([^.]+)\.\.\.(.+)$ ]]; then',
      '  a="${BASH_REMATCH[1]}"; b="${BASH_REMATCH[2]}"',
      '  if [ "$a" = "$b" ]; then echo identical; elif git merge-base --is-ancestor "$a" "$b" 2>/dev/null; then echo ahead; else echo behind; fi',
      "  exit 0",
      "fi",
      'if [[ "$2" =~ runs/([0-9]+)/jobs ]]; then f="$FAKE/jobs-${BASH_REMATCH[1]}.json"; else f="$FAKE/runs.json"; fi',
      'jq -r "$4" "$f"',
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "gh"), 0o755);
  const summary = join(dir, "summary");
  writeFileSync(summary, "");
  const out = spawnSync("bash", [SCRIPT, command], {
    cwd: join(dir, "repo"),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE: dir,
      UPLOAD: upload,
      BUILD_SHA: build,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_REF_NAME: "main",
      GITHUB_SHA: head,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  return [out.status, out.stdout.trim(), readFileSync(summary, "utf8").trim()];
}

/** mobile-due.sh due: its output and summary line. */
function due(dir: string, build: string, runs: Run[], upload = "true"): [string, string] {
  const [status, out, summary] = script("due", dir, build, runs, upload);
  expect(status).toBe(0);
  return [out, summary];
}

const UPLOADED = ["Archive", "Upload to TestFlight"];

test("a commit older than one already sent builds nothing, as when two merges' CI finish out of order", () => {
  const [dir, [first, app, later]] = repo([{ "app/mobile/App.tsx": "1" }, { "app/mobile/App.tsx": "2" }, { "app/mobile/App.tsx": "3" }]);
  const sent = [{ id: 10, sha: later!, built: later!, steps: UPLOADED }, { id: 9, sha: first!, built: first!, steps: UPLOADED }];
  expect(due(dir, app!, sent)).toEqual(["due=false", `Nothing new: ${app!.slice(0, 9)} is in the release of ${later!.slice(0, 9)}, which went out already.`]);
});

test("with nothing released yet it releases, and without TestFlight set up it never does", () => {
  const [dir, [head]] = repo([{ "app/mobile/App.tsx": "1" }]);
  const [out, summary] = due(dir, head!, []);
  expect(out).toBe("due=true");
  expect(summary).toBe(`Releasing ${head!.slice(0, 9)}: no earlier run from main released the phone app.`);
  const [off, why] = due(dir, head!, [], "false");
  expect(off).toBe("due=false");
  expect(why).toStartWith("Nothing sent: TestFlight isn't set up here");
});

test("the commit to build must be a full id on the branch, at or before its head", () => {
  const [dir, [first, head]] = repo([{ "app/mobile/App.tsx": "1" }, { "app/mobile/App.tsx": "2" }]);
  expect(script("commit", dir, first!, [], "true", head!)[0]).toBe(0);
  expect(script("commit", dir, head!, [], "true", head!)[0]).toBe(0);
  // Newer than the branch's head when the run started, short, or not a commit id.
  expect(script("commit", dir, head!, [], "true", first!)[0]).toBe(1);
  expect(script("commit", dir, first!.slice(0, 9), [], "true", head!)[0]).toBe(1);
  expect(script("commit", dir, "main", [], "true", head!)[0]).toBe(1);
});
