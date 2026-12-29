import { expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAP_DETACHED, CAP_EXACT_REVIEW, CAP_GIT_HISTORY, CAP_MCP_SERVERS } from "fleetd/shared/node_link";
import { type SessionLaunch } from "fleetd/shared/sessions";
import { reposBlock } from "fleetd/hub/leads/prompt";
import type { Caller } from "../../src/area.ts";
import { pickForNewLead } from "../../src/leads/place.ts";
import { reposOn, worksIn } from "../../src/leads/runs_on.ts";
import { start } from "../../src/leads/start.ts";
import * as provided from "../../src/plugs.ts";
import * as where from "../../src/plugs/tasks.ts";
import { list } from "../../src/projects/repos.ts";
import { repos } from "../../src/projects/store.ts";
import { follower } from "../../src/tasks/follow.ts";
import { reach, starts } from "../../src/tasks/launch.ts";
import { change, HOSTED } from "../../src/tasks/slots.ts";
import { type PrPorts, prNow } from "../../src/tasks/pr.ts";
import { checkoutAt, checkoutOf } from "../../src/train/checkout.ts";
import { startsOn } from "../../src/train/picked.ts";
import { asTeam, project } from "../harness.ts";
import { clock, type TestTeam } from "../link/fixtures.ts";
import { standIn } from "../stand_in.ts";
import { type Machine } from "../tasks/machine.ts";
import { setup, ALL, NOTES, commit, computer, db, git, leadGone, one, pushed, withAdded, withBots } from "./bring_kit.ts";

setup();

