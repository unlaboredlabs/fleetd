// A PR's review and its final checks side by side, on two instances: the train takes main into a branch behind it as
// the PR joins, and at each push by its writer, before its reviewer starts (src/train/base_in.ts). The reviewer reads
// the commit whose checks run, and it lands when both are done, with no second round. GitHub is a stand-in that keeps
// main's commits, what each head has of them, and a merge refused for anything a real one would refuse.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Change } from "fleetd/contracts";
import { ownNumber, prUrl } from "fleetd/shared/git_host";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { CheckRun } from "fleetd/hub/train/checks";
import { GithubError } from "../../src/github/client.ts";
import type { Instance } from "../../src/instance.ts";
import { trainArea } from "../../src/train/area.ts";
import { BASE_IN_MS } from "../../src/train/base_in.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { GithubRateLimited, GithubSignedOut, GithubUnavailable, MERGE_MODE, type Pull, REVIEW_TASKS, type TrainGithub, WHO_MERGES } from "../../src/train/host.ts";
import { mergeReady } from "../../src/train/records.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { AREAS, database, instance, type TestDb, stopCluster } from "../harness.ts";
import { allowLanding, drain, ownTests, putPull, seedTrainTeam, simulated, waiting } from "./standin.ts";

const NOW = Date.UTC(2032, 1, 2, 3, 4, 5);
const MINUTE = 60_000;
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;

/**
 * GitHub as a team has it: main as how many commits it has, and per head how many of them it holds (`has`) and its own
 * change (`patch`). `log` is every update and merge; `behind`, that main requires a branch up to date.
 */
type Hub = {
  pulls: Map<number, Pull>;
  heads: Map<string, number>;
  has: Map<string, number>;
  main: number;
  runs: Map<string, CheckRun[]>;
  log: string[];
  behind: boolean;
  empty?: "pending" | "identical";
  files: Record<string, string>;
  onPull?: () => void;
  /** Called as an update is asked for, before GitHub looks at the head it is asked for. */
  onUpdate?: (pull: Pull) => void;
  afterUpdate?: () => void;
  /** How many calls of WAY GitHub has had, and the one whose answer never comes, though it did what it was asked. */
  calls: number;
  lost?: number;
};
const hubs = new Map<string, Hub>();
const hubOf = (t: string) =>
  hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), heads: new Map(), has: new Map(), main: 0, runs: new Map(), log: [], behind: false, files: {}, calls: 0 }), hubs.get(t)!);
const now = (h: Hub, n: number) => h.pulls.get(n)!;
let updates = 0;

