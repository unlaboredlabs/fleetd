import { expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CAP_DETACHED, CAP_FOLDER_CHECKED, CAP_PROJECT_ERASE, CAP_PROJECT_SETTINGS } from "fleetd/shared/node_link";
import { type SessionCall } from "fleetd/shared/sessions";
import { objects } from "../../src/artifacts/objects.ts";
import { append, type Tx } from "../../src/area.ts";
import { botAt } from "../../src/leads/folder_copies.ts";
import { pullFolder } from "../../src/leads/folders.ts";
import { REMOVE_WAIT } from "../../src/projects/remove.ts";
import { projectForget } from "../../src/projects/store.ts";
import { starts } from "../../src/tasks/launch.ts";
import { asTeam, project, waitUntil } from "../harness.ts";
import { clock, type TestTeam } from "../link/fixtures.ts";
import { type Answer, type Machine } from "../tasks/machine.ts";
import { ALL, added, commit, computer, db, dir, leadGone, one, round, s3, withAdded, withBots } from "./bring_kit.ts";

/** What is stored of a bot or an added repo: its rows and its objects. */
const stored = async (t: TestTeam, id: string) => ({
  rows: (await db.admin<{ at: string }[]>`select at from hosted_copies where team_id = ${t.id} and (at = ${`hosted/b/${id}`} or starts_with(at, ${`hosted/b/${id}/`})) order by at`).map((r) => r.at.slice(`hosted/b/${id}`.length)),
  objects: [...s3.objects.keys()].filter((k) => k.startsWith(`t/${t.id}/hosted/b/${id}/`)).length,
});
/** Waits until nothing is stored of any of `ids`: a job the instances' own loop has taken ends when it does. */
const gone = (t: TestTeam, ...ids: string[]) =>
  waitUntil(async () => (await Promise.all(ids.map((id) => stored(t, id)))).every((s) => s.rows.length + s.objects === 0), `what is stored of ${ids.join(", ")} to go`, { between: () => round(t) });

/** A piece of `id`'s folder as fleetd's computers store it. */
const fromComputers = async (t: TestTeam, id: string) => {
  await objects(one.service, t.id).put([...botAt(id), "f", "box", "0"], "x", "application/octet-stream");
  await asTeam(db, t.id, (tx) => tx`insert into hosted_copies (at, copies) values (${botAt(id).join("/")}, ${[{ gen: "box", packedMs: 1, kind: "repo", inner: ".", parts: 1, bytes: 1, sha256: "x" }]})`);
};

test("deleting a bot also erases its added repos' stored copies; one that another bot holds, seen or not, stays until that one goes", async () => {
  const { t, remove, person } = await withAdded();
  await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
  await added(t, "x3", "plans", join(dir, t.name, "devbox", "x3"));
  await asTeam(db, t.id, async (tx) => {
    await tx`delete from repos where project_id = 'x3'`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null), ('devbox', 'p1', 'plans', 'devbox', 'x3', null)`;
  });
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  await fromComputers(t, "x3");
  expect(await stored(t, "x3")).toEqual({ rows: ["", "/folder", "/history"], objects: 3 });
  const data = await stored(t, "x1");
  expect(data).toEqual({ rows: ["/folder", "/history"], objects: 2 });
  // Whoever deletes the first doesn't see the second.
  await asTeam(db, t.id, (tx) => tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('hosted', 'p2', 'ann', 1)`);
  await person.call("project_remove", { machineId: "hosted", projectId: "p1" });
  await gone(t, "p1", "x3");
  expect(await stored(t, "x1")).toEqual(data);
  const left = await db.admin<{ project_id: string }[]>`select project_id from projects where team_id = ${t.id} order by project_id`;
  expect(left.map((r) => r.project_id)).toEqual(["p2", "x1"]);

  await db.admin`delete from bot_limits where team_id = ${t.id}`;
  await person.call("project_remove", { machineId: "hosted", projectId: "p2" });
  await gone(t, "p2", "x1");
});

