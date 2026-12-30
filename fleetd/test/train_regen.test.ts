// The train's regeneration of a PR with an early migration: one whose migration is named as one the base took since
// the branch forked, with other content, goes back to its writer even when the branch conflicts with nothing.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { git, GIT_ENV, Kit } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const kit = () => {
  const k = new Kit();
  kits.push(k);
  const checkout = join(k.dir, "checkout");
  git(k.dir, ["clone", "-q", k.origin, checkout]);
  k.host.checkout = checkout;
  const env = { ...GIT_ENV, HOME: k.dir, FLEETD_NODE_HOME: join(k.dir, "node") };
  k.host.nodeRun = async (_checkout, _cwd, argv) => {
    k.host.nodeRuns.push(argv);
    const r = Bun.spawnSync(argv, { cwd: checkout, env, stdout: "pipe", stderr: "pipe" });
    return { exitCode: r.exitCode, outputTail: `${r.stdout}${r.stderr}` };
  };
  return k;
};

/** Main with `.fleetd/regenerate.json` and `db/0001_init.sql`, PR #8 with `db/0005_level.sql`, then main taking `db/0008_level.sql` with other content. */
function doubledMigration(): Kit {
  const k = kit();
  k.commitMain({
    ".fleetd/regenerate.json": JSON.stringify({ generated: [], run: [], migrations: "db/" }),
    "db/0001_init.sql": "CREATE TABLE bots (id TEXT);\n",
  });
  k.pr(8, "fleetd/T8-level", {
    "db/0005_level.sql": "ALTER TABLE bots ADD COLUMN level TEXT;\n",
    "src/panel.txt": "panel\n",
  });
  k.commitMain({
    "db/0007_metrics.sql": "CREATE TABLE metrics (id TEXT);\n",
    "db/0008_level.sql": "ALTER TABLE bots ADD COLUMN level TEXT NOT NULL DEFAULT 'standard';\n",
  });
  return k;
}

test("a PR whose migration is named as one its base took, with other content, goes back to its writer though it conflicts with nothing", async () => {
  const k = doubledMigration();
  await k.enqueue(8);
  await k.settle();
  await k.train.regenerationsDone();
  await k.settle();

  const refusal =
    "it adds 0005_level.sql, named as 0008_level.sql, which main took since the branch forked but with other content: drop the copy from the branch, or give a new migration a name of its own";
  expect(k.host.nodeRuns.map((argv) => argv.slice(0, 2))).toEqual([["git", "fetch"], ["sh", "-c"]]);
  expect(k.gh.log.filter((l) => l.startsWith("merge "))).toEqual([]);
  expect(git(k.origin, ["ls-tree", "--name-only", "main", "db/"]).split("\n")).not.toContain("db/0005_level.sql");
  expect(k.change(8)).toMatchObject({ state: "needs_rebase" });
  expect(k.change(8).lastError).toEndWith(refusal);
  expect(k.host.sends.filter(([id, text]) => id === "T8" && text.includes(refusal))).toHaveLength(1);
});

test("a failed config read at admission preserves the fork point for the migration check", async () => {
  const k = doubledMigration();
  const host = k.train.github;
  const file = host.file.bind(host);
  let failed = false;
  host.file = async (repo, path, ref) => {
    if (!failed && path === ".fleetd/regenerate.json") {
      failed = true;
      throw new Error("temporarily unavailable");
    }
    return file(repo, path, ref);
  };
  await k.enqueue(8);
  expect(failed).toBe(true);
  await k.settle();
  await k.train.regenerationsDone();
  await k.settle();
  expect(k.gh.log).not.toContain("rebase #8");
  expect(k.gh.log).not.toContain("merge #8");
  expect(k.change(8).state).toBe("needs_rebase");
  expect(k.change(8).lastError).toContain("named as 0008_level.sql");
});

test("an unrelated regeneration failure on an early migration without a conflict still lets the PR go on", async () => {
  const k = doubledMigration();
  k.host.nodeRun = async (_checkout, _cwd, argv) => {
    k.host.nodeRuns.push(argv);
    return { exitCode: 1, outputTail: "network unreachable\n" };
  };
  await k.enqueue(8);
  await k.settle();
  await k.train.regenerationsDone();
  await k.settle();

  expect(k.change(8).state).toBe("merged");
  expect(k.host.sends.filter(([id]) => id === "T8")).toEqual([]);
});
