import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { isoMs } from "fleetd/hub/store/time";
import { NO_COMMIT } from "../../src/github/base_reads.ts";
import { scanJob } from "../../src/tasks/work/landings.ts";
import { LINKED } from "../../src/tasks/work/seams.ts";
import { lockScope } from "../../src/tasks/work/store.ts";
import { clock } from "../link/fixtures.ts";
import { setup, a, asks, bot, db, dir, git, heard, hosted, logged, mine, oldMerge, installGitHub, onGitHub, one, onlyShop, origin, pass, push, pushMain, pushes, recorded, two, watches } from "./landings_kit.ts";

setup();

installGitHub();

test("the base rolled back, created again or left with a gap while its first read fails: each merge pushed onto it since is recorded once, however old it is, and none that was rolled back", async () => {
  /** Pushes a commit that is rolled back later. */
  const discard = () => push("Rolled back later", "discard.txt", clock.at);
  const rollBack = () => {
    git(mine, "reset", "--quiet", "--hard", "HEAD~1");
    pushMain("--force");
  };
  // Each: before the outage, during it, how much of the history GitHub keeps, and whether more may be missing. Every
  // merge was made two days before it was pushed, so its date doesn't tell.
  const cases: Record<string, { first?: () => Promise<unknown>; during: (merge: () => string) => Promise<string[]>; kept?: number; missing: boolean }> = {
    "rollback-first": { during: async (merge) => (await discard(), rollBack(), [merge()]), kept: 2, missing: true },
    "creation-first": {
      during: async (merge) => {
        merge();
        Object.assign(pushes[0]!, { before: NO_COMMIT, activity_type: "branch_creation" });
        return [merge()];
      },
      kept: 2,
      missing: true,
    },
    "rollback-between": { during: async (merge) => [merge(), await discard(), (rollBack(), merge())].filter((_, i) => i !== 1), kept: 4, missing: true },
    "gap-between": {
      during: async (merge) => {
        const shas = [merge(), merge(), merge()];
        pushes.splice(1, 1);
        return shas;
      },
      kept: 2,
      missing: true,
    },
    "rolled-often": {
      during: async (merge) => {
        const sha = merge();
        for (let i = 0; i < 10; i++) {
          await discard();
          rollBack();
        }
        return [sha];
      },
      kept: 21,
      missing: true,
    },
    "rolled-below": { first: discard, during: async (merge) => (rollBack(), [merge(), merge()]), missing: false },
  };
  const github = onGitHub(["web", ...Object.keys(cases).flatMap((name) => [name, `${name}-here`])]);
  try {
    clock.at += 2 * 86_400_000;
    for (const [name, { first, during, kept = 100, missing }] of Object.entries(cases)) {
      for (const repo of [name, `${name}-here`]) {
        await first?.();
        clock.at += 60_000;
        const here = repo === name ? undefined : await bot(repo);
        const own = here?.scope ?? (await hosted(repo, repo));
        if (here) {
          await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
          renameSync(here.root, `${here.root}.away`);
        } else await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
        github.state.down = true;
        github.state.kept = kept;
        await github.scan(own);
        clock.at += 60_000;
        let n = 0;
        const shas = await during(() => {
          clock.at += 60_000;
          return oldMerge(`feat/${repo}-${n++}`);
        });
        if (here) renameSync(`${here.root}.away`, here.root);
        github.state.down = false;
        clock.at += 3_600_000;
        for (let i = 0; i < 3; i++) await github.scan(own);
        const told = [...(missing ? ["can't tell all that landed there since"] : []), ...shas.map((sha) => sha.slice(0, 7))];
        expect([repo, (await recorded(own.repoKey)).map((sha) => sha.slice(0, 7))]).toEqual([repo, shas.map((sha) => sha.slice(0, 7))]);
        expect([repo, ...(await heard(repo)).slice(1)]).toEqual([repo, ...told.map((words) => expect.stringContaining(words))]);
        expect(await db.admin`select 1 from landings where team_id = ${a.id} and repo_key = ${own.repoKey}`).toHaveLength(shas.length);
        await onlyShop();
      }
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub's limit spent at the first read of an installation two bots share: the other instance says it too, with no ask of its own", async () => {
  const github = onGitHub(["web", "first-app", "second-app"]);
  try {
    clock.at += 2 * 86_400_000;
    const [first, second] = [await hosted("first-app", "first-app"), await hosted("second-app", "second-app")];
    for (const own of [first, second]) await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    github.gh.asked.length = 0;
    github.gh.failNext = [{ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }];
    expect(await logged(() => github.scan(first))).toEqual(["landings: the base was not read project=first-app: rate_limited"]);
    clock.at -= 50_000;
    expect(await logged(() => github.scan(second, two.service))).toEqual(["landings: the base was not read project=second-app: rate_limited"]);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/app/installations/11"]);
    // Read once GitHub answers: nothing is left of the limit.
    clock.at += 60_000;
    expect(await logged(() => github.scan(second, two.service))).toEqual([]);
    expect(await db.admin`select 1 from github_installations where team_id = ${a.id} and limited_until_ms is not null`).toHaveLength(0);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's repo with no commit yet is asked for its branches once a scan; one with more than an answer keeps is asked for its base too", async () => {
  const { root, scope: own } = await bot("empty");
  const scan = () => scanJob(LINKED).outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: own, attempts: 1 });
  const bare = join(dir, "empty.git");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", bare);
  git(root, "config", "--unset", `url.${origin}.insteadOf`);
  git(root, "config", `url.${bare}.insteadOf`, "https://github.com/acme/empty.git");
  await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
  asks.length = 0;
  const asked = () => asks.filter((ask) => ask.cwd === root).map((ask) => ask.git);
  expect(await logged(async () => {
    for (let n = 0; n < 3; n++) {
      clock.at += 60_000;
      await scan();
    }
  })).toEqual([]);
  expect(asked()).toEqual(["ls-remote", "ls-remote", "ls-remote"]);

  const head = git(mine, "rev-parse", "HEAD");
  git(mine, "push", "--quiet", bare, "main", ...Array.from({ length: 40 }, (_, n) => `main:refs/heads/z${n}`));
  asks.length = 0;
  await scan();
  expect(asked()).toEqual(["ls-remote", "ls-remote"]);
  expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: head }]);
  await onlyShop();
});