test("a repo with no host added to a bot is back with every branch and its files on the bot's next computer, and on the one after that", async () => {
  const { t, root, remove, kept, runOn, dataOn } = await withAdded();
  git(root("x1"), "checkout", "-q", "-b", "idea");
  const idea = commit(root("x1"), "idea.md", "an idea");
  git(root("x1"), "checkout", "-q", "main");
  const last = commit(root("x1"), "rows.csv", "1,2");
  writeFileSync(join(root("x1"), "draft.md"), "not committed yet");
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  expect([kept("x1").length, kept("x2").length]).toEqual([1, 0]);

  // One too old to put a history back isn't chosen while another can.
  await computer(t, "a-laptop", ALL.filter((cap) => cap !== CAP_GIT_HISTORY));
  const laptop = await computer(t, "laptop");
  expect(await one.service.db.transaction(t.id, (tx) => pickForNewLead(tx, clock.now(), { machineId: "hosted", projectId: "p1" }))).toBe("laptop");
  await runOn("p1", "laptop");
  const back = (await dataOn("laptop"))!;
  expect(git(back, "rev-parse", "main", "idea")).toBe([last, idea].join("\n"));
  expect(git(back, "status", "--porcelain")).toBe("?? draft.md");
  expect(readFileSync(join(back, "draft.md"), "utf8")).toBe("not committed yet");
  expect(laptop.calls).toContainEqual(expect.objectContaining({ op: "project_upsert", projectId: "x1", workspaceRoot: back }));

  // Asked again, nothing is put over what was done there since.
  const later = commit(back, "rows.csv", "3,4");
  await runOn("p1", "laptop");
  expect(git(back, "rev-parse", "main")).toBe(later);
  expect(readFileSync(join(back, "rows.csv"), "utf8")).toBe("3,4");

  // That computer leaves too: what was done on it comes along, and the first one, joined again, keeps the folder it had.
  await asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values ('hosted', 'p1', 'th1', 'laptop', '2026-12-28T00:00:00Z', 1)`);
  writeFileSync(join(back, "draft.md"), "still not committed");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  for (const on of ["tower", "laptop"]) {
    await computer(t, on);
    await runOn("p1", on);
    const next = (await dataOn(on))!;
    expect(next === back).toBe(false);
    expect(git(next, "rev-parse", "main", "idea")).toBe([later, idea].join("\n"));
    expect(readFileSync(join(next, "draft.md"), "utf8")).toBe("still not committed");
  }
});
/** What the bot's lead on `on` is told of its repos, and what project_repo_list answers. */
const toldOn = (t: TestTeam, on: string) =>
  one.service.db.transaction(t.id, async (tx) => [
    reposBlock(NOTES, await reposOn(tx, NOTES, await repos.of(tx, NOTES), on)) ?? "",
    JSON.stringify(await list(tx, { grants: [{ role: "admin", machines: "*" }] } as unknown as Caller, NOTES)),
  ]);

test("once put back beside a folder left there before, the lead is told where its repos are, and its agents work in them there", async () => {
  const { t, remove, runOn, dataOn } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  let laptop = await computer(t, "laptop");
  await runOn("p1", "laptop");
  await leadGone(t, "laptop");
  expect((await remove({ machineId: "laptop" })).refused).toBeUndefined();
  laptop = await computer(t, "laptop", [...ALL, CAP_DETACHED]);
  await start(one.service, t.id, NOTES);
  const data = (await dataOn("laptop"))!;
  expect(data).not.toEndWith("/data-x1");
  const launched = () => laptop.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
  expect(launched()[0]!.prompt).toContain(`\`data\`: ${data}, no remote`);
  for (const told of await toldOn(t, "laptop")) expect(told).toContain(data);

  // Its original place is what a self-hosted fleetd has no computer for.
  const order = await project(db, t.id, "hosted", "p1");
  const [repo] = await db.admin<{ n: string }[]>`select n from repos where team_id = ${t.id} and name = 'data'`;
  for (const [i, more] of [{ repoId: `R${repo!.n}` as const }, {}].entries()) {
    const task = await starts(one.service).create(t.id, { ...order, title: `Read ${i}`, kind: "read", prompt: "Read it", ...more });
    await starts(one.service).start(t.id, task.taskId);
    expect(launched().at(-1)).toMatchObject({ projectId: i === 0 ? "x1" : "p1" });
    expect(launched()).toHaveLength(i + 2);
  }
  // They count there, so a full laptop makes the next one wait, and one that waits itself leaves its place to it.
  await asTeam(db, t.id, (tx) => tx`insert into slot_machine_caps (machine_id, name, auto, why, max_agents) values ('laptop', 'laptop', 2, 'test', 2)
    on conflict (team_id, machine_id) do update set max_agents = 2`);
  const task = await starts(one.service).create(t.id, { ...order, title: "Read more", kind: "read", prompt: "Read it" });
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "queued", queuedReason: expect.stringContaining("2 of 2 running on laptop") });
  // Also once the lead itself is elsewhere.
  await leadGone(t, "tower");
  const [first] = await db.admin<{ holder: string; thread_id: string }[]>`select holder, thread_id from slot_claims where team_id = ${t.id} and state = 'held' order by order_n`;
  expect(first!.thread_id).toBeString();
  const event = (type: string) => one.service.db.transaction(t.id, (tx) =>
    follower(clock, one.service).apply(tx, { type: type as "thread.waiting", at: new Date(clock.now()).toISOString(), machineId: "laptop", threadId: first!.thread_id, summary: "", seq: 100 }));
  await event("thread.waiting");
  const state = async () => (await db.admin<{ state: string }[]>`select state from slot_claims where team_id = ${t.id} and holder = ${first!.holder}`)[0]!.state;
  expect(await state()).toBe("idle");
  await leadGone(t, "laptop");
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "running" });
});

