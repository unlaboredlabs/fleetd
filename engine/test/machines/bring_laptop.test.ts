import { expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CAP_DETACHED, CAP_FOLDER_CHECKED, CAP_PROJECT_ERASE } from "fleetd/shared/node_link";
import { starts } from "../../src/tasks/launch.ts";
import { asTeam, project, waitUntil } from "../harness.ts";
import { type TestTeam } from "../link/fixtures.ts";
import { setup, ALL, added, computer, db, dir, leadGone, one, round, withAdded, withBots } from "./bring_kit.ts";

setup();

/**
 * Two bots with the added repo `data`, whose computer was removed and which both work on the laptop now. That refuses to
 * remove a worktree `busy` times, and answers a launch once `launching` is done. `without`: what its fleetd is too old
 * for; `files`: whether a delete asks for the bot's folder and worktrees.
 */
async function onLaptop(busy = 1, launching: () => Promise<void> = async () => {}, { without = "", files = true } = {}) {
  const made = await withAdded();
  const { t } = made;
  await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
  await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
  await computer(t, "devbox");
  expect((await made.remove()).refused).toBeUndefined();
  const laptop = await computer(t, "laptop", [...ALL, CAP_DETACHED].filter((cap) => cap !== without), async (call) => {
    if (call.op === "launch") await launching();
    return call.op === "stop" && call.removeWorktree && busy-- > 0 ? { err: { code: "invalid", message: "a command is still using its home" } }
      : call.op === "project_remove" || call.op === "stop" ? { kind: "done" } : undefined;
  });
  await waitUntil(() => laptop.calls.some((call) => call.op === "subscribe"), "laptop to be let in");
  laptop.say(1, { type: "snapshot", projects: [], sessions: [] });
  laptop.say(2, { type: "caught_up" });
  await waitUntil(async () => (await db.admin`select 1 from machine_links where team_id = ${t.id} and machine_id = 'laptop' and live_link = link_id and caught_up is not null`).length === 1, "laptop to catch up");
  for (const id of ["p1", "p2"]) await made.runOn(id, "laptop");
  await leadGone(t, "laptop");
  let next = "";
  /** Deletes the bot, with its folder and worktrees unless `files` is off; what the laptop was told of it. */
  const deleted = async (projectId: string) => {
    ({ next } = await made.person.call<{ next: string }>("project_remove", { machineId: "hosted", projectId, removeWorktrees: files, removeFolder: files }));
    await waitUntil(async () => (await db.admin`select 1 from project_erases where team_id = ${t.id} union all select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave'`).length === 0, "the laptop to be told", {
      between: async () => {
        await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
        await round(t);
      },
    });
    return laptop.calls.filter((call) => call.op === "project_remove" || call.op === "stop").sort((a, b) => a.op.localeCompare(b.op));
  };
  return { ...made, laptop, deleted, said: () => next };
}

/** The jobs that still have something to tell another computer of a deleted bot. */
const leaves = async (t: TestTeam) => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave'`).length;

/** An agent of Notes in `data`, which Payroll has too. */
async function inShared(t: TestTeam, kind: "read" | "write" = "read") {
  const [repo] = await db.admin<{ n: string }[]>`select n from repos where team_id = ${t.id} and name = 'data' and project_id = 'p1'`;
  return await starts(one.service).create(t.id, { ...(await project(db, t.id, "hosted", "p1")), title: "Read", kind, prompt: "Read it", repoId: `R${repo!.n}` });
}

// Commits that are nowhere else keep a worktree there for days, before the computer puts them aside.
for (const busy of [1, 12]) test(`a deleted bot's agents in a repo another bot has too are stopped there, their worktrees gone after ${busy} refusals`, async () => {
  const { t, laptop, deleted } = await onLaptop(busy);
  const task = await inShared(t);
  const { threadId } = (await starts(one.service).start(t.id, task.taskId))!.threadRef!;
  expect(laptop.calls.findLast((call) => call.op === "launch")).toMatchObject({ sessionId: threadId, projectId: "x1" });
  const told = await deleted("p1");
  const stop = (removeWorktree: boolean) => ({ op: "stop" as const, sessionId: threadId, removeWorktree });
  expect(told.filter((call) => call.op === "stop")).toEqual(Array.from({ length: busy + 1 }, () => [stop(false), stop(true)]).flat());
  expect(told.flatMap((call) => (call.op === "project_remove" ? [call.projectId] : [])).sort()).toEqual(["p1", "x2"]);
});

for (const files of [true, false]) test(`an agent that was being started in a shared repo as its bot was deleted is stopped once it runs, its worktree ${files ? "gone" : "kept, as asked"}`, async () => {
  const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { t, laptop, deleted } = await onLaptop(0, async () => {
    asked.resolve();
    await answer.promise;
  }, { files });
  const task = await inShared(t, "write");
  const starting = starts(one.service).start(t.id, task.taskId);
  await asked.promise;
  expect((await deleted("p1")).filter((call) => call.op === "stop")).toEqual([]);
  answer.resolve();
  expect(await starting).toBeUndefined();
  const { sessionId } = laptop.calls.findLast((call) => call.op === "launch") as { sessionId: string };
  await waitUntil(async () => (await leaves(t)) === 0, "the laptop to be told", { between: () => round(t) });
  expect(laptop.calls.filter((call) => call.op === "stop")).toEqual((files ? [false, true] : [false]).map((removeWorktree) => ({ op: "stop", sessionId, removeWorktree })));
});