const answers: TrainGithub = {
  ...waiting,
  pullsFrom: async (_s, t, _repo, branch) => [...hubOf(t).pulls.values()].filter((p) => p.head.ref === branch),
  retarget: async (_s, t, _repo, n, base) => { now(hubOf(t), n).base.ref = base; },
  pull: async (_s, t, _repo, n) => {
    const h = hubOf(t);
    h.onPull?.();
    const pull = structuredClone(now(h, n));
    return h.behind && pull.mergeable_state === "clean" && (h.has.get(pull.head.sha) ?? 0) < h.main ? { ...pull, mergeable_state: "behind" } : pull;
  },
  diff: async (_s, t, _repo, _base, head) => {
    if (hubOf(t).empty) return "";
    const n = hubOf(t).heads.get(head) ?? 0;
    return `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;
  },
  file: async (_s, _t, _repo, path) => (path.startsWith("f") ? { text: "new\n" } : undefined),
  checks: async (_s, t, _repo, head) => ({ runs: hubOf(t).runs.get(head) ?? [], statuses: [] }),
  workflowFiles: async (_s, t) => Object.entries(hubOf(t).files),
  addLabel: async (_s, t, _repo, n, name) => {
    if (hubOf(t).files["ci.yml"] && name === "fleetd:next") hubOf(t).log.push(`label #${n}`);
  },
  contains: async (_s, t, _repo, base, head) => (hubOf(t).has.get(head) ?? 0) >= Number(base.slice(1)),
  branchSha: async (_s, t, _repo, branch) => {
    if (branch === "fleetd/base") throw new GithubError("branch deleted", 404);
    return sha("e", hubOf(t).main);
  },
  commit: async (_s, t, _repo, at) => ({ tree: hubOf(t).empty === "identical" ? sha("f", 1) : at, parents: [] }),
  rebase: async (_s, t, _repo, pull) => {
    const h = hubOf(t);
    h.onUpdate?.(pull);
    if (now(h, pull.number).mergeable_state === "dirty") return { kind: "conflict" };
    if ((h.has.get(pull.head.sha) ?? 0) >= h.main) return { kind: "current" };
    if (now(h, pull.number).head.sha !== pull.head.sha) throw new GithubError("expected head oid doesn't match", 422);
    const moved = sha("b", ++updates);
    h.log.push(`update #${pull.number}`);
    push(t, pull.number, moved, h.heads.get(pull.head.sha)!, h.main);
    h.afterUpdate?.();
    return { kind: "rebased", sha: moved };
  },
  status: async () => {},
  merge: async (_s, t, _repo, n, head) => {
    const h = hubOf(t);
    if (now(h, n).merged) throw new GithubError("Pull Request is not mergeable", 405);
    if (now(h, n).head.sha !== head) throw new GithubError("Head branch was modified. Review and try the merge again.", 409);
    if (now(h, n).mergeable_state === "dirty") throw new GithubError("Pull Request is not mergeable", 405);
    if (h.behind && (h.has.get(head) ?? 0) < h.main) throw new GithubError("Head branch is out of date. Review and try the merge again.", 405);
    h.log.push(`merge #${n} at ${head}`);
    h.main++;
    h.pulls.set(n, { ...now(h, n), state: "closed", merged: true, merge_commit_sha: sha("e", h.main) });
    return sha("e", h.main);
  },
};
/** The calls that take a PR from joining to merged. */
const WAY = new Set<string>(["pull", "rules", "rebase", "diff", "checks", "status", "merge"]);
/** GitHub, each of whose calls counts, and can lose its answer: what the service finds when it stops there and starts again. */
const github = new Proxy(answers, {
  get: (of, name: keyof TrainGithub & string) => {
    const call = of[name];
    if (typeof call !== "function") return call;
    return async (...args: unknown[]) => {
      const h = hubOf(args[1] as string);
      const n = WAY.has(name) ? ++h.calls : 0;
      const answer = await (call as (...of: unknown[]) => Promise<unknown>)(...args);
      if (n === h.lost) throw new GithubUnavailable("the service stopped here");
      return answer;
    };
  },
});
const messages: { taskId: string; text: string }[] = [];
const deps: TrainDeps = {
  host: { ...simulated, whoMerges: WHO_MERGES, mergeMode: MERGE_MODE },
  github,
  reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void messages.push({ taskId, text }) },
};
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};
beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  allowLanding(one, two);
});
afterAll(() => stopCluster(db, one, two));

const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
let teams = 0;
async function newTeam(name: string): Promise<string> {
  const { teamId, ...rest } = await seedTrainTeam(db, one, clock, `${name}${++teams}`, { merges: "fleetd", mergeMode: "verify_after" });
  at[teamId] = rest;
  return teamId;
}
const setting = (t: string, set: { merges?: string; merge_mode?: string | null }) => db.admin`update project_settings set ${db.admin(set)} where team_id = ${t}`;

