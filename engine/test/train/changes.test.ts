// Changes on the train through two instances: an enqueue on one is listed on the other, the same PR enqueued on both
// at once makes one Change, and another team sees none of it. GitHub is a stand-in that answers PRs from a table.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChangesListOutput } from "fleetd/contracts";
import type { ToolError } from "fleetd/shared/errors";
import { prUrl as pullUrl } from "fleetd/shared/git_host";
import { upstreams } from "fleetd/hub/train/next_rules";
import { settleTrain } from "../../src/projects/settings.ts";
import { changeEnqueue, ENQUEUE_JOB, type EnqueueCall, enqueue, enqueueJob, type TrainDeps } from "../../src/train/changes.ts";
import { access, type HostClient } from "../../src/hosts/index.ts";
import { GithubRateLimited, GithubUnavailable, HOST, type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { turn } from "../leads/turn.ts";
import { waiting } from "./standin.ts";
import type { Instance } from "../../src/instance.ts";
import { byBot, viewing } from "../../src/viewer.ts";
import { instance, key, limitBot, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const SHA = "0123456789abcdef0123456789abcdef01234567";

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused: { code: string; message: string; fix?: string } };

/** GitHub's PRs as the stand-in answers them, by `owner/name#n`; a missing one is unavailable. */
const pulls = new Map<string, Pull>();
/** Set: GitHub's rate limit for the App is spent until then. */
let limitedUntil: number | undefined;
const github: TrainGithub = {
  async pull(_service, _team, repo, number) {
    if (limitedUntil !== undefined) throw new GithubRateLimited(limitedUntil);
    const pull = pulls.get(`${repo}#${number}`);
    if (!pull) throw new GithubUnavailable("connection refused");
    if (pull.state === "gone") throw new Error("Not Found (404)");
    return pull;
  },
  diff: async () => "",
  ...waiting,
};
const pr = (repo: string, number: number, more: Partial<Pull> = {}): Pull => {
  const pull: Pull = { number, state: "open", merged: false, draft: false, head: { ref: `fleetd/T${number}`, sha: SHA.toUpperCase(), repo: { full_name: repo } }, base: { ref: "main" }, ...more };
  pulls.set(`${repo.toLowerCase()}#${number}`, pull);
  return pull;
};
const deps: TrainDeps = { host: HOST, github, reviewers: REVIEW_TASKS };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let agent: Client;
let onM1: Client;
let other: Client;
let p1: Awaited<ReturnType<typeof project>>;
let p2: Awaited<ReturnType<typeof project>>;
let pb: Awaited<ReturnType<typeof project>>;

/** Gives the order a brief, as the lead's `brief` does. */
const brief = (teamId: string, workstreamId: string) =>
  db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it" } }}::jsonb where team_id = ${teamId} and n = ${Number(workstreamId.slice(1))}`;

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  onM1 = await mcpClient(ports, "a", await key(db, a, "m1", { role: "read", machines: ["m1"] }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  p1 = await project(db, a, "m1", "p1");
  p2 = await project(db, a, "m2", "p2");
  pb = await project(db, b, "m1", "p1");
  await Promise.all([brief(a, p1.workstreamId), brief(a, p2.workstreamId), brief(b, pb.workstreamId)]);
});
afterAll(() => stopCluster(db, one, two));

const on = (i: Instance, teamId: string, at: typeof p1, input: Partial<EnqueueCall> & { prUrl: string }) =>
  enqueue(deps, i.service, teamId, at.projectRef, { workstreamId: at.workstreamId, ...input });
const refusal = async (work: Promise<unknown>) => {
  const error = (await work.then(
    () => undefined,
    (e: unknown) => e,
  )) as ToolError | undefined;
  return error ? { code: error.code, message: error.message, ...(error.fix !== undefined ? { fix: error.fix } : {}) } : undefined;
};
const events = (teamId: string) =>
  db.admin<{ type: string; summary: string }[]>`select type, data ->> 'summary' as summary from events where team_id = ${teamId} and type like 'change.%' order by seq`;
const rows = (teamId: string) => db.admin<{ n: string; repo: string; state: string; train_order: string }[]>`select n, repo, state, train_order from changes where team_id = ${teamId} order by n`;

test("the same PR enqueued on both instances at once makes one Change; GitHub is read with no transaction open", async () => {
  pr("Acme/Web", 1);
  await on(one, a, p1, { prUrl: "https://github.com/Acme/Web/pull/1" });
  pr("acme/web", 2);
  const made = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => on(i % 2 ? one : two, a, p1, { prUrl: "https://github.com/acme/web/pull/2" })));
  expect(new Set(made.map((c) => c.changeId))).toEqual(new Set(["X2"]));
  expect(made.every((c) => c.position === 1)).toBe(true);
  expect((await rows(a)).map((r) => [r.n, r.train_order])).toEqual([
    ["1", "1"],
    ["2", "2"],
  ]);
  expect((await events(a)).filter((e) => e.type === "change.queued")).toHaveLength(2);
});

