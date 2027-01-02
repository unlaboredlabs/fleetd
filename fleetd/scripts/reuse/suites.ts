// The tests CI may take a kept result for: which files, how each runs, and everything a result depends on that isn't a file
// it reads. A test's name here is its path from the repository's root, and for the engine `#<teams>` after it.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tree } from "./record.ts";
import { on, setting } from "./store.ts";

export type Suite = {
  /** The folder its tests run in. */
  dir: string;
  files: RegExp;
  /** The names' endings, one run of the file for each. */
  variants: { ending: string; env: Record<string, string> }[];
  args: string[];
  /** Files its tests stand on that they don't open themselves. */
  also: string[];
  /** Folders in the checkout that only a run fills. */
  scratch: string[];
};

/** What `bun test` takes for a test file. It finds one in capitals too, but starts none by such a name: testsOf refuses those. */
const TESTS = String.raw`(?:\.test|_test|\.spec|_spec)\.(?:[cm]?[jt]s|[jt]sx)$`;
/** What the job installs its packages by: a test may find one it doesn't open, and nothing shows it. */
const PACKAGES = ["fleetd/bun.lock", "fleetd/package.json"];

export const SUITES: Suite[] = [
  {
    dir: "fleetd",
    files: new RegExp(`^fleetd/(?!test/blackbox/).*${TESTS}`),
    variants: [{ ending: "", env: {} }],
    // Twice Bun's own limit for a test: under the trace, one that starts many programs takes up to twice as long.
    args: ["--timeout=10000"],
    also: PACKAGES,
    // Its server is there for these tests too: one that looks at every program on the computer meets that one's files.
    scratch: ["engine/.testdb"],
  },
  {
    dir: "engine",
    files: new RegExp(`^engine/.*${TESTS}`),
    // One team in every database, then two, where a neighbour's rows must stay as they were.
    variants: [1, 2].map((teams) => ({ ending: `#${teams}`, env: { ENGINE_TEAMS: String(teams) } })),
    args: ["--timeout=20000"],
    // What starts the Postgres they run on.
    also: [...PACKAGES, "engine/scripts/testdb.ts", "engine/src/self_hosted/postgres_program.ts"],
    scratch: ["engine/.testdb"],
  },
];