/** PR `n`'s branch at `head`, which carries patch `patch` and `has` of main's commits. */
function push(t: string, n: number, head: string, patch: number, has: number): void {
  const h = hubOf(t);
  h.heads.set(head, patch);
  h.has.set(head, has);
  h.pulls.set(n, { ...now(h, n), head: { ...now(h, n).head, sha: head } });
}
/** PR `n` opened from a main that has since moved on by `behind` commits. */
function pr(t: string, n: number, { behind = 1, more = {} }: { behind?: number; more?: Partial<Pull> } = {}): void {
  putPull(hubOf(t), n, { more });
  hubOf(t).main += behind;
}
/** Both instances run every train job made due now, three times over. */
const settle = async (...of: string[]) => {
  for (let i = 0; i < 3; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = any(${db.admin.array(of, "uuid")})`;
    await drain([one, two]);
  }
};
const change = async (t: string, id: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(id.slice(1))}`)[0]!.data;
/** PR `n`'s reviewers and the head each was given, in order. */
const reviewers = async (t: string, id: string) =>
  await db.admin<{ task_id: string; head_sha: string }[]>`select task_id, head_sha from review_tasks where team_id = ${t} and change_id = ${id} and role = 'reviewer' order by substr(task_id, 2)::int`;
const verdict = (t: string, taskId: string, blocking = 0, more: object = {}) =>
  calls.review_verdict!(two.service, t, { projectRef: at[t]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId } } satisfies LeadCaller, {
    findings: blocking > 0 ? [{ severity: "blocking", path: "f1.ts", line: 1, claim: "f1.ts:1 blocking.", repro: { command: "bun test", output: "1 fail" } }] : [],
    summary: blocking > 0 ? "f1.ts:1 blocking. The new regression test fails as shown." : "Read the change and ran its tests. No issues.",
    ...more,
  });
const checked = (t: string, head: string, conclusion: "success" | "failure" = "success") => hubOf(t).runs.set(head, [{ id: 1, name: "check", status: "completed", conclusion }]);
const queue = (t: string, n: number) => enqueue(deps, one.service, t, at[t]!.projectRef, { prUrl: prUrl("acme/web", n), taskId: at[t]!.author });
const joins = async (t: string, n: number): Promise<string> => {
  const c = await queue(t, n);
  await settle(t);
  return c.changeId;
};
const headOf = (t: string, n: number) => now(hubOf(t), n).head.sha;

ownTest("a person merges only after landing preparation retries, and a real conflict goes back to the writer", async ({ a }) => {
  await setting(a, { merges: "people" });
  const h = hubOf(a);
  const n = ownNumber(1);
  // The PR below it landed and its branch was deleted before admission. Preparing on main is busy the first time.
  pr(a, 1, { more: { state: "closed", merged: true, head: { ref: "fleetd/base", sha: sha("a", 1), repo: { full_name: "acme/web" } } } });
  pr(a, n, { more: { base: { ref: "fleetd/base", repo: { default_branch: "main" } } } });
  h.onUpdate = () => {
    delete h.onUpdate;
    throw new GithubError("being updated", 409);
  };
  const id = await joins(a, n);
  expect(now(h, n).base.ref).toBe("main");
  const head = headOf(a, n);
  expect(head).not.toBe(sha("a", n));
  const review = await reviewers(a, id);
  expect(review.map((r) => r.head_sha)).toEqual([head]);
  checked(a, head);
  await verdict(a, review[0]!.task_id);
  await settle(a);
  const ready = await change(a, id);
  expect(await one.service.db.transaction(a, (tx) => mergeReady(tx, [ready]))).toContain(id);
  expect(h.log).toEqual([`update #${n}`]);

  const next = ownNumber(2);
  pr(a, next);
  h.onUpdate = () => { now(h, next).mergeable_state = "dirty"; };
  const blocked = await joins(a, next);
  expect(await change(a, blocked)).toMatchObject({ state: "needs_rebase", lastError: "conflicts with main" });
  expect(await reviewers(a, blocked)).toHaveLength(0);
});

ownTest("an empty PR diff waits for proof, then leaves just that head off the train", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 1);
  h.empty = "pending";
  const first = messages.length;
  const id = await joins(a, 1);
  expect((await change(a, id)).state).toBe("queued");
  expect(messages).toHaveLength(first);
  h.empty = "identical";
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "abandoned", headSha: headOf(a, 1), lastError: expect.stringContaining("already on main") });
  expect(now(h, 1).state).toBe("open");
  expect(messages.slice(first).map((m) => m.text)).toEqual([expect.stringContaining("already on main")]);
  delete h.empty;
  push(a, 1, sha("d", 1), 2, h.main);
  const next = await joins(a, 1);
  expect(next).not.toBe(id);
  expect(await change(a, next)).toMatchObject({ state: "reviewing", headSha: sha("d", 1) });
});