test("the last two bots with the same added repo, deleted at once, take its stored copies with them, on a computer that left as on one that is here", async () => {
  for (const left of [true, false]) {
    const { t, remove, person } = await withAdded();
    await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
    await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
    const both = Promise.withResolvers<void>();
    // Here, neither delete goes on before the other was asked for too.
    await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE], (call) => (call.op === "project_remove" ? both.promise.then((): Answer => ({ kind: "done" })) : undefined));
    if (left) expect((await remove()).refused).toBeUndefined();
    else for (const at of ["p1", "p2", "x1"]) await pullFolder(one.service, t.id, { machineId: "devbox", projectId: at }, "devbox", undefined);
    expect((await stored(t, "x1")).objects).toBeGreaterThan(0);
    const machineId = left ? "hosted" : "devbox";
    const answers = await Promise.all(["p1", "p2"].map((projectId) => person.call<{ ok: boolean }>("project_remove", { machineId, projectId })));
    expect(answers.map((a) => a.ok)).toEqual([true, true]);
    both.resolve();
    await gone(t, "p1", "p2", "x1");
    expect(await db.admin`select project_id from projects where team_id = ${t.id} and project_id in ('p1', 'p2', 'x1')`).toHaveLength(0);
  }
});

for (const left of [true, false]) {
  test(`a bot deleted ${left ? "after its computer was removed" : "while its lead ran elsewhere"} is taken off the other computer it worked on, once that is online; what another bot has there stays`, async () => {
    const { t, remove, runOn, person } = await withAdded();
    await added(t, "p2", "Payroll", join(dir, t.name, "devbox", "p2"));
    await asTeam(db, t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', 'p2', 'data', 'devbox', 'x1', null)`);
    await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE, CAP_PROJECT_SETTINGS], (call) => (call.op === "project_remove" ? { kind: "done" } : undefined));
    if (left) expect((await remove()).refused).toBeUndefined();
    else for (const at of ["p1", "p2", "x1"]) await pullFolder(one.service, t.id, { machineId: "devbox", projectId: at }, "devbox", undefined);
    const machineId = left ? "hosted" : "devbox";
    const laptop = await computer(t, "laptop");
    for (const id of ["p1", "p2"]) await runOn(id, "laptop");
    const folders = await db.admin<{ id: string; at: string }[]>`select node_project_id as id, min(workspace_root) as at from project_checkouts where team_id = ${t.id} and run_machine_id = 'laptop' group by 1 order by 1`;
    expect(folders.map((f) => f.id)).toEqual(["p1", "p2", "x1", "x2"]);
    laptop.node.ws.close();
    await laptop.node.closed;
    await asTeam(db, t.id, (tx) => tx`insert into leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) values (${machineId}, 'p1', 'th1', 'laptop', '2026-12-28T00:00:00Z', 1)`);

    // Its own computer names one folder to delete; a bot that has none left there says it of the folder it works in.
    const { next } = await person.call<{ next: string }>("project_remove", { machineId, projectId: "p1", removeWorktrees: true, removeFolder: true });
    if (left) expect(next).toContain("takes it off laptop, with its folder there unless another bot works in it, as soon as that is online");
    const bots = async () => (await db.admin<{ project_id: string }[]>`select project_id from projects where team_id = ${t.id} order by 1`).map((r) => r.project_id);
    await waitUntil(async () => (await bots()).join() === "p2,x1", "the bot to go", { between: () => round(t) });
    await waitUntil(async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave' and error_kind is not null`).length === 2, "laptop to be tried", { between: () => round(t) });

    const told: SessionCall[] = [];
    const back = await computer(t, "laptop", ALL, (call) => (call.op === "project_remove" ? (told.push(call), { kind: "done" }) : call.op === "subscribe" ? undefined : { err: { code: "invalid", message: `nothing to say to ${call.op}` } }), laptop.node.key);
    await waitUntil(() => back.calls.some((call) => call.op === "subscribe"), "laptop to be let in");
    back.say(1, { type: "snapshot", projects: folders.map((f) => ({ projectId: f.id, title: f.id, workspaceRoot: f.at, updatedAt: "2026-12-28T12:00:00.000Z" })), sessions: [] });
    back.say(2, { type: "caught_up" });
    await waitUntil(async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'projects.leave'`).length === 0 && told.length > 0, "laptop to be told", {
      between: async () => {
        // The minute it waits for a computer that is offline is over.
        await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
        await round(t);
      },
    });
    const files = left ? { removeWorktrees: true } : {};
    expect(told.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { op: "project_remove", projectId: "p1", erase: true, ...files, ...(left ? { removeFolder: true } : {}) },
      { op: "project_remove", projectId: "x2", erase: true, ...files },
    ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) as SessionCall[]);
    expect(await bots()).toEqual(["p2", "x1"]);
  });
}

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

/** How a delete of the bot goes wrong on its computer: at which folder, whether that is gone there by then, and what comes instead of the answer. */
const WRONG = {
  "a later repo can't be taken out": { at: "x2", took: false, link: true },
  "the answer about a repo is lost": { at: "x1", took: true, link: true },
  "the computer goes away before it answers about a repo": { at: "x1", took: true, link: false },
  "the answer about the bot itself is lost": { at: "p1", took: true, link: true },
};
for (const [why, wrong] of Object.entries(WRONG)) {
  test(`a delete goes on until the bot, its added repos and all their stored copies are gone, when ${why}`, async () => {
    const again = { ...REMOVE_WAIT };
    REMOVE_WAIT.againMs = 10;
    try {
      const { t, root, remove, person } = await withAdded();
      // What isn't pushed keeps the computer here, with the copies made already.
      commit(root("x2"), "page.html", "not pushed");
      let fails = wrong.link ? REMOVE_WAIT.tries : 1;
      const asked = new Set<string>();
      const answer = async (call: SessionCall, m: Machine): Promise<Answer> => {
        if (call.op !== "project_remove") return undefined;
        const { projectId } = call;
        asked.add(projectId);
        const fail = projectId === wrong.at && fails-- > 0;
        // As the computer's own word on it is taken in, before its answer.
        if (!fail || wrong.took) {
          await asTeam(db, t.id, async (tx) => {
            await projectForget(tx as unknown as Tx, { machineId: "devbox", projectId });
            await append(tx as unknown as Tx, clock, { at: new Date(1).toISOString(), type: "project.removed", machineId: "devbox", projectId, summary: `Bot "${projectId}" on devbox was removed`, data: { title: projectId } });
          });
        }
        if (!fail) return { kind: "done" };
        if (!wrong.link) m.node.ws.close();
        return { err: { code: "invalid", message: "the disk is busy" } };
      };
      const m = await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE], answer);
      expect((await remove()).refused).toBeDefined();
      expect((await stored(t, "x1")).rows).toEqual(["/folder", "/history"]);
      expect((await person.call<{ ok: boolean }>("project_remove", { machineId: "devbox", projectId: "p1" })).ok).toBe(true);
      await waitUntil(() => fails <= 0, "the computer to fail", { between: () => round(t) });
      if (!wrong.link) {
        await m.node.closed;
        await computer(t, "devbox", [...ALL, CAP_PROJECT_ERASE], answer, m.node.key);
      }
      // Asked for again meanwhile, it goes on from what the first one had.
      if (wrong.link && wrong.at !== "p1") expect((await person.call<{ ok: boolean }>("project_remove", { machineId: "devbox", projectId: "p1" })).ok).toBe(true);
      const left = async () => (await db.admin`select 1 from projects where team_id = ${t.id} union all select 1 from project_erases where team_id = ${t.id} union all select 1 from jobs where team_id = ${t.id} and kind = 'projects.delete'`).length;
      await waitUntil(async () => (await left()) === 0, "the delete to end", {
        between: async () => {
          // The job's wait after its failed try is over.
          await db.admin`update jobs set leased_until = null where team_id = ${t.id} and error_kind is not null and started_at is null`;
          await round(t);
        },
      });
      await gone(t, "p1", "x1", "x2");
      expect(asked).toEqual(new Set(["p1", "x1", "x2"]));
    } finally {
      Object.assign(REMOVE_WAIT, again);
    }
  });
}

test("a repo taken out of its bot keeps its stored copies as the bot of its own it is then, and they go when that is deleted", async () => {
  const { t, remove, person } = await withAdded();
  await computer(t, "devbox");
  expect((await remove()).refused).toBeUndefined();
  const data = await stored(t, "x1");
  await person.call("project_repo_remove", { machineId: "hosted", projectId: "p1", name: "data" });
  for (let i = 0; i < 3; i++) await round(t);
  expect(await stored(t, "x1")).toEqual(data);
  await person.call("project_remove", { machineId: "hosted", projectId: "p1" });
  await gone(t, "p1");
  expect(await stored(t, "x1")).toEqual(data);
  await person.call("project_remove", { machineId: "hosted", projectId: "x1" });
  await gone(t, "x1");
});