// The laptop took the launch, or went before it did.
for (const runs of [true, false]) test(`an agent being started as its bot was deleted, whose laptop went before it answered, is stopped there once it is back${runs ? "" : ", which is no harm when it never started"}`, async () => {
  const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { t, laptop, deleted } = await onLaptop(0, async () => {
    asked.resolve();
    await answer.promise;
  });
  const task = await inShared(t, "write");
  const starting = starts(one.service).start(t.id, task.taskId);
  await asked.promise;
  await deleted("p1");
  laptop.node.ws.close();
  await laptop.node.closed;
  expect(await starting).toBeUndefined();
  answer.resolve();
  const { sessionId } = laptop.calls.findLast((call) => call.op === "launch") as { sessionId: string };
  const back = await computer(t, "laptop", [...ALL, CAP_DETACHED], (call) =>
    call.op !== "stop" ? undefined : runs ? { kind: "done" } : { err: { code: "not_found", message: `no session ${call.sessionId}` } }, laptop.node.key);
  await waitUntil(async () => (await leaves(t)) === 0, "the laptop to be told", {
    between: async () => {
      await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
      await round(t);
    },
  });
  // Asked twice: a launch it was still at the first time is a session by the second.
  const stops = back.calls.flatMap((call) => (call.op === "stop" ? [call] : []));
  expect(new Set(stops.map((call) => call.sessionId))).toEqual(new Set([sessionId]));
  expect(stops.map((call) => call.removeWorktree).sort()).toEqual(runs ? [false, false, true, true] : [false, false]);
});

test("a deleted bot's folder stays on a computer whose fleetd can't tell that another bot works in it through a link, and the answer says so", async () => {
  const { t, deleted, said } = await onLaptop(0, undefined, { without: CAP_FOLDER_CHECKED });
  const [at] = await db.admin<{ root: string }[]>`select workspace_root as root from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop' and node_project_id = 'p1'`;
  symlinkSync(at!.root, `${at!.root}-link`);
  await asTeam(db, t.id, (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
    values ('laptop', 'p3', 'p3', '', ${{ machineId: "laptop", projectId: "p3", title: "Same folder", workspaceRoot: `${at!.root}-link`, threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" }}::jsonb)`);
  expect(await deleted("p1")).toContainEqual({ op: "project_remove", projectId: "p1", erase: true, removeWorktrees: true });
  expect(said()).toContain("takes it off laptop, where its folder stays, as soon as that is online. Its folder on laptop stays: fleetd is too old there");
});

test("a bot isn't deleted with its folder while fleetd on its own computer is too old to check the folder: it is refused, with nothing gone", async () => {
  for (const old of [true, false]) {
    const { t, person } = await withBots([["p1", "Notes"]]);
    const devbox = await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE].filter((cap) => !old || cap !== CAP_FOLDER_CHECKED), (call) => (call.op === "project_remove" ? { kind: "done" } : undefined));
    const remove = (removeFolder: boolean) => person.call<{ next: string; refused?: { message: string } }>("project_remove", { machineId: "devbox", projectId: "p1", removeFolder });
    if (old) {
      expect((await remove(true)).refused?.message).toBe("Update fleetd on devbox first: it is too old to check that no other bot works in this folder, so nothing was deleted");
      expect(await db.admin`select 1 from projects where team_id = ${t.id} and project_id = 'p1'`).toHaveLength(1);
      expect(await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.delete'`).toHaveLength(0);
    }
    // Without its folder it goes on the old one too.
    const { next } = await remove(!old);
    expect(next).toContain(old ? "Its folder, files and branches stay on the machine." : "and its folder with everything in it");
    await waitUntil(() => devbox.calls.some((call) => call.op === "project_remove"), "devbox to be told", { between: () => round(t) });
    expect(devbox.calls.filter((call) => call.op === "project_remove")).toEqual([{ op: "project_remove", projectId: "p1", erase: true, ...(old ? {} : { removeFolder: true }) }]);
  }
});

for (const [how, written] of [["in it", (root: string) => root], ["in it, its path written another way", (root: string) => `${dirname(root)}/./${basename(root)}`], ["in a folder of it", (root: string) => `${root}/site`]] as const) test(`a deleted bot's folder on another computer stays while another bot works ${how}`, async () => {
  const { t, laptop, deleted } = await onLaptop();
  const [at] = await db.admin<{ root: string }[]>`select workspace_root as root from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop' and node_project_id = 'p1'`;
  await asTeam(db, t.id, (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
    values ('laptop', 'p3', 'p3', '', ${{ machineId: "laptop", projectId: "p3", title: "Same folder", workspaceRoot: written(at!.root), threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: "" }}::jsonb)`);
  await deleted("p1");
  expect(laptop.calls.filter((call) => call.op === "project_remove" && call.projectId === "p1")).toEqual([{ op: "project_remove", projectId: "p1", erase: true, removeWorktrees: true }]);
});

test("a repo taken out of its bots goes from the other computer when deleted as a bot of its own", async () => {
  const { runOn, person, deleted } = await onLaptop();
  for (const projectId of ["p1", "p2"]) await person.call("project_repo_remove", { machineId: "hosted", projectId, name: "data" });
  await runOn("x1", "laptop");
  expect(await deleted("x1")).toEqual([{ op: "project_remove", projectId: "x1", erase: true, removeWorktrees: true, removeFolder: true }]);
});