ownTest("a PR merged before admission counts as merged even when the diff is empty", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 1);
  const { changeId } = await queue(a, 1);
  h.empty = "identical";
  Object.assign(now(h, 1), { state: "closed", merged: true, merge_commit_sha: sha("e", 1) });
  const first = messages.length;
  await settle(a);
  expect(await change(a, changeId)).toMatchObject({ state: "merged", mergedSha: sha("e", 1), byHand: true });
  expect(messages).toHaveLength(first);
  expect(await reviewers(a, changeId)).toHaveLength(0);
});

for (const where of ["onPull", "onUpdate"] as const) {
  ownTest(`GitHub outages while ${where === "onPull" ? "reading" : "preparing"} a direct change do not count as failed attempts`, async ({ a }) => {
    const n = ownNumber(1);
    pr(a, n);
    const h = hubOf(a);
    const { changeId } = await queue(a, n);
    const first = messages.length;
    const errors = [new GithubSignedOut("signed out"), new GithubUnavailable("offline")];
    h[where] = () => { throw errors.shift() ?? new GithubRateLimited(clock.now() + MINUTE); };
    await settle(a);
    expect((await change(a, changeId)).state).toBe("queued");
    delete h[where];
    await settle(a);
    expect((await change(a, changeId)).state).toBe("reviewing");
    expect(await reviewers(a, changeId)).toHaveLength(1);
    expect(messages).toHaveLength(first);
  });
}

ownTest("a repeated direct preparation refusal stops and tells the writer once", async ({ a }) => {
  const n = ownNumber(1);
  pr(a, n);
  const first = messages.length;
  let count = 0;
  hubOf(a).onUpdate = () => { count++; throw new GithubError("refused", 403); };
  const id = await joins(a, n);
  await settle(a);
  expect(count).toBe(3);
  expect(await change(a, id)).toMatchObject({ state: "needs_rebase", lastError: expect.stringContaining("refused") });
  expect(messages.slice(first).map((m) => m.text)).toEqual([expect.stringContaining("refused")]);
});

ownTest("a PR behind main is brought up to date before its review, so its checks run beside it and it lands when both are done", async ({ a }) => {
  pr(a, 1);
  const id = await joins(a, 1);
  const head = headOf(a, 1);
  expect(head).not.toBe(sha("a", 1));
  expect(await change(a, id)).toMatchObject({ state: "reviewing", headSha: head });
  const [reviewer] = await reviewers(a, id);
  expect(reviewer!.head_sha).toBe(head);
  expect(hubOf(a).log).toEqual(["update #1"]);
  // Main moves on twice while the reviewer works, and the checks on that head end: no new round starts.
  checked(a, head);
  hubOf(a).main += 2;
  await settle(a);
  expect(headOf(a, 1)).toBe(head);
  await verdict(a, reviewer!.task_id);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "merged" });
  expect(await reviewers(a, id)).toHaveLength(1);
  const landed = now(hubOf(a), 1).merge_commit_sha!;
  expect(await db.admin`select 1 from train_watches where team_id = ${a} and sha = ${landed}`).toHaveLength(1);
  expect(hubOf(a).log).toEqual(["update #1", `merge #1 at ${head}`]);
});

ownTest("a PR that has main already is reviewed as it is, and lands on its own checks though main moves meanwhile", async ({ a }) => {
  pr(a, 1, { behind: 0 });
  hubOf(a).runs.set(sha("a", 1), [{ id: 1, name: "check", status: "in_progress", conclusion: null }]);
  const id = await joins(a, 1);
  hubOf(a).main++;
  checked(a, sha("a", 1));
  await verdict(a, (await reviewers(a, id))[0]!.task_id);
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  expect(hubOf(a).log).toEqual([`merge #1 at ${sha("a", 1)}`]);
});

