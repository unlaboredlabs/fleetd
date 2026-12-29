import { expect, test } from "bun:test";
import type { Claim, WorkClaimOutput } from "fleetd/contracts";
import { lockScope } from "../../src/tasks/work/store.ts";
import { testEnv } from "../env.ts";
import { clock } from "../link/fixtures.ts";
import { setup, a, agent, bot, db, git, gitAt, heard, hosted, mine, installGitHub, onGitHub, one, onlyShop, pushMain, recorded, stateOf } from "./landings_kit.ts";

setup();

// A machine pass scans every new commit in the shared checkout. Keep these pushes
// out of other tests' checkouts, and do the machine pass before the hosted-only gap.
installGitHub();

/** Add a long run of empty commits to the person's main in one git process. */
function steps(made: number, subjects: string[]) {
  const author = Math.floor(Date.now() / 1000);
  const stream = subjects.map((subject, i) => [
    "commit refs/heads/main",
    `author Ada <ada@example.com> ${author} +0000`,
    `committer Ada <ada@example.com> ${Math.floor(made / 1000)} +0000`,
    `data ${Buffer.byteLength(subject)}`,
    subject,
    i === 0 ? "from refs/heads/main^0\n" : "",
  ].join("\n")).join("\n");
  const ran = Bun.spawnSync(["git", "fast-import", "--quiet"], { cwd: mine, env: testEnv(), stdin: Buffer.from(stream) });
  if (ran.exitCode !== 0) throw new Error(ran.stderr.toString());
}

test("a push of more commits than a machine's answer keeps: its merges end the claims there were at the push, not one made since", async () => {
  const github = onGitHub(["web", "large"]);
  try {
    clock.at += 2 * 86_400_000;
    const { scope: own } = await bot("large");
    const claimed = async (branch: string) => (await agent.call<WorkClaimOutput>("work_claim", { repo: own.repoKey, title: `Work on ${branch}`, branch })).claim as Claim;
    const then = await claimed("feat/large");
    clock.at += 60_000;
    // Both merges and what follows them reach main in one push.
    const made = clock.at - 2 * 86_400_000;
    const merges = ["feat/large", "release/large"].map((branch) => {
      gitAt(made, mine, "commit", "--quiet", "--allow-empty", "-m", `Merge branch '${branch}'`);
      return git(mine, "rev-parse", "HEAD");
    });
    steps(made, Array.from({ length: 100 }, (_, i) => `Step ${i}`));
    pushMain();
    clock.at += 60_000;
    const since = await claimed("release/large");
    await github.scan(own);
    await github.scan(own);
    const all = await recorded(own.repoKey);
    expect([all.length, all.slice(0, 2)]).toEqual([102, merges]);
    expect([await stateOf(a, then.claimId), await stateOf(a, since.claimId)]).toEqual(["landed", "active"]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});

test("a gap of more commits than one scan reads: each is recorded, and the lead hears of them in one line, with their number and the newest five", async () => {
  const github = onGitHub(["web", "gap"]);
  try {
    clock.at += 2 * 86_400_000;
    const own = await hosted("gap", "gap");
    await one.service.db.transaction(a.id, (tx) => lockScope(tx, own));
    await db.admin`update work_projects set updated_ms = ${clock.at}, scan_failing = true, scan_why = 'refused', scan_failed_ms = ${clock.at + 1} where team_id = ${a.id} and project_id = 'gap'`;
    clock.at += 60_000;
    git(mine, "pull", "--quiet", "--ff-only");
    steps(clock.at, Array.from({ length: 203 }, (_, i) => `Gap ${i + 1}`));
    pushMain();
    await github.scan(own);
    expect(await recorded(own.repoKey)).toHaveLength(200);
    expect(await heard("gap")).toEqual([]);
    await github.scan(own);
    await github.scan(own);
    const shas = await recorded(own.repoKey);
    expect(shas).toHaveLength(203);
    const line = (sha: string, i: number) => `  ${sha.slice(0, 7)} "Gap ${199 + i}" was pushed straight to main by ada@example.com.`;
    expect(await heard("gap")).toEqual([["203 commits reached main of github.com/acme/gap outside the merge train since fleetd last told you of any. All are recorded; the newest 5:", ...shas.slice(-5).map(line)].join("\n")]);
  } finally {
    github.gh.stop();
    await onlyShop();
  }
});
