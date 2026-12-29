import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { isoMs } from "fleetd/hub/store/time";
import { lockScope } from "../../src/tasks/work/store.ts";
import { clock } from "../link/fixtures.ts";
import { setup, a, bot, db, git, gitAt, heard, hosted, logged, mine, oldMerge, installGitHub, onGitHub, one, onlyShop, push, pushMain, recorded, watches } from "./landings_kit.ts";

setup();

installGitHub();

test("a base only bots on fleetd's own computers land on is read from GitHub: what lands outside is recorded and told once, after an outage too", async () => {
  const github = onGitHub(["web", "early"]);
  try {
    // GitHub down before the App's installation was ever read: that says nothing about what the App reaches.
    const early = await hosted("early", "early");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, early));
    github.gh.failNext = Array.from({ length: 20 }, () => ({ status: 503 }));
    expect(await logged(() => github.scan(early))).toEqual(["landings: the base was not read project=early: unanswered"]);
    github.gh.failNext = [];
    clock.at += 3_600_000;
    expect(await logged(() => github.scan(early))).toEqual([]);

    const own = await hosted("web", "web");
    await hosted("web-two", "web");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    expect(await heard("web")).toEqual([]);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: git(mine, "rev-parse", "HEAD") }]);
    // Nothing new: one read a pass, answered as unchanged, which GitHub doesn't count.
    github.gh.asked.length = 0;
    await github.scan(own);
    expect(github.gh.asked.map((ask) => ask.path)).toEqual(["/repos/acme/web/git/ref/heads/main"]);
    expect(github.state.unchanged).toBe(1);

    // A branch merged by hand and a commit pushed straight: each is one landing, the branch's own commits none.
    git(mine, "switch", "--quiet", "-c", "feat/cart");
    await Bun.write(join(mine, "cart.ts"), "cart");
    git(mine, "add", "cart.ts");
    git(mine, "commit", "--quiet", "-m", "Work on the cart");
    git(mine, "switch", "--quiet", "main");
    git(mine, "merge", "--quiet", "--no-ff", "-m", "Merge branch 'feat/cart'", "feat/cart");
    const merge = git(mine, "rev-parse", "HEAD");
    const straight = await push("Straight to main", "web.txt");
    // GitHub is down for a day: one line for each lead, whatever the number of tries.
    github.state.down = true;
    const lines = await logged(async () => {
      for (let i = 0; i < 3; i++) await github.scan(own);
      clock.at += 86_400_000;
      await github.scan(own);
    });
    expect(new Set(lines)).toEqual(new Set(["web", "web-two"].map((name) => `landings: the base was not read project=${name}: unanswered`)));
    for (const name of ["web", "web-two"]) expect(await heard(name)).toEqual(["fleetd can't see what lands on main of github.com/acme/web: GitHub doesn't answer fleetd. Merges and pushes made outside fleetd stay unseen until it does."]);
    expect(await recorded(own.repoKey)).toEqual([]);
    // Back: both recorded, with their files, and told once to each.
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([merge, straight]);
    const rows = await db.admin<{ data: { paths: string[]; subject: string; authorEmail: string; headBranch: string | null } }[]>`select data from landings where team_id = ${a.id} and sha = ${merge} and repo_key = ${own.repoKey}`;
    expect(rows[0]!.data).toMatchObject({ paths: ["cart.ts"], subject: "Merge branch 'feat/cart'", authorEmail: "ada@example.com", headBranch: "feat/cart" });
    for (const name of ["web", "web-two"]) expect((await heard(name)).slice(1)).toEqual([merge, straight].map((sha) => expect.stringContaining(sha.slice(0, 7))));
    // More commits than one page of GitHub's comparison: the landing is found past them, and the branch's own are none.
    git(mine, "switch", "--quiet", "-c", "feat/long");
    for (let i = 0; i < 120; i++) git(mine, "commit", "--quiet", "--allow-empty", "-m", `Step ${i}`);
    git(mine, "switch", "--quiet", "main");
    git(mine, "merge", "--quiet", "--no-ff", "-m", "Merge branch 'feat/long'", "feat/long");
    const long = await push("After the long branch", "web.txt");
    await github.scan(own);
    expect((await recorded(own.repoKey)).slice(2)).toEqual([git(mine, "rev-parse", "HEAD~1"), long]);
    // The base rewritten, and the commit last read gone from GitHub: only what is new since the watch began is told.
    await db.admin`update landing_watch set last_sha = ${"d".repeat(40)} where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    const after = await push("After the rewrite", "web.txt", clock.at + 86_400_000);
    await github.scan(own);
    expect((await recorded(own.repoKey)).at(-1)).toBe(after);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: after }]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub down at the first read of a hosted bot's base: what lands meanwhile is recorded and told once", async () => {
  const github = onGitHub(["web", "fresh"]);
  try {
    clock.at += 2 * 86_400_000; // Past what the tests before made; the installation is read again, with this repo in it.
    const own = await hosted("fresh", "fresh");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.down = true;
    await github.scan(own);
    expect(await heard("fresh")).toEqual([expect.stringContaining("GitHub doesn't answer fleetd")]);
    const sha = await push("Landed before the first read", "fresh.txt", clock.at + 30_000);
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect((await heard("fresh")).slice(1)).toEqual([expect.stringContaining(sha.slice(0, 7))]);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: sha }]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub down at the first read: what is pushed while that read waits, a merge made days before, and each commit of a rebased PR are all recorded", async () => {
  const github = onGitHub(["web", "waits"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("waits", "waits");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const shas: string[] = [];
    github.state.down = true;
    github.state.during = async () => {
      clock.at += 5_000;
      shas.push(await push("Pushed while the read waits", "waits.txt", clock.at));
      clock.at += 5_000;
    };
    await github.scan(own);
    shas.push(oldMerge("feat/old"));
    for (const step of ["one", "two"]) shas.push(await push(`Rebased ${step}`, "waits.txt", clock.at));
    for (const sha of shas.slice(-2)) github.state.rebased.add(sha);
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual(shas);
    expect((await heard("waits")).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));

    // The same for a base rewritten since, whose commit last read is gone from GitHub.
    await db.admin`update landing_watch set last_sha = ${"d".repeat(40)} where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    shas.push(oldMerge("feat/older"));
    expect(await logged(() => github.scan(own))).toEqual([]);
    expect(await recorded(own.repoKey)).toEqual(shas);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("where a base never read was can't be told, by GitHub or by git on a machine: every lead on it hears once that a landing may be missing", async () => {
  const github = onGitHub(["web", "unsure", "both"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("unsure", "unsure");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    github.state.down = true;
    github.state.history = false;
    await github.scan(own);
    const since = isoMs(clock.at);
    oldMerge("feat/unseen");
    const sha = await push("After the unseen one", "unsure.txt", clock.at);
    github.state.down = false;
    const lines = await logged(async () => {
      for (let i = 0; i < 3; i++) await github.scan(own);
    });
    const missing = (repo: string, at: string) => `fleetd reads main of github.com/acme/${repo} again, but can't tell all that landed there since ${at}: a merge or push made outside fleetd since then may be missing from what it told you. Check the branch's history.`;
    expect(lines).toEqual([`landings: what landed since ${since} may not all be recorded project=unsure`]);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect((await heard("unsure")).slice(1)).toEqual([missing("unsure", since), expect.stringContaining(sha.slice(0, 7))]);

    // A base that a machine's checkout reads after GitHub was down for the App.
    const { root, scope: both } = await bot("both");
    await hosted("both-hosted", "both");
    await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${both.repoKey}`;
    renameSync(root, `${root}.away`);
    github.state.down = true;
    await github.scan(both);
    const began = isoMs(clock.at);
    const shas: string[] = [];
    for (const step of ["one", "two"]) shas.push(await push(`Rebased ${step}`, "both.txt", clock.at));
    for (const each of shas) github.state.rebased.add(each);
    renameSync(`${root}.away`, root);
    github.state.down = false;
    clock.at += 3_600_000;
    await github.scan(both);
    await github.scan(both);
    expect(await recorded(both.repoKey)).toEqual(shas);
    for (const name of ["both", "both-hosted"]) expect((await heard(name)).slice(1)).toEqual([missing("both", began), ...shas.map((each) => expect.stringContaining(each.slice(0, 7)))]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a force push during an outage that brings a merge older than the watch: its lead hears once that a landing may be missing", async () => {
  const github = onGitHub(["web", "forced"]);
  const was = git(mine, "rev-parse", "HEAD");
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("forced", "forced");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    const since = isoMs(clock.at);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: was }]);
    github.state.down = true;
    await github.scan(own);
    // The commit last read is off the branch, but GitHub still has it to compare with.
    git(mine, "reset", "--quiet", "--hard", "HEAD~1");
    const made = clock.at - 86_400_000 * 2;
    git(mine, "switch", "--quiet", "-c", "feat/forced");
    gitAt(made, mine, "commit", "--quiet", "--allow-empty", "-m", "Work on feat/forced");
    git(mine, "switch", "--quiet", "main");
    gitAt(made, mine, "merge", "--quiet", "--no-ff", "-m", "Merge branch 'feat/forced'", "feat/forced");
    pushMain("--force");
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([]);
    expect(await watches(own.repoKey)).toEqual([{ base: "main", last_sha: git(mine, "rev-parse", "HEAD") }]);
    expect((await heard("forced")).slice(1)).toEqual([expect.stringContaining(`can't tell all that landed there since ${since}`)]);
  } finally {
    git(mine, "reset", "--quiet", "--hard", was);
    pushMain("--force");
    github.gh.stop();
    await onlyShop();
  }
});

test("a hosted bot's base whose reads all failed before a failed read began a watch: what landed since the bot was bound is recorded and told once", async () => {
  const github = onGitHub(["web", "before", "moved"]);
  try {
    clock.at += 2 * 86_400_000;
    // As the scanner before left it: it asked the bot's computer for git, was refused every time, and kept no watch.
    const refused = async (name: string, boundMs: number) => {
      const own = await hosted(name, name);
      await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
      await db.admin`update work_projects set updated_ms = ${boundMs}, scan_failing = true, scan_why = 'refused', scan_failed_ms = ${clock.at} where team_id = ${a.id} and project_id = ${name}`;
      return own;
    };
    const boundMs = clock.at;
    clock.at += 60_000;
    const shas = [oldMerge("feat/before"), await push("Before the new scanner", "before.txt", clock.at)];
    clock.at += 60_000;
    const own = await refused("before", boundMs);
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual(shas);
    expect(await heard("before")).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
    // One bound to this base only after its last failure: nothing of it was missed.
    const moved = await refused("moved", clock.at + 1);
    await github.scan(moved);
    expect(await heard("moved")).toEqual([]);
    expect(await watches(moved.repoKey)).toEqual([{ base: "main", last_sha: shas[1]! }]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});