ownTest("a PR that conflicts with main as it joins stays as its writer pushed it, and what they resolve is reviewed", async ({ a }) => {
  pr(a, 1, { more: { mergeable_state: "dirty" } });
  const id = await joins(a, 1);
  expect(await change(a, id)).toMatchObject({ state: "needs_rebase", headSha: sha("a", 1) });
  for (const r of await reviewers(a, id)) await verdict(a, r.task_id);
  checked(a, sha("a", 1));
  await settle(a);
  expect(hubOf(a).log).toEqual([]);
  now(hubOf(a), 1).mergeable_state = "clean";
  push(a, 1, sha("d", 1), 2, hubOf(a).main);
  await settle(a);
  checked(a, sha("d", 1));
  await settle(a);
  expect((await change(a, id)).state).toBe("reviewing");
  await verdict(a, (await reviewers(a, id)).find((r) => r.head_sha === sha("d", 1))!.task_id);
  await settle(a);
  expect(hubOf(a).log).toEqual([`merge #1 at ${sha("d", 1)}`]);
});

ownTest("a conflict main brings during the review sends the PR back, reviewed and green as it is", async ({ a }) => {
  pr(a, 1);
  const id = await joins(a, 1);
  checked(a, headOf(a, 1));
  hubOf(a).main++;
  now(hubOf(a), 1).mergeable_state = "dirty";
  await verdict(a, (await reviewers(a, id))[0]!.task_id);
  await settle(a);
  expect((await change(a, id)).state).toBe("needs_rebase");
  expect(hubOf(a).log).toEqual(["update #1"]);
});

ownTest("until GitHub says whether a reviewed PR conflicts it waits, and main isn't taken in a second time", async ({ a }) => {
  pr(a, 1);
  const id = await joins(a, 1);
  checked(a, headOf(a, 1));
  hubOf(a).main++;
  now(hubOf(a), 1).mergeable_state = "unknown";
  await verdict(a, (await reviewers(a, id))[0]!.task_id);
  await settle(a);
  expect((await change(a, id)).state).toBe("ready");
  now(hubOf(a), 1).mergeable_state = "clean";
  await settle(a);
  expect(hubOf(a).log).toEqual(["update #1", `merge #1 at ${headOf(a, 1)}`]);
});

ownTest("findings while the checks run hold it, green as it is, until its writer's push is reviewed and checked", async ({ a }) => {
  pr(a, 1);
  const id = await joins(a, 1);
  const first = headOf(a, 1);
  await verdict(a, (await reviewers(a, id))[0]!.task_id, 1);
  expect(messages.at(-1)).toMatchObject({ taskId: at[a]!.author });
  checked(a, first);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "reviewing", headSha: first });
  // The fix, pushed on the head that has main: nothing is taken in again, though main moved on.
  push(a, 1, sha("d", 1), 2, hubOf(a).main);
  await settle(a);
  hubOf(a).main++;
  checked(a, sha("d", 1));
  await settle(a);
  expect((await change(a, id)).state).toBe("reviewing");
  await verdict(a, (await reviewers(a, id)).at(-1)!.task_id, 0, { resolved: [{ id: "M1", status: "fixed", why: "The test passes on this head." }] });
  await settle(a);
  expect(hubOf(a).log).toEqual(["update #1", `merge #1 at ${sha("d", 1)}`]);
});

ownTest("a check that fails during the review stops the PR once it is reviewed; tried again, it goes on main as it is then", async ({ a }) => {
  pr(a, 1);
  const id = await joins(a, 1);
  const first = headOf(a, 1);
  checked(a, first, "failure");
  await settle(a);
  await verdict(a, (await reviewers(a, id))[0]!.task_id);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ci_failed", headSha: first });
  expect(hubOf(a).log).toEqual(["update #1"]);
  hubOf(a).main++;
  push(a, 1, sha("d", 1), 1, 0);
  await settle(a);
  expect(hubOf(a).log).toEqual(["update #1", "update #1"]);
  checked(a, headOf(a, 1));
  await settle(a);
  expect(hubOf(a).log.at(-1)).toBe(`merge #1 at ${headOf(a, 1)}`);
});