test("another team sees none of it, and numbers its own Changes from one", async () => {
  expect(await other.call<ChangesListOutput>("changes_list", {})).toEqual({ changes: [], next: "Only the train merges; events_wait for pr.merged." });
  const theirs = await on(two, b, pb, { prUrl: "https://github.com/acme/web/pull/1" });
  expect(theirs).toMatchObject({ changeId: "X1", position: 0, workstreamId: pb.workstreamId });
  expect((await other.call<ChangesListOutput>("changes_list", {})).changes.map((c) => c.changeId)).toEqual(["X1"]);
  expect((await agent.call<ChangesListOutput>("changes_list", {})).changes.map((c) => c.changeId)).toEqual(["X2", "X1"]);
  // Team a's order isn't team b's to name.
  expect(await refusal(on(one, b, pb, { prUrl: "https://github.com/acme/web/pull/3", workstreamId: p2.workstreamId }))).toEqual({
    code: "not_found",
    message: `No workstream ${p2.workstreamId} in this bot.`,
    fix: "Use a workstream id from your digest.",
  });
});

test("`after` holds a PR behind others, and a loop through it is refused, whichever instance asks", async () => {
  expect(upstreams(["https://github.com/Acme/Web/pull/2", "nope", "https://github.com/acme/web/pull/2", "https://github.com/acme/api/pull/7"])).toEqual([
    "https://github.com/acme/web/pull/2",
    "https://github.com/acme/api/pull/7",
  ]);
  pr("acme/api", 7);
  const held = await on(one, a, p1, { prUrl: "https://github.com/acme/api/pull/7", after: ["https://github.com/acme/web/pull/2"] });
  expect(held).toMatchObject({ repo: "acme/api", after: ["https://github.com/acme/web/pull/2"], position: 0 });
  expect(await refusal(on(two, a, p1, { prUrl: "https://github.com/acme/web/pull/2", after: ["https://github.com/acme/api/pull/7"] }))).toEqual({
    code: "invalid",
    message: "The train refused https://github.com/acme/web/pull/2: https://github.com/acme/api/pull/7 already waits on it, so neither could merge.",
    fix: "drop https://github.com/acme/api/pull/7 from `after`",
  });
  // A second enqueue adds to `after`, and keeps what it had.
  const more = await on(two, a, p1, { prUrl: "https://github.com/acme/api/pull/7", after: ["https://github.com/acme/web/pull/1"] });
  expect(more.after).toEqual(["https://github.com/acme/web/pull/2", "https://github.com/acme/web/pull/1"]);
});

test("changes_list keeps to what the key may read: a key of one machine sees none of another's Changes and is refused its project", async () => {
  pr("acme/web", 20);
  await on(two, a, p2, { prUrl: "https://github.com/acme/web/pull/20" });
  const ids = (out: ChangesListOutput) => out.changes.map((c) => c.changeId);
  const all = ids(await agent.call<ChangesListOutput>("changes_list", {}));
  const onP2 = ids(await agent.call<ChangesListOutput>("changes_list", { projectRef: p2.projectRef }));
  expect(onP2.length).toBeGreaterThan(0);
  // A key of m1 only doesn't see m2's Changes, and is refused m2's project.
  expect(ids(await onM1.call<ChangesListOutput>("changes_list", {}))).toEqual(all.filter((id) => !onP2.includes(id)));
  expect((await onM1.call<Refused>("changes_list", { projectRef: p2.projectRef })).refused.code).toBe("forbidden");
});

