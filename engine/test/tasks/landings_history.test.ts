import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import type { Claim, WorkClaimOutput } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { lockScope } from "../../src/tasks/work/store.ts";
import { clock } from "../link/fixtures.ts";
import { setup, a, ada, agent, bot, db, heard, held, hosted, oldMerge, installGitHub, onGitHub, one, onlyShop, push, recorded, stateOf } from "./landings_kit.ts";

setup();

installGitHub();

test("a merge read long after it landed ends the claim it had then, not one made since on the same branch", async () => {
  const github = onGitHub(["web", "reused"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("reused", "reused");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
    await github.scan(own);
    github.state.down = true;
    const [then, reused] = [await claimed("feat/then"), await claimed("feat/reused")];
    clock.at += 60_000;
    await push("Merge branch 'feat/then'", "then.txt", clock.at);
    await push("Merge branch 'feat/reused'", "reused.txt", clock.at);
    // Its work is over, and the branch is used again.
    await db.admin`update work_claims set state = 'released' where team_id = ${a.id} and data ->> 'claimId' = ${reused.claimId}`;
    clock.at += 3 * 3_600_000;
    const since = await claimed("feat/reused");
    github.state.down = false;
    await github.scan(own);
    await github.scan(own);
    expect(await recorded(own.repoKey)).toHaveLength(2);
    expect(await stateOf(a, then.claimId)).toBe("landed");
    expect(await stateOf(a, since.claimId)).toBe("active");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a merge ends the claim its branch had when it was pushed, however new or old it is when read: on fleetd's own computers and on a machine", async () => {
  const github = onGitHub(["web", "pushed", "pushed-here"]);
  try {
    clock.at += 2 * 86_400_000;
    for (const name of ["pushed", "pushed-here"]) {
      const own = name === "pushed" ? await hosted(name, name) : (await bot(name)).scope;
      await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
      const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
      if (name === "pushed") {
        github.state.down = true;
        await github.scan(own);
      }
      // Made two days before its branch was claimed, and pushed while it was.
      const then = await claimed(`feat/${name}`);
      clock.at += 60_000;
      const old = oldMerge(`feat/${name}`);
      // Made and pushed a minute before its branch was claimed again.
      const short = await push(`Merge branch 'release/${name}'`, `${name}.txt`, clock.at);
      clock.at += 60_000;
      const since = await claimed(`release/${name}`);
      github.state.down = false;
      github.gh.asked.length = 0;
      await github.scan(own);
      await github.scan(own);
      expect(await recorded(own.repoKey)).toEqual([old, short]);
      expect([await stateOf(a, then.claimId), await stateOf(a, since.claimId)]).toEqual(["landed", "active"]);
      expect(github.gh.asked.filter((ask) => ask.path.includes("/activity"))).toHaveLength(1);
      const next = await ada.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The next work there", branch: `feat/${name}` });
      expect(next.status).toBe("claimed");
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("where nothing says when a merge was pushed, it ends the claims made before it was, to the second, and leaves those made after, also as it is being read", async () => {
  const github = onGitHub(["web", "unsaid"]);
  try {
    clock.at = Math.ceil(clock.at / 1000) * 1000 + 2 * 86_400_000;
    github.state.history = false;
    const { scope: own } = await bot("unsaid");
    const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
    // 400 ms before the merge, whose own time is in whole seconds.
    clock.at += 60_200;
    const before = await claimed("feat/unsaid");
    clock.at += 400;
    const first = await push("Merge branch 'feat/unsaid'", "unsaid.txt", clock.at);
    const recent = await push("Merge branch 'release/recent'", "unsaid.txt", clock.at);
    const old = oldMerge("release/old");
    const reading = oldMerge("release/reading");
    clock.at += 60_000;
    const since = [await claimed("release/recent"), await claimed("release/old")];
    const resume = Promise.withResolvers<void>();
    held.set(reading, resume.promise);
    const scan = github.scan(own);
    while (held.has(reading)) await Promise.race([scan, Bun.sleep(5)]);
    since.push(await claimed("release/reading"));
    resume.resolve();
    await scan;
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([first, recent, old, reading]);
    expect(await stateOf(a, before.claimId)).toBe("landed");
    expect(await Promise.all(since.map((c) => stateOf(a, c.claimId)))).toEqual(["active", "active", "active"]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a merge older than GitHub's history of the pushes leaves a claim made since alone, though a later push has it too", async () => {
  const github = onGitHub(["web", "beyond"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("beyond", "beyond");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await github.scan(own);
    clock.at += 60_000;
    const merge = await push("Merge branch 'release/beyond'", "beyond.txt", clock.at);
    clock.at += 7 * 86_400_000;
    const since = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The next release", branch: "release/beyond" })).claim as Claim;
    clock.at += 60_000;
    const later = await push("A later push", "beyond.txt", clock.at);
    github.state.kept = 1;
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([merge, later]);
    expect(await stateOf(a, since.claimId)).toBe("active");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a PR merged while its branch is claimed ends the claim, though its commit is older and GitHub has no history of the push", async () => {
  const github = onGitHub(["web", "merged-pr"]);
  try {
    clock.at += 2 * 86_400_000;
    github.state.history = false;
    const { scope: own } = await bot("merged-pr");
    clock.at += 3 * 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The second part", branch: "feat/two" })).claim as Claim;
    const made = clock.at - 2 * 60_000;
    clock.at += 60_000;
    github.state.rebased.add(await push("The second part", "two.txt", made));
    await github.scan(own);
    expect(await stateOf(a, claimed.claimId)).toBe("landed");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a PR whose merge names it and its branch ends the claim there was when it was merged, though its commit is older and GitHub has no history of the push", async () => {
  const github = onGitHub(["web", "named-pr"]);
  try {
    clock.at += 2 * 86_400_000;
    github.state.history = false;
    const { scope: own } = await bot("named-pr");
    clock.at += 3 * 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The named part", branch: "feat/named" })).claim as Claim;
    clock.at += 60_000;
    const sha = oldMerge("feat/named", "Merge pull request #97 from acme/feat/named");
    github.state.pulls = [{ number: 97, mergeSha: sha, mergedAt: isoMs(clock.at), base: "main", head: "feat/named" }];
    await github.scan(own);
    expect(await stateOf(a, claimed.claimId)).toBe("landed");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a merge whose commit is dated ahead of its push leaves a claim made after that push alone", async () => {
  const github = onGitHub(["web", "ahead"]);
  try {
    clock.at += 2 * 86_400_000;
    const { scope: own } = await bot("ahead");
    clock.at += 60_000;
    const sha = await push("Merge branch 'feat/ahead'", "ahead.txt", clock.at + 5 * 60_000);
    clock.at += 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The next part", branch: "feat/ahead" })).claim as Claim;
    clock.at += 10 * 60_000;
    await github.scan(own);
    expect(await recorded(own.repoKey)).toEqual([sha]);
    expect(await stateOf(a, claimed.claimId)).toBe("active");
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's folder gone before the base's first read, and a merge older than that pushed last: GitHub's history has each recorded", async () => {
  const github = onGitHub(["web", "older-tip"]);
  try {
    clock.at += 2 * 86_400_000;
    const { root, scope: own } = await bot("older-tip");
    await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
    renameSync(root, `${root}.away`);
    await github.scan(own);
    clock.at += 60_000;
    const claimed = (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: "The older part", branch: "feat/older-tip" })).claim as Claim;
    const shas = [await push("While the folder was away", "older-tip.txt", clock.at), oldMerge("feat/older-tip")];
    renameSync(`${root}.away`, root);
    clock.at += 3_600_000;
    github.gh.asked.length = 0;
    await github.scan(own);
    await github.scan(own);
    expect(await stateOf(a, claimed.claimId)).toBe("landed");
    // The one history says where the base was, and when the merge that ends the claim was pushed.
    expect(github.gh.asked.filter((ask) => ask.path.includes("/activity"))).toHaveLength(1);
    expect(await recorded(own.repoKey)).toEqual(shas);
    expect((await heard("older-tip")).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a machine's folders back while GitHub doesn't answer: what landed waits, whatever its age, and is recorded once GitHub does, which one of them asks", async () => {
  // Each: GitHub's answer, and how often one read asks for it.
  const failures: Record<string, [answer: () => Response, asks: number]> = {
    limited: [() => Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "retry-after": "3600" } }), 1],
    unanswered: [() => Response.json({ message: "Service Unavailable" }, { status: 503 }), 3],
    // The connection lost in the middle of the answer.
    cut: [() => new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("[{")), void setTimeout(() => c.error(new Error("cut")), 5)) })), 1],
  };
  const github = onGitHub(["web", ...Object.keys(failures)]);
  try {
    clock.at += 2 * 86_400_000;
    for (const [name, [failure, asks]] of Object.entries(failures)) {
      const bots = [name, `${name}-two`];
      const { root, scope: own } = await bot(name);
      const roots = [root, (await bot(bots[1]!, name)).root];
      await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
      for (const each of roots) renameSync(each, `${each}.away`);
      await github.scan(own);
      clock.at += 60_000;
      const shas = [await push("While the folder was away", `${name}.txt`, clock.at), oldMerge(`feat/${name}`)];
      for (const each of roots) renameSync(`${each}.away`, each);
      github.state.down = true;
      github.state.failure = failure;
      for (let hour = 0; hour < 3; hour++) {
        clock.at += 3_600_000;
        github.gh.asked.length = 0;
        await github.scan(own);
        expect(github.gh.asked.filter((ask) => ask.path.includes("/activity"))).toHaveLength(asks);
      }
      expect(await recorded(own.repoKey)).toEqual([]);
      github.state.down = false;
      clock.at += 3_600_000;
      await github.scan(own);
      await github.scan(own);
      expect(await recorded(own.repoKey)).toEqual(shas);
      // The outage was told when the folder went.
      for (const each of bots) expect((await heard(each)).slice(1)).toEqual(shas.map((sha) => expect.stringContaining(sha.slice(0, 7))));
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("GitHub's history of the pushes begins after the base's watch: what it has and what is dated since are recorded, and the lead hears once that more may be missing", async () => {
  const github = onGitHub(["web", "short-history", "short-here"]);
  try {
    clock.at += 2 * 86_400_000;
    for (const name of ["short-history", "short-here"]) {
      const here = name === "short-here" ? await bot(name) : undefined;
      const own = here?.scope ?? (await hosted(name, name));
      if (here) {
        await db.admin`delete from landing_watch where team_id = ${a.id} and repo_key = ${own.repoKey}`;
        renameSync(here.root, `${here.root}.away`);
      } else await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
      github.state.down = true;
      github.state.kept = 2;
      await github.scan(own);
      const since = isoMs(clock.at);
      clock.at += 60_000;
      const shas = [await push("Before the history begins", `${name}.txt`, clock.at)];
      clock.at += 86_400_000;
      // Pushed in the outage by GitHub's word, though made before it.
      shas.push(oldMerge(`feat/${name}`));
      clock.at += 7 * 86_400_000;
      shas.push(await push("The newest push", `${name}.txt`, clock.at));
      if (here) renameSync(`${here.root}.away`, here.root);
      github.state.down = false;
      await github.scan(own);
      await github.scan(own);
      expect(await recorded(own.repoKey)).toEqual(shas);
      expect((await heard(name)).slice(1)).toEqual([expect.stringContaining(`can't tell all that landed there since ${since}`), ...shas.map((sha) => expect.stringContaining(sha.slice(0, 7)))]);
    }
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});
