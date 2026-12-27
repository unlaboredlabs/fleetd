// The regeneration script's migrations, in a throwaway git repo with an `origin/main` and no network, as fleetd's own
// test/regen_script.test.ts has them: ./regen.test.ts fakes the machine, so nothing else puts the script through a shell.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseRegenerate, said, scriptArgv } from "../../src/train/regen_script.ts";

// Each git step is a process of its own: a loaded machine takes longer than bun's 5 s.
setDefaultTimeout(30_000);

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const CONFIG = parseRegenerate(JSON.stringify({ generated: ["list.txt"], run: ["ls db > list.txt"], migrations: "db/" }));

/**
 * A stacked PR: `below` adds `db/0005_level.sql`, `pr` builds on it with a `db/0006_panel.sql` of its own, and `main`
 * took `below` squashed, its migration renamed to sort after main's `0007_metrics.sql`, as `level` there.
 */
function stacked(level: string) {
  const home = mkdtempSync(join(tmpdir(), "regen-"));
  homes.push(home);
  const dir = join(home, "repo");
  mkdirSync(dir);
  const env = { ...process.env, HOME: home, FLEETD_NODE_HOME: join(home, "node"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const run = (argv: string[]) => {
    const r = Bun.spawnSync(argv, { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
    return { exitCode: r.exitCode, outputTail: `${r.stdout}${r.stderr}` };
  };
  const sh = (command: string) => {
    const r = run(["sh", "-c", command]);
    if (r.exitCode !== 0) throw new Error(`${command}: ${r.outputTail}`);
    return r.outputTail.trim();
  };
  const commit = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    sh(`ls db > list.txt && git add -A && git commit -q -m 'Add ${path}'`);
  };
  sh("git init -q -b main");
  commit("db/0001_init.sql", "CREATE TABLE bots (id TEXT);\n");
  sh("git checkout -q -b pr");
  commit("db/0005_level.sql", LEVEL);
  commit("db/0006_panel.sql", "ALTER TABLE bots ADD COLUMN panel TEXT;\n");
  sh("git checkout -q main");
  commit("db/0007_metrics.sql", "CREATE TABLE metrics (id TEXT);\n");
  commit("db/0008_level.sql", level);
  sh("git update-ref refs/remotes/origin/main main");
  return { sh, regenerate: () => run(scriptArgv("acme/web", "main", sh("git rev-parse pr"), "Add panel", CONFIG)) };
}
const LEVEL = "ALTER TABLE bots ADD COLUMN level TEXT;\n";

test("a rebase drops the migration the base already has under another name, and renames only the PR's own", () => {
  const r = stacked(LEVEL);
  const out = r.regenerate();
  expect(out.outputTail).toContain("fleetd-regenerate: dropped 0005_level.sql: main already has it as 0008_level.sql");
  expect(out.exitCode).toBe(0);
  const sha = said(out).slice("done ".length);
  expect(r.sh(`git diff --name-status main ${sha} -- db/`)).toMatch(/^A\tdb\/\d{12}_panel\.sql$/);
});

test("a rebase refuses a migration named as one the base took since the fork, with other content", () => {
  const out = stacked("ALTER TABLE bots ADD COLUMN level TEXT NOT NULL DEFAULT 'standard';\n").regenerate();
  expect(out.exitCode).toBe(3);
  expect(said(out)).toBe(
    "it adds 0005_level.sql, named as 0008_level.sql, which main took since the branch forked but with other content: drop the copy from the branch, or give a new migration a name of its own",
  );
});