test("GitHub's rate limit refuses no PR: the lead's enqueue says it waits, and the train makes it by itself once the limit lifts", async () => {
  pr("acme/web", 40);
  const prUrl = "https://github.com/acme/web/pull/40";
  limitedUntil = NOW + 30 * 60_000;
  try {
    expect(await refusal(changeEnqueue(deps, one.service, a, p1.projectRef, { prUrl, workstreamId: p1.workstreamId }))).toEqual({
      code: "failed",
      message: `${prUrl} is waiting for GitHub's rate limit, which lifts at 07:38 UTC: it goes on the train by itself then. Nothing is wrong with the PR.`,
      fix: "nothing to do",
    });
    // No Change, no refusal: a job, due when the limit lifts.
    expect((await db.admin`select 1 from changes where team_id = ${a} and pr_number = 40`).length).toBe(0);
    expect((await events(a)).filter((e) => e.summary.includes("pull/40"))).toEqual([]);
    const [due] = await db.admin<{ due: number }[]>`select extract(epoch from due_at - now())::float8 as due from jobs where team_id = ${a} and kind = ${ENQUEUE_JOB}`;
    expect(due!.due).toBeGreaterThan(29 * 60);
    expect(due!.due).toBeLessThanOrEqual(30 * 60);
    // Still spent when the job runs: it throws the limit's new end, for the job loop to wait for as no failure
    // (test/areas.test.ts), and refuses nothing.
    const [row] = await db.admin<{ job_id: string; data: unknown }[]>`select job_id, data from jobs where team_id = ${a} and kind = ${ENQUEUE_JOB}`;
    const job = { jobId: row!.job_id, kind: ENQUEUE_JOB, data: row!.data, attempts: 0 };
    const run = () => enqueueJob(deps).outside({ team: a, clock, service: one.service }, job);
    limitedUntil = NOW + 10 * 60_000;
    expect(await run().then(() => undefined, (e: Error & { retryAtMs?: number }) => [e.message, e.retryAtMs])).toEqual([
      `${prUrl} is waiting for GitHub's rate limit, which lifts at 07:18 UTC: it goes on the train by itself then. Nothing is wrong with the PR.`,
      NOW + 10 * 60_000,
    ]);
    expect((await db.admin`select 1 from changes where team_id = ${a} and pr_number = 40`).length).toBe(0);
    expect((await events(a)).filter((e) => e.summary.includes("pull/40"))).toEqual([]);
    // Lifted: the PR goes on the train as the lead asked.
    limitedUntil = undefined;
    await run();
    expect((await db.admin<{ state: string }[]>`select state from changes where team_id = ${a} and pr_number = 40 and repo = 'acme/web'`).map((r) => r.state)).toEqual(["queued"]);
  } finally {
    limitedUntil = undefined;
  }
});