/** What a test gets of the environment, and nothing else: anything more would be an input nobody sees. */
const ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME", "CI", "GITHUB_ACTIONS"];
export const testEnv = (from: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(ENV.flatMap((name) => (from[name] === undefined ? [] : [[name, from[name]]])));

/** The test files that start sudo, where CI's machines have it (run.ts). tests.ts fails one that isn't named here. */
const SUDO = new Set([
  "engine/test/self_hosted/database.test.ts",
  "fleetd/test/managed_hands_builds.test.ts",
  "fleetd/test/managed_hands_changes.test.ts",
  "fleetd/test/managed_hands_computer.test.ts",
  "fleetd/test/managed_hands_faults.test.ts",
  "fleetd/test/managed_hands_files.test.ts",
  "fleetd/test/managed_hands_folders.test.ts",
  "fleetd/test/managed_hands_restore.test.ts",
  "fleetd/test/managed_hands_user.test.ts",
  "fleetd/test/managed_net.test.ts",
]);

/** The test files that run without a trace. Their results hold for the very same tree alone, so a file here runs for nearly every
 * change. None of them may be named in SUDO too, which comes first. */
export const UNTRACED = new Set([
  // A trace slows them until a test comes near its time limit, or runs out of the turns it counts.
  "engine/test/tasks/landings_outages.test.ts",
  "fleetd/test/managed_hands.test.ts",
  "fleetd/test/managed_hands_ends.test.ts",
  "fleetd/test/managed_hands_ends_waits.test.ts",
  "fleetd/test/managed_hands_fuse.test.ts",
  "fleetd/test/managed_hands_sleep.test.ts",
  "fleetd/test/managed_hands_throughput.test.ts",
  "fleetd/test/managed_hands_tools.test.ts",
  "fleetd/test/managed_hands_tools_removal.test.ts",
  "fleetd/test/managed_hands_tools_scan.test.ts",
  "fleetd/test/managed_hands_wake.test.ts",
  "fleetd/test/managed_hands_wake_cut.test.ts",
  "fleetd/test/managed_hands_wake_fuse.test.ts",
  "fleetd/test/publish_hang_retry.test.ts",
  "fleetd/test/release_signed.test.ts",
  "fleetd/test/sandbox/hosted_files_links.test.ts",
  // A trace never keeps their results: they ask a server to start programs, which nobody watches, or hold open a file whose name
  // leads elsewhere by then. It only made them slower.
  "fleetd/test/browser-passkeys.test.ts",
  "fleetd/test/lead-handoff.test.ts",
  "fleetd/test/managed/repos.test.ts",
  "fleetd/test/managed_hands_readonly.test.ts",
  "fleetd/test/node-browser.test.ts",
  "fleetd/test/node/actions.test.ts",
  "fleetd/test/node/agent-home.test.ts",
  "fleetd/test/node/kept_connections.test.ts",
  "fleetd/test/node/lead_asking.test.ts",
  "fleetd/test/node/removed.test.ts",
  "fleetd/test/node/scope-restart.test.ts",
  "fleetd/test/node/scratch.test.ts",
  "fleetd/test/node/secret_output.test.ts",
  "fleetd/test/node/sessions.test.ts",
  "fleetd/test/node/sessions_antigravity.test.ts",
  "fleetd/test/node/sessions_opencode.test.ts",
  "fleetd/test/node/sessions_tools_resume.test.ts",
  "fleetd/test/node/start_many_kept.test.ts",
  "fleetd/test/node/storage.test.ts",
  "fleetd/test/node/store_disk.test.ts",
  "fleetd/test/node/tool_options.test.ts",
  "fleetd/test/personal-computer.test.ts",
  "fleetd/test/personal-computer-child.test.ts",
  "fleetd/test/personal-computer-mac-screen.test.ts",
]);

export type Test = { name: string; file: string; suite: Suite; env: Record<string, string>; how: "sudo" | "untraced" | undefined };

const FOUND = new RegExp(`^(?:fleetd|engine)/.*${TESTS}`, "is");
/** The binary's own tests, which fleetd-build runs. */
const BINARY = "fleetd/test/blackbox/";

export function testsOf(tree: Tree): Test[] {
  const all: Test[] = [];
  for (const file of tree.paths()) {
    if (FOUND.test(file) && !file.startsWith(BINARY) && !SUITES.some((suite) => suite.files.test(file))) throw new Error(`${file}: no job would run this test. Write its name on one line and the end of it in small letters, as in a.test.ts.`);
    for (const suite of SUITES) {
      if (!suite.files.test(file)) continue;
      for (const { ending, env } of suite.variants) all.push({ name: file + ending, file, suite, env, how: SUDO.has(file) ? "sudo" : UNTRACED.has(file) ? "untraced" : undefined });
    }
  }
  return all;
}

/** `job`'s own lines of the workflow, and what stands above all jobs. */
export function jobText(workflow: string, job: string): string {
  const [head = "", jobs = ""] = workflow.split(/^jobs:$/m);
  const own = new RegExp(`^  ${job}:\\n(?:(?:   .*|\\s*)\\n)*`, "m").exec(jobs);
  if (!own) throw new Error(`no job ${job} in the workflow`);
  return head + own[0];
}

/** Bun and the runner's image. */
export const computer = (env: Record<string, string | undefined> = process.env, bun = `${Bun.version} ${Bun.revision}`): Record<string, string> => ({
  bun,
  computer: `${process.platform} ${process.arch} ${env.ImageOS ?? ""} ${env.ImageVersion ?? ""}`,
});

/** The word for where these tests run: Bun, the runner's image, the job's own lines in ci.yml and the code that keeps results.
 * The image's version stands by itself in it, as a pass on a newer one counts here too (store.ts). */
export function where(repo: string, job: string, env: Record<string, string | undefined> = process.env, bun = `${Bun.version} ${Bun.revision}`): string {
  const code = createHash("sha256");
  for (const name of readdirSync(import.meta.dir).sort()) code.update(name).update(readFileSync(join(import.meta.dir, name)));
  const rest = setting({
    ...computer({ ...env, ImageVersion: "" }, bun),
    job: jobText(readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8"), job),
    code: code.digest("hex"),
  });
  return on(rest, env.ImageVersion);
}