test("GitHub's limit spent at the first read of the App's installation: that is the reason said, at the next tries too", async () => {
  const github = onGitHub(["web", "unread-app"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("unread-app", "unread-app");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await db.admin`update github_installations set read_ms = null, failed_ms = null, repos = '[]' where team_id = ${a.id}`;
    github.gh.asked.length = 0;
    github.gh.failNext = [{ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }];
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=unread-app: rate_limited"]);
    clock.at -= 60_000;
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=unread-app: rate_limited"]);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/app/installations/11"]);
    expect(await heard("unread-app")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's first read of a base that gets no answer, or finds no such branch: what lands from then on is recorded and told", async () => {
  for (const why of ["dropped", "no-branch"]) {
    const { scope: own } = await bot(why);
    await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    let dropped = why === "dropped";
    const job = scanJob({ ...LINKED, git: async (...ask) => (dropped ? undefined : await LINKED.git(...ask)) });
    const scan = () => job.outside({ service: one.service, team: a.id, clock }, { jobId: "scan", kind: "tasks.scan", data: own, attempts: 1 });
    if (!dropped) git(origin, "branch", "-m", "main", "other");
    const since = isoMs(clock.at);
    const lines = await logged(scan);
    if (!dropped) git(origin, "branch", "-m", "other", "main");
    dropped = false;
    expect(lines).toEqual(why === "dropped" ? [] : ["landings: the base was not read project=no-branch: no_branch"]);
    const sha = await push(`After ${why}`, "first-read.txt", clock.at);
    clock.at += 3_600_000;
    await scan();
    await scan();
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect(await heard(why)).toEqual([
      ...(why === "dropped" ? [] : [expect.stringContaining("the repo has no branch main now")]),
      expect.stringContaining(`can't tell all that landed there since ${since}`),
      expect.stringContaining(sha.slice(0, 7)),
    ]);
    await onlyShop();
  }
});

test("a hosted bot's branch that isn't there at the first read: its lead hears so once, and what lands as it is back is recorded and told", async () => {
  const github = onGitHub(["web", "absent"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("absent", "absent");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.branch = false;
    const lines = await logged(async () => {
      for (let i = 0; i < 3; i++) await github.scan(own);
    });
    expect(lines).toEqual(["landings: the base was not read project=absent: no_branch"]);
    const sha = await push("As the branch is back", "absent.txt", clock.at);
    github.state.branch = true;
    clock.at += 3_600_000;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect(await heard("absent")).toEqual([expect.stringContaining("the repo has no branch main now"), expect.stringContaining(sha.slice(0, 7))]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's folder gone before the base's first read: what lands until it is back is recorded, and its lead hears once that more may be missing", async () => {
  const { root, scope: own } = await bot("late");
  await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
  renameSync(root, `${root}.away`);
  await pass();
  const since = isoMs(clock.at);
  const sha = await push("While the folder was away", "late.txt", clock.at);
  renameSync(`${root}.away`, root);
  clock.at += 3_600_000;
  await pass();
  await pass();
  expect(await recorded(own.repoKey)).toEqual([sha]);
  expect(await heard("late")).toEqual([expect.stringContaining("doesn't exist on devbox any more"), expect.stringContaining(`can't tell all that landed there since ${since}`), expect.stringContaining(sha.slice(0, 7))]);
  await onlyShop();
});

test("GitHub's limit spent as the App asks for its token: that is the reason said, not that GitHub doesn't answer", async () => {
  const github = onGitHub(["web", "mint"]);
  try {
    clock.at += 2 * 86_400_000;
    // The installation read, so the token is all that is asked for next.
    const web = await hosted("web", "web");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, web));
    await github.scan(web);
    const own = await hosted("mint", "mint");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.gh.asked.length = 0;
    github.gh.failNext = [{ status: 429, headers: { "retry-after": "3600" }, body: { message: "API rate limit exceeded" } }];
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=mint: rate_limited"]);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/app/installations/11/access_tokens"]);
    expect(await heard("mint")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub's limit spent, then its refusal of the App: the refusal is told too, once", async () => {
  const github = onGitHub(["web", "spent"]);
  try {
    clock.at += 3_600_000;
    const own = await hosted("spent", "spent");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.down = true;
    github.state.failure = () => Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "retry-after": "3600" } });
    expect(await logged(() => github.scan(own))).toEqual(["landings: the base was not read project=spent: rate_limited"]);
    github.state.failure = () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    clock.at += 2 * 3_600_000;
    await github.scan(own);
    clock.at += 86_400_000;
    await github.scan(own);
    expect(await heard("spent")).toEqual([expect.stringContaining("fleetd has spent the requests GitHub allows it for now"), expect.stringContaining("Resource not accessible by integration")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a hosted bot's reason that changes is told too, once: GitHub down, then the branch gone, then the App", async () => {
  const github = onGitHub(["web", "turns"]);
  try {
    clock.at += 3_600_000;
    const own = await hosted("turns", "turns");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    expect(await watches(own.repoKey)).toHaveLength(1);
    expect(await heard("turns")).toEqual([]);
    const day = async () => {
      for (let i = 0; i < 24; i++) {
        clock.at += 3_600_000;
        await github.scan(own);
      }
    };
    github.state.down = true;
    await github.scan(own);
    github.state.down = false;
    github.state.branch = false;
    // Within the hour of the last line it waits; then it is told, and not again, GitHub down in between or not.
    await github.scan(own);
    expect(await heard("turns")).toHaveLength(1);
    await day();
    github.state.down = true;
    await day();
    github.state.down = false;
    await day();
    const gone = "fleetd can't see what lands on main of github.com/acme/turns: the repo has no branch main now. Merges and pushes made outside fleetd stay unseen until it is back.";
    expect((await heard("turns")).slice(1)).toEqual([gone]);
    github.gh.installs = [{ id: 11, account: "acme", all: false, repos: ["acme/web"] }];
    await day();
    await day();
    expect((await heard("turns")).slice(2)).toEqual([expect.stringContaining("fleetd's GitHub App doesn't reach the repo")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});