test("a lead puts a personal writer's PR on the train for its starter, not a teammate or a departed starter", async () => {
  const id = await team(db, "review-scope");
  const { projectRef, workstreamId: personal } = await project(db, id, "devbox", "docs");
  const { workstreamId: shared } = await project(db, id, "devbox", "docs");
  const lead = { projectRef, by: "lead:devbox/docs", agent: { kind: "lead" as const }, threadId: "lead" };
  const acting = (personId: string) => one.service.db.transaction(id, (tx) => turn(tx, projectRef, "lead", { kind: "steer", personId }));
  const calls = leadCalls(deps);
  const submit = (n: number, input: Partial<EnqueueCall>) => calls.change_enqueue!(two.service, id, lead, { prUrl: `https://github.com/acme/docs/pull/${n}`, ...input });
  pr("acme/docs", 102);
  pr("acme/docs", 104);
  await brief(id, personal);
  await brief(id, shared);
  await one.service.db.transaction(id, async (tx) => {
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','member',1), ('p_lou','Lou','admin',1)`;
    await tx`update workstreams set data = data || '{"startedBy":{"personId":"p_alex","name":"Alex"}}'::jsonb where n = ${Number(personal.slice(1))}`;
    const writer = { taskId: "T1", workstreamId: personal, projectRef, kind: "write", state: "done" };
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, data) values ('devbox','docs',${personal},'done',${writer}::jsonb)`;
  });
  await acting("p_lou");
  expect(await refusal(submit(102, { workstreamId: shared, taskId: "T1" }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("only Alex") });
  expect(await rows(id)).toHaveLength(0);
  await acting("p_alex");
  expect(await submit(102, { workstreamId: shared, taskId: "T1" })).toHaveProperty("change");
  const [submitted] = await db.admin`select data from change_history where team_id = ${id} and number = 102`;
  expect(submitted?.data).toMatchObject({ what: "written", who: { agent: { taskId: "T1" } } });
  expect(await rows(id)).toHaveLength(1);
  await db.admin`update people set removed_ms = 1 where team_id = ${id} and person_id = 'p_alex'`;
  expect(await refusal(submit(104, { workstreamId: personal }))).toMatchObject({ code: "forbidden", message: expect.stringContaining("no longer on this workspace") });
  expect(await rows(id)).toHaveLength(1);
});

test("a bot with several repos puts only their PRs on the train, whichever host keeps them; one already there stays", async () => {
  const id = await team(db, "own-repos");
  const at = await project(db, id, "devbox", "shop");
  await brief(id, at.workstreamId);
  for (const { service } of [one, two]) access(service).hosts = { open: async () => ({}) as HostClient };
  const repo = (name: string, repoKey: string | null) =>
    one.service.db.transaction(id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'shop', ${name}, 'devbox', ${name}, ${repoKey})`);
  const put = (i: Instance, name: string, n: number) => {
    pr(name, n);
    return on(i, id, at, { prUrl: pullUrl(name, n) });
  };
  // With one repo it is held to none.
  await repo("web", "github.com/acme/web");
  const before = await put(one, "acme/elsewhere", 31);
  await repo("api", "github.com/Acme/Api");
  await repo("tool", "git.cafe/acme/tool");
  await repo("notes", null);
  expect(await refusal(put(two, "acme/elsewhere", 32))).toEqual({
    code: "invalid",
    message: "The train refused https://github.com/acme/elsewhere/pull/32: acme/elsewhere is not one of this bot's repos (acme/web, acme/api, git.cafe/acme/tool).",
    fix: "enqueue a PR of one of its repos, or have a person add the repo to the bot",
  });
  expect(await refusal(put(one, "git.cafe/acme/other", 33))).toMatchObject({ message: expect.stringContaining("git.cafe/acme/other is not one of this bot's repos") });
  expect((await put(two, "Acme/Api", 34)).repo).toBe("acme/api");
  expect((await put(one, "git.cafe/acme/tool", 35)).repo).toBe("git.cafe/acme/tool");
  // A repo added a moment ago, asked of the other instance.
  await repo("docs", "github.com/acme/docs");
  expect((await put(two, "acme/docs", 36)).repo).toBe("acme/docs");
  // The PR that was on the train before stays, and is enqueued again as before.
  expect((await put(two, "acme/elsewhere", 31)).changeId).toBe(before.changeId);
  expect((await rows(id)).map((r) => [r.repo, r.state])).toEqual([
    ["acme/elsewhere", "queued"],
    ["acme/api", "queued"],
    ["git.cafe/acme/tool", "queued"],
    ["acme/docs", "queued"],
  ]);
  expect((await events(id)).filter((e) => e.type === "change.refused").map((e) => e.summary)).toEqual([
    "Refused https://github.com/acme/elsewhere/pull/32: acme/elsewhere is not one of this bot's repos (acme/web, acme/api, git.cafe/acme/tool).",
    "Refused https://git.cafe/acme/other/pull/33: git.cafe/acme/other is not one of this bot's repos (acme/web, acme/api, git.cafe/acme/tool).",
  ]);
});