test("agents of a bot with a repo on GitHub follow its lead to another computer, and until then say why they wait and what starts them", async () => {
  const { t, root, remove, runOn } = await withBots([["p1", "Shop", "github.com/acme/shop"], ["x2", "web"]]);
  pushed(root("p1"), "https://github.com/acme/shop.git");
  pushed(root("x2"), "https://github.com/acme/web.git");
  await asTeam(db, t.id, (tx) => tx`update repos set project_id = 'p1', name = 'web', repo_key = 'github.com/acme/web' where project_id = 'x2'`);
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();

  const order = await project(db, t.id, "hosted", "p1");
  const [web] = await db.admin<{ n: string }[]>`select n from repos where team_id = ${t.id} and name = 'web'`;
  const [own, added] = await Promise.all([{}, { repoId: `R${web!.n}` as const }].map((more, i) => starts(one.service).create(t.id, { ...order, title: `Fix ${i}`, kind: "write", prompt: "Fix it", ...more })));
  const tried = async (task = own!) => (await starts(one.service).start(t.id, task.taskId))!;
  expect((await tried()).queuedReason).toBe("its bot's computer was removed, and no other that can run it is online: bring one online or add one in Settings › Workspace › Machines, then send the bot a message");
  const laptop = await computer(t, "laptop", [...ALL, CAP_DETACHED]);
  expect((await tried()).queuedReason).toBe("its bot's computer was removed: send the bot a message, and once its lead runs on laptop this agent starts there");

  await start(one.service, t.id, NOTES);
  for (const task of [own!, added!]) expect(await tried(task)).toMatchObject({ state: "running", threadRef: { machineId: "laptop" } });
  const folders = await db.admin<{ id: string; at: string }[]>`select node_project_id as id, workspace_root as at from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop'`;
  const at = (id: string) => folders.find((f) => f.id === id)!.at;
  const launched = laptop.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
  expect(launched.slice(1).map((call) => call.projectId)).toEqual(["p1", "x2"]);

  // So do its pull request's lookup and the merge train's git.
  const asked: string[] = [];
  await prNow({ origin: async (_service, _team, machineId, cwd) => (asked.push(`${machineId}:${cwd}`), null) } as PrPorts, one.service, t.id, { ...(await tried(added!)), branch: "fix" });
  expect(asked).toEqual([`laptop:${at("x2")}`]);
  expect(await one.service.db.transaction(t.id, async (tx) => checkoutAt(tx, await checkoutOf(tx, "acme/web", NOTES)))).toMatchObject({ machineId: "laptop", root: at("x2") });

  // A repo that isn't there yet.
  await asTeam(db, t.id, (tx) => tx`delete from project_checkouts where run_machine_id = 'laptop' and repo_name = ''`);
  const late = await starts(one.service).create(t.id, { ...order, title: "Late", kind: "read", prompt: "Read it" });
  expect((await tried(late)).queuedReason).toBe("its bot's computer was removed, and its repo isn't set up on laptop yet: restart the bot's lead to set it up there");
  await runOn("p1", "laptop");
  expect(await tried(late)).toMatchObject({ state: "running" });

  // Where the service has fleetd's computers, agents go there by the team's pick, and only while they take any.
  spyOn(provided.computersAt, "filled").mockReturnValue(true);
  const on = async (pick: where.AgentsOn, max?: number) => {
    standIn(where, "pickOf", async () => pick);
    standIn(provided, "providedLimits", async () => (max === undefined ? [] : [{ provider: HOSTED, max }]));
    return (await one.service.db.transaction(t.id, (tx) => worksIn(tx, NOTES, NOTES))).checkout.machineId;
  };
  expect([await on("own_only", 1), await on("own_first"), await on("own_first", 0), await on("own_first", 1), await on("hosted_only")]).toEqual(["laptop", "laptop", "laptop", "hosted", "hosted"]);
  await leadGone(t, "hosted");
  expect(await on("own_only")).toBe("hosted");
});