ownTest("a writer's push while main is taken in wins: that head is brought up to date and reviewed", async ({ a }) => {
  pr(a, 1);
  hubOf(a).onUpdate = () => {
    hubOf(a).onUpdate = undefined;
    push(a, 1, sha("d", 1), 2, 0);
  };
  const id = await joins(a, 1);
  expect(hubOf(a).log).toEqual(["update #1"]);
  expect(hubOf(a).heads.get(headOf(a, 1))).toBe(2);
  expect((await reviewers(a, id)).map((r) => r.head_sha)).toEqual([headOf(a, 1)]);
  checked(a, headOf(a, 1));
  await verdict(a, (await reviewers(a, id))[0]!.task_id);
  await settle(a);
  expect(hubOf(a).log.at(-1)).toBe(`merge #1 at ${headOf(a, 1)}`);
});

ownTest("a writer pushing before the update answer arrives is reviewed at their new head, even after losing that answer", async ({ a, b }) => {
  for (const t of [a, b]) {
    const h = hubOf(t);
    pr(t, 1);
    const writer = sha("d", 1);
    h.afterUpdate = () => {
      push(t, 1, writer, 2, h.main);
      if (t === b) throw new GithubUnavailable("lost the update answer");
    };
    const id = await joins(t, 1);
    expect((await reviewers(t, id)).map((r) => r.head_sha)).toEqual([writer]);
    checked(t, writer);
    await verdict(t, (await reviewers(t, id))[0]!.task_id);
    await settle(t);
    expect(h.log).toEqual(["update #1", `merge #1 at ${writer}`]);
  }
});

for (const when of ["its review ends", "it merges"]) {
  ownTest(`main taken in over 30 minutes before ${when} is taken in and tested once more`, async ({ a, time }) => {
    pr(a, 1);
    const id = await joins(a, 1);
    const first = headOf(a, 1);
    hubOf(a).main++;
    time.ms += when === "it merges" ? BASE_IN_MS - MINUTE : BASE_IN_MS;
    if (when !== "it merges") checked(a, first);
    await verdict(a, (await reviewers(a, id))[0]!.task_id);
    await settle(a);
    time.ms += MINUTE;
    checked(a, first);
    await settle(a);
    expect(hubOf(a).log).toEqual(["update #1", "update #1"]);
    checked(a, headOf(a, 1));
    hubOf(a).main++;
    await settle(a);
    expect(hubOf(a).log.at(-1)).toBe(`merge #1 at ${headOf(a, 1)}`);
    expect(await reviewers(a, id)).toHaveLength(1);
  });
}

ownTest("31-minute checks refresh once on a moving main and never on an unchanged main", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = hubOf(t);
    pr(t, 1);
    const id = await joins(t, 1);
    await verdict(t, (await reviewers(t, id))[0]!.task_id);
    await settle(t);
    for (let i = 0; i < (t === a ? 2 : 1); i++) {
      const head = headOf(t, 1);
      expect((await change(t, id)).state).toBe("ci");
      if (t === a) h.main++;
      time.ms += 31 * MINUTE;
      checked(t, head);
      await settle(t);
    }
    expect((await change(t, id)).state).toBe("merged");
    expect(h.log).toEqual([...(t === a ? ["update #1"] : []), "update #1", `merge #1 at ${headOf(t, 1)}`]);
  }
});

ownTest("where main must be in a branch as it merges, one that moved is taken in again after the review", async ({ a }) => {
  hubOf(a).behind = true;
  pr(a, 1);
  const id = await joins(a, 1);
  checked(a, headOf(a, 1));
  hubOf(a).main++;
  await verdict(a, (await reviewers(a, id))[0]!.task_id);
  await settle(a);
  expect(hubOf(a).log).toEqual(["update #1", "update #1"]);
  checked(a, headOf(a, 1));
  await settle(a);
  expect(hubOf(a).log.at(-1)).toBe(`merge #1 at ${headOf(a, 1)}`);
});