test("a PR queued for a repo whose train was left with a bot that is gone gets the train for its own bot, and no watched merge stays with the gone one", async () => {
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/left', 'm9', 'gone', 1), (${b}, 'acme/left', 'm9', 'gone', 1)`;
  await db.admin`insert into train_watches (team_id, repo, sha, base, machine_id, project_id, pr_url, since_ms)
    values (${a}, 'acme/left', 'c0ffee', 'main', 'm9', 'gone', 'https://github.com/acme/left/pull/1', 1)`;
  pr("acme/left", 7);
  await on(two, a, p1, { prUrl: "https://github.com/acme/left/pull/7" });
  const bound = (team: string) => db.admin<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from trains where team_id = ${team} and repo = 'acme/left'`;
  expect(await bound(a)).toEqual([{ machine_id: p1.projectRef.machineId, project_id: p1.projectRef.projectId }]);
  expect(await db.admin`select 1 from train_watches where team_id = ${a} and repo = 'acme/left' and project_id = 'gone'`).toHaveLength(0);
  // Another workspace's train of the repo is as it was.
  expect(await bound(b)).toEqual([{ machine_id: "m9", project_id: "gone" }]);
});

test("a PR queued by a bot that doesn't list the repo takes the repo's train from an archived bot when no live bot lists it; a train left with a gone bot stays while a PR of the repo is on its way", async () => {
  await project(db, a, "m1", "rested");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm1', 'rested', 1)`;
  await db.admin`insert into trains (team_id, repo, machine_id, project_id, watch_since_ms) values (${a}, 'acme/attic', 'm1', 'rested', 1)`;
  await db.admin`insert into train_watches (team_id, repo, sha, base, machine_id, project_id, pr_url, since_ms)
    values (${a}, 'acme/attic', 'c0ffee', 'main', 'm1', 'rested', 'https://github.com/acme/attic/pull/1', 1)`;
  pr("acme/attic", 8);
  await on(two, a, p1, { prUrl: "https://github.com/acme/attic/pull/8" });
  const bot = { machine_id: p1.projectRef.machineId, project_id: p1.projectRef.projectId };
  expect(await db.admin`select machine_id, project_id from trains where team_id = ${a} and repo = 'acme/attic'`).toEqual([bot]);
  expect(await db.admin`select machine_id, project_id from train_watches where team_id = ${a} and repo = 'acme/attic'`).toEqual([bot]);

  // Its train bound to a bot that is gone: the bot whose PR is on its way has it, and with none it stays for that PR.
  const settled = async (m: string, p: string) => {
    await db.admin`update trains set machine_id = ${m}, project_id = ${p} where team_id = ${a} and repo = 'acme/attic'`;
    await two.service.db.transaction(a, (tx) => settleTrain(tx, "acme/attic"));
    return await db.admin`select machine_id, project_id from trains where team_id = ${a} and repo = 'acme/attic'`;
  };
  expect(await settled("m9", "gone")).toEqual([bot]);
  await db.admin`update changes set machine_id = 'm1', project_id = 'rested' where team_id = ${a} and repo = 'acme/attic'`;
  expect(await settled("m9", "gone")).toEqual([{ machine_id: "m9", project_id: "gone" }]);
});

test("a PR queued and one refused at the same moment, each on its own instance, both end", async () => {
  let ended = 0;
  for (let round = 0; round < 12; round++) {
    const base = 3000 + round * 10;
    pr("acme/web", base);
    pr("acme/web", base + 1, { state: "closed", merged: true });
    const [queued, refused] = await Promise.all([base, base + 1].map((n, i) => refusal(on(i ? one : two, a, p1, { prUrl: `https://github.com/acme/web/pull/${n}` }))));
    if (queued === undefined && refused?.code === "invalid") ended++;
  }
  expect(ended).toBe(12);
}, 60_000);

test("a PR a limited bot has on the train is refused to another bot's agent, as is waiting on one that waits on it, and the bot isn't named", async () => {
  const url = (n: number) => `https://github.com/acme/vault/pull/${n}`;
  for (const n of [1, 2]) pr("acme/vault", n);
  await on(one, a, p2, { prUrl: url(1), after: [url(2)] });
  await limitBot(db, a, p2.projectRef, []);
  const before = (await rows(a)).length;
  const asked = (input: Parameters<typeof on>[3]) => viewing(byBot(p1.projectRef), () => refusal(on(two, a, p1, input)));
  const refused = [await asked({ prUrl: url(1) }), await asked({ prUrl: url(2), after: [url(1)] })];
  await limitBot(db, a, p2.projectRef);
  expect(refused.map((r) => r?.message)).toEqual([
    `${url(1)} is already on the merge train for another bot.`,
    `The train refused ${url(2)}: ${url(1)} already waits on it, so neither could merge.`,
  ]);
  expect(JSON.stringify(refused)).not.toMatch(/p2|m2/);
  expect((await rows(a)).length).toBe(before);
});