/** A bot with a repo on GitHub whose computer was removed, and the caps of a computer its agents and reviews run on. */
const AGENTS = [...ALL, CAP_DETACHED, CAP_EXACT_REVIEW, CAP_MCP_SERVERS];
async function removedBot() {
  const made = await withBots([["p1", "Shop", "github.com/acme/shop"]]);
  const { t } = made;
  pushed(made.root("p1"), "https://github.com/acme/shop.git");
  await computer(t, "devbox", AGENTS);
  expect((await made.remove()).refused).toBeUndefined();
  const order = await project(db, t.id, "hosted", "p1");
  const agent = (title: string, kind: "read" | "review" = "read") => starts(one.service).create(t.id, { ...order, title, kind, prompt: "Read it" });
  const tried = async (task: { taskId: string }) => (await starts(one.service).start(t.id, task.taskId))!;
  const claim = async (task: { taskId: string }) => (await db.admin<{ state: string; thread_id: string | null }[]>`select state, thread_id from slot_claims where team_id = ${t.id} and holder = ${task.taskId}`)[0];
  const cap = (on: string, max: number) => asTeam(db, t.id, (tx) => tx`insert into slot_machine_caps (machine_id, name, auto, why, max_agents) values (${on}, ${on}, ${max}, 'test', ${max})
    on conflict (team_id, machine_id) do update set max_agents = ${max}`);
  return { ...made, order, agent, tried, claim, cap };
}
const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];

test("a review the merge train assigned gets its place where the lead of a bot whose computer was removed runs", async () => {
  const { t, agent, tried } = await removedBot();
  await computer(t, "laptop", AGENTS);
  await start(one.service, t.id, NOTES);
  const task = await agent("Review", "review");
  await asTeam(db, t.id, (tx) => tx`insert into review_tasks (task_id, change_id, role, patch_id, model) values (${task.taskId}, 'X1', 'reviewer', 'p', 'claude-opus-5-5')`);
  // Past its slot, where it is refused only because this test has no change for it.
  expect(await tried(task)).toMatchObject({ state: "failed", result: { tail: expect.stringContaining("no longer assigned") } });
  // The train looks for its models and accounts there too.
  expect(await one.service.db.transaction(t.id, (tx) => startsOn(tx, { projectRef: NOTES }))).toBe("laptop");
});

test("an agent starts only on the computer its start was checked for: once the lead moved meanwhile, it is checked again there", async () => {
  const { t, agent, tried, runOn, cap, claim } = await removedBot();
  let moves: (() => Promise<unknown>) | undefined;
  const moved = async () => {
    const move = moves;
    moves = undefined;
    await move?.();
    return undefined;
  };
  const laptop = await computer(t, "laptop", AGENTS, async (call) => (call.op === "default_branch" ? await moved() : undefined));
  const tower = await computer(t, "tower", AGENTS);
  for (const on of ["laptop", "tower"]) await runOn("p1", on);
  await cap("tower", 0);
  const machines = reach(one.service).machines;
  const launch = machines.launch;
  // Between its slot and its launch, and while its launch asks the computer something.
  for (const early of [true, false]) {
    await leadGone(t, "laptop");
    const task = await agent(`Read ${early}`);
    moves = () => leadGone(t, "tower");
    if (early) spyOn(machines, "launch").mockImplementationOnce(async (...asked) => (await moved(), await launch(...asked)));
    expect(await tried(task)).toMatchObject({ state: "queued", queuedReason: "its bot's lead just moved to another computer, so it starts there next" });
    expect(moves).toBeUndefined();
    expect(await claim(task)).toBeUndefined();
    // The tower's own limit holds it.
    expect((await tried(task)).queuedReason).toContain("tower");
    expect([...launches(laptop), ...launches(tower)]).toEqual([]);
  }
});