ownTest("a workflow reading fleetd:next on synchronize sees the label before the update in both modes", async ({ a, b }) => {
  await setting(b, { merge_mode: null });
  for (const t of [a, b]) {
    const h = hubOf(t);
    h.files = { "ci.yml": "on: pull_request\njobs:\n  slow:\n    if: contains(github.event.pull_request.labels.*.name, vars.TRAIN_LABEL)\n    runs-on: ubuntu-latest\n    steps: [{run: 'echo ok'}]\n" };
    pr(t, 1);
    const id = await joins(t, 1);
    expect(h.log).toEqual([]);
    await verdict(t, (await reviewers(t, id))[0]!.task_id);
    await settle(t);
    expect(h.log).toEqual(["label #1", "update #1"]);
  }
});

ownTest("a held PR, and one a person merges, stay as their writer pushed them", async ({ a, b }) => {
  pr(a, 1, { more: { labels: [{ name: "hold" }] } });
  await setting(b, { merges: "you" });
  pr(b, 1);
  for (const t of [a, b]) {
    expect((await reviewers(t, await joins(t, 1))).map((r) => r.head_sha)).toEqual([sha("a", 1)]);
    expect(hubOf(t).log).toEqual([]);
  }
});

ownTest("tested first, a PR lands on the checks beside its review only while main hasn't moved", async ({ a, b }) => {
  for (const t of [a, b]) {
    await setting(t, { merge_mode: null });
    pr(t, 1);
    const id = await joins(t, 1);
    checked(t, headOf(t, 1));
    if (t === b) hubOf(t).main++;
    await verdict(t, (await reviewers(t, id))[0]!.task_id);
    await settle(t);
  }
  expect(hubOf(a).log).toEqual(["update #1", `merge #1 at ${headOf(a, 1)}`]);
  expect(hubOf(b).log).toEqual(["update #1", "update #1"]);
  checked(b, headOf(b, 1));
  await settle(b);
  expect(hubOf(b).log.at(-1)).toBe(`merge #1 at ${headOf(b, 1)}`);
});

ownTest("the service stopping at any call to GitHub on the way never lands a PR twice, unreviewed or on other checks", async ({ a, time }) => {
  /** The whole way of one PR per team, main moving on during the review. */
  const run = async (of: string[], lost?: number[]) => {
    const ids = new Map<string, string>();
    for (const [i, t] of of.entries()) {
      pr(t, 1);
      ids.set(t, (await enqueue(deps, one.service, t, at[t]!.projectRef, { prUrl: "https://github.com/acme/web/pull/1", taskId: at[t]!.author })).changeId);
      Object.assign(hubOf(t), { calls: 0, lost: lost?.[i] });
    }
    await settle(...of);
    for (const t of of) {
      checked(t, headOf(t, 1));
      hubOf(t).main++;
      const all = await reviewers(t, ids.get(t)!);
      expect(all.map((r) => r.head_sha)).toEqual([headOf(t, 1)]);
      await verdict(t, all[0]!.task_id);
    }
    for (let i = 0; i < 3; i++) {
      time.ms += MINUTE;
      await settle(...of);
    }
    return ids;
  };
  await run([a]);
  const whole = hubOf(a).calls;
  expect(whole).toBeGreaterThan(12);
  const lost = Array.from({ length: whole }, (_, i) => i + 1);
  const more: string[] = [];
  for (const _ of lost) more.push(await newTeam("lost"));
  try {
    const ids = await run(more, lost);
    for (const t of more) {
      expect([hubOf(t).lost, hubOf(t).log]).toEqual([hubOf(t).lost, ["update #1", `merge #1 at ${headOf(t, 1)}`]]);
      expect((await change(t, ids.get(t)!)).state).toBe("merged");
    }
  } finally {
    await db.admin`delete from jobs where team_id = any(${db.admin.array(more, "uuid")})`;
  }
});
