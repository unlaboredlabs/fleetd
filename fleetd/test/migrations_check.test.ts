// .github/migrations-check.mjs, CI's and scripts/check.sh's check of a PR's hub migrations, run on a throwaway repo:
// here the part that fails a PR whose new migration repeats another one.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempHome } from "./helpers.ts";

setDefaultTimeout(30_000);

const CHECK = join(import.meta.dir, "../../.github/migrations-check.mjs");
const DIR = "fleetd/src/hub/store/migrations";

let homes: { done: () => void }[] = [];
afterEach(() => {
  for (const h of homes) h.done();
  homes = [];
});

/** A repo whose `main` has two migrations, and the check's outcome for branch `pr` adding `files` on it. */
function check(files: Record<string, string>) {
  const home = tempHome();
  homes.push(home);
  const dir = join(home.dir, "repo");
  const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const sh = (cmd: string) => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  };
  const write = (all: Record<string, string>) => {
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  mkdirSync(dir, { recursive: true });
  sh("git init -q -b main");
  write({
    "fleetd/src/hub/store/migrations.ts": "export const REWRITTEN = {};\n",
    [`${DIR}/202612011200_bots.sql`]: "-- The bots.\nCREATE TABLE bots (id TEXT PRIMARY KEY);\n",
    [`${DIR}/202612011301_review_level.sql`]: "ALTER TABLE bots ADD COLUMN review_level TEXT;\nUPDATE bots SET review_level = 'standard';\n",
  });
  sh("git add -A && git commit -q -m base && git checkout -q -b pr");
  write(files);
  sh("git add -A && git commit -q -m pr");
  const r = Bun.spawnSync([process.execPath, CHECK, "main", "pr"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  return { exitCode: r.exitCode, said: r.stderr.toString().trim() };
}

test("a new migration of its own passes", () => {
  expect(check({ [`${DIR}/202612011302_review_panel.sql`]: "ALTER TABLE bots ADD COLUMN review_second TEXT;\n" })).toEqual({ exitCode: 0, said: "" });
});

test("a copy of a migration the base has, under a later name, fails", () => {
  const out = check({ [`${DIR}/202612011302_review_level.sql`]: "ALTER TABLE bots ADD COLUMN review_level TEXT;\nUPDATE bots SET review_level = 'standard';\n" });
  expect(out.exitCode).toBe(1);
  expect(out.said).toContain("202612011302_review_level.sql: the same as 202612011301_review_level.sql; a migration runs once, so drop the copy");
  expect(out.said).toContain("202612011302_review_level.sql: adds column bots.review_level, which 202612011301_review_level.sql already did");
});

test("a migration that adds a column or creates a table an earlier one did fails, whatever else it holds", () => {
  const out = check({ [`${DIR}/202612011302_again.sql`]: "-- Again.\nalter table `bots` add `review_level` TEXT;\nCREATE TABLE IF NOT EXISTS bots (id TEXT);\nCREATE TABLE Bots (id TEXT);\n" });
  expect(out.exitCode).toBe(1);
  expect(out.said).toBe(
    "hub migrations:\n202612011302_again.sql: adds column bots.review_level, which 202612011301_review_level.sql already did\n" +
      "202612011302_again.sql: creates table bots, which 202612011200_bots.sql already did",
  );
});

test("a table or column dropped or renamed away may come back", () => {
  const out = check({
    [`${DIR}/202612011302_level_renamed.sql`]: "ALTER TABLE bots RENAME COLUMN review_level TO level;\nALTER TABLE bots ADD COLUMN review_level TEXT;\n",
    [`${DIR}/202612011303_rebuild.sql`]: "CREATE TABLE bots_new (id TEXT PRIMARY KEY);\nDROP TABLE bots;\nALTER TABLE bots_new RENAME TO bots;\n",
    [`${DIR}/202612011304_rebuild_again.sql`]: "CREATE TABLE bots_new (id TEXT);\nDROP TABLE bots;\nALTER TABLE bots_new RENAME TO bots;\nALTER TABLE bots ADD COLUMN review_level TEXT;\n",
  });
  expect(out).toEqual({ exitCode: 0, said: "" });
});