test("an agent whose bot's lead moves as it starts keeps its place on the computer it runs on", async () => {
  const { t, agent, tried, runOn, cap, claim } = await removedBot();
  await computer(t, "laptop", AGENTS, async (call) => (call.op === "launch" ? void (await leadGone(t, "tower")) : undefined));
  await computer(t, "tower", AGENTS);
  for (const on of ["laptop", "tower"]) {
    await runOn("p1", on);
    await cap(on, 1);
  }
  await leadGone(t, "laptop");
  const first = await tried(await agent("First"));
  expect(first).toMatchObject({ state: "running", threadRef: { machineId: "laptop" } });
  expect(await claim(first)).toEqual({ state: "held", thread_id: first.threadRef!.threadId });
  // The tower's one place is free, the laptop's isn't.
  expect(await tried(await agent("Second"))).toMatchObject({ state: "running", threadRef: { machineId: "tower" } });
  await leadGone(t, "laptop");
  expect((await tried(await agent("Third"))).queuedReason).toContain("1 of 1 running on laptop");
});

test("an agent that waits for its bot's repo on the lead's new computer takes no place there meanwhile", async () => {
  const { t, agent, tried, runOn, cap, claim } = await removedBot();
  for (const on of ["laptop", "tower"]) await computer(t, on, AGENTS);
  await runOn("p1", "laptop");
  await leadGone(t, "laptop");
  await cap("laptop", 1);
  const [first, waiting] = [await agent("First"), await agent("Waiting")];
  expect(await tried(first)).toMatchObject({ state: "running" });
  expect((await tried(waiting)).queuedReason).toContain("1 of 1 running on laptop");
  // The board gives it a place on the tower as another's is given back, before its repo is there.
  await leadGone(t, "tower");
  await asTeam(db, t.id, (tx) => tx`update tasks set state = 'done', data = data || '{"state":"done"}' where data ->> 'taskId' = ${first.taskId}`);
  await one.service.db.transaction(t.id, (tx) => change(tx, clock, (board) => [undefined, board.release(first.taskId)]));
  expect(await claim(waiting)).toMatchObject({ state: "held" });
  expect((await tried(waiting)).queuedReason).toBe("its bot's computer was removed, and its repo isn't set up on tower yet: restart the bot's lead to set it up there");
  expect(await claim(waiting)).toBeUndefined();
  await runOn("p1", "tower");
  expect(await tried(waiting)).toMatchObject({ state: "running", threadRef: { machineId: "tower" } });
});

test("an agent of a bot whose computer was removed starts with its bot's own servers, skills and variables", async () => {
  const { t, agent, tried } = await removedBot();
  const laptop = await computer(t, "laptop", AGENTS);
  await start(one.service, t.id, NOTES);
  await asTeam(db, t.id, async (tx) => {
    const data = { scope: { kind: "project", ...NOTES }, name: "shopdb", roles: { lead: true, writers: true, reviewers: true }, enabled: true, transport: { type: "stdio", command: "shopdb" }, updatedAt: "2026-12-28T00:00:00Z" };
    await tx`insert into mcp_servers (machine_id, project_id, name, data) values ('hosted', 'p1', 'shopdb', ${data}::jsonb)`;
    await tx`insert into skills (machine_id, project_id, name, text, updated_ms) values ('hosted', 'p1', 'deploy', 'how to deploy', 0)`;
    await tx`insert into vault_items (item_id, kind, scope, machine_id, project_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by)
      values ('i1', 'env', 'project', 'hosted', 'p1', 'SHOP_KEY', 'SHOP_KEY', '{}', '', 'k', 1, 1, 'ann', 1, 'ann')`;
    await tx`insert into vault_deliveries (item_id, machine_id, target, version, at_ms) values ('i1', 'laptop', 'project:p1', 1, 1)`;
  });
  expect(await tried(await agent("Read"))).toMatchObject({ state: "running", threadRef: { machineId: "laptop" } });
  const call = launches(laptop).at(-1)!;
  expect(JSON.stringify(call.mcp)).toContain("shopdb");
  expect(JSON.stringify(call.skills)).toContain("deploy");
  expect([...(await db.admin`select machine_id, project_id, data -> 'names' as names from vault_audit where team_id = ${t.id} and action = 'inject' and thread_id = ${call.sessionId}`)])
    .toEqual([{ machine_id: "hosted", project_id: "p1", names: ["SHOP_KEY"] }]);
});
