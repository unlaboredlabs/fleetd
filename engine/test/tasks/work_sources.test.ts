// What the work ledger reads for a scope in a few statements is what `slow` reads project by project and task
// by task, and work_list never waits long on a machine to learn that a bot has no repo.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change, ProjectRef, Task } from "fleetd/contracts";
import { ENDED_CHANGE_STATES, LIVE_TASK_STATES, type Sources } from "fleetd/hub/work/view";
import type { Service, Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { bindBehind } from "../../src/tasks/work/bind.ts";
import { sources } from "../../src/tasks/work/ledger.ts";
import { onRepo, PROJECT_ROWS, sameScope, type WorkScope } from "../../src/tasks/work/rules.ts";
import { LINKED, taskById, type WorkNode } from "../../src/tasks/work/seams.ts";
import * as store from "../../src/tasks/work/store.ts";
import * as changes from "../../src/train/records.ts";
import { until } from "../link/fixtures.ts";
import { database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";

const WEB: WorkScope = { repoKey: "github.com/acme/web", base: "main" };
const DOCS: WorkScope = { repoKey: "github.com/acme/docs", base: "main" };
const NEXT: WorkScope = { repoKey: "github.com/acme/web", base: "next" };
const BOTS = ["alpha", "beta", "gamma", "bare"];

let db: TestDb;
let one: Instance;
let a: string;
let b: string;

const as = <T>(teamId: string, work: (tx: Tx) => Promise<T>) => one.service.db.transaction(teamId, work);

/** Each project's live tasks and changes, and each task's scope and each change's task, by a statement of its own. */
async function slow(tx: Tx, scope: WorkScope): Promise<Sources> {
  const projects = await store.projectsIn(tx, scope);
  const tasks: Task[] = [];
  const all: Change[] = [];
  for (const project of projects) {
    const live = await tx<{ data: Task }[]>`select data from tasks where machine_id = ${project.machineId} and project_id = ${project.projectId}
      and state = any (string_to_array(${LIVE_TASK_STATES.join(",")}, ',')) order by n desc limit ${PROJECT_ROWS}`;
    for (const { data } of live) if (sameScope(await store.scopeOfTask(tx, data), scope)) tasks.push(data);
    for (const ch of await changes.list(tx, { projectRef: project, limit: PROJECT_ROWS })) if (onRepo(scope.repoKey, ch.repo) && !ENDED_CHANGE_STATES.includes(ch.state)) all.push(ch);
  }
  const known = new Set(tasks.map((t) => t.taskId));
  const changeTasks: Task[] = [];
  for (const ch of all) {
    const task = ch.taskId !== undefined && !known.has(ch.taskId) ? await taskById(tx, ch.taskId) : undefined;
    if (task) changeTasks.push(task);
  }
  return { tasks, changes: all, changeTasks, claims: await store.inScope(tx, scope, 0), observed: new Map() };
}

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one");
  for (const t of [a, b]) {
    for (const bot of BOTS) await project(db, t, "m1", bot);
    await as(t, async (tx) => {
      const own: [string, WorkScope][] = [["alpha", WEB], ["beta", WEB], ["gamma", DOCS]];
      for (const [bot, s] of own) await tx`insert into work_projects (machine_id, project_id, repo_key, base, updated_ms) values ('m1', ${bot}, ${s.repoKey}, ${s.base}, 0)`;
      // Alpha's own repo, its other repos (docs, web on another base, one with no remote), and gamma's other repo, web.
      const repos: [number, string, string, WorkScope | undefined][] = [[101, "alpha", "alpha", WEB], [102, "alpha", "docs-copy", DOCS], [103, "alpha", "next-copy", NEXT], [104, "alpha", "no-remote", undefined], [105, "gamma", "web-copy", WEB]];
      for (const [n, bot, at, s] of repos)
        await tx`insert into repos (n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base) values (${n}, 'm1', ${bot}, ${at}, 'm1', ${at}, ${s?.repoKey ?? null}, ${s?.base ?? null})`;
      let n = 1000;
      const states = ["queued", "running", "idle", "done", "failed", "cancelled"];
      // R105 is gamma's: on another bot's task it is not that bot's repo, so the task lands on the bot's own.
      const ids = [undefined, "R101", "R102", "R103", "R104", "R105", "R999", "Rx"];
      for (const bot of BOTS)
        for (const repoId of ids)
          for (const state of states) {
            n += 1;
            const data = { taskId: `T${n}`, kind: n % 4 ? "write" : "read", title: `${t === a ? "a" : "b"} ${n}`, state, projectRef: { machineId: "m1", projectId: bot }, workstreamId: "W1", ...(repoId ? { repoId } : {}) };
            await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data) values (${n}, 'm1', ${bot}, 'W1', ${state}, ${data}::jsonb)`;
          }
      let c = 0;
      // Past the newest 200 of alpha, the older ones are read by neither.
      for (const bot of ["alpha", "beta", "gamma"])
        for (let i = 0; i < (bot === "alpha" ? 230 : 30); i++) {
          c += 1;
          const state = ["queued", "merged", "ci", "refused", "abandoned", "merged"][i % 6]!;
          const repo = i % 5 === 4 ? "acme/docs" : "Acme/Web";
          // A change of a task that ended, one of a live task, one of a task twice, one of a task not there, one of none.
          const taskId = [`T${1000 + i}`, `T${1001 + (i % 40)}`, "T1004", "T9", undefined][i % 5];
          const data = { changeId: `CH${c}`, repo, prNumber: c, prUrl: `https://github.com/${repo}/pull/${c}`, title: `change ${c}`, state, projectRef: { machineId: "m1", projectId: bot }, ...(taskId ? { taskId } : {}) };
          await tx`insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data) values (${c}, ${repo.toLowerCase()}, ${c}, ${state}, 'm1', ${bot}, ${c}, ${data}::jsonb)`;
        }
      await tx`insert into work_claims (n, repo_key, base, state, owner_key, expires_ms, data) values (1, ${WEB.repoKey}, 'main', 'active', 'k', 1, ${{ claimId: "C1", title: t }}::jsonb)`;
    });
  }
}, 60_000);
afterAll(() => stopCluster(db, one));

test("a scope's work in a few statements is what a statement per project and task read", async () => {
  for (const scope of [WEB, DOCS, NEXT, { repoKey: "github.com/acme/none", base: "main" }]) {
    const [fast, was] = await as(a, async (tx) => [await sources(tx, scope, 0), await slow(tx, scope)] as const);
    expect(fast).toEqual(was);
    expect(fast.tasks.every((t) => t.title.startsWith("a "))).toBe(true);
  }
  const web = await as(a, (tx) => sources(tx, WEB, 0));
  // The comparison is of something: tasks of three bots, changes on the repo alone, tasks known only by their change.
  expect(new Set(web.tasks.map((t) => t.projectRef.projectId))).toEqual(new Set(["alpha", "beta", "gamma"]));
  expect(web.changes.length).toBeGreaterThan(50);
  expect(web.changeTasks.length).toBeGreaterThan(5);
  expect(web.claims.map((c) => c.title)).toEqual([a]);
});

test("a bot with no repo has its machine asked behind the call, one read at a time", async () => {
  const bare: ProjectRef = { machineId: "m1", projectId: "bare" };
  let asks = 0;
  let answer = Promise.withResolvers<{ code: number; out: string } | undefined>();
  const node: WorkNode = {
    ...LINKED,
    git: async (_service: Service, _team: string, _machine: string, _cwd: string, args: string[]) => {
      if (args[0] === "symbolic-ref") return { code: 0, out: "origin/main\n" };
      asks += 1;
      return await answer.promise;
    },
  };
  const call = async () => {
    const at = performance.now();
    return [await bindBehind(one.service, a, node, bare), performance.now() - at] as const;
  };
  // The machine never answers: the first calls wait a second, those after it not at all, and it is asked once.
  const [first, second] = await Promise.all([call(), call()]);
  expect([first[0], second[0]]).toEqual([undefined, undefined]);
  expect(first[1]).toBeLessThan(2500);
  const [third, took] = await call();
  expect(third).toBeUndefined();
  expect(took).toBeLessThan(500);
  expect(asks).toBe(1);
  // It answers late: the repo is recorded, and the call after it reads the row like any other bot's.
  answer.resolve({ code: 0, out: "git@github.com:Acme/Bare.git\n" });
  const bound = await until(() => as(a, (tx) => store.scopeOf(tx, bare)), "the bind behind the call");
  expect(bound).toEqual({ repoKey: "github.com/acme/bare", base: "main" });
  // Another team's bot of the same name has been asked nothing yet, and a machine that answers at once is heard at once.
  expect(await as(b, (tx) => store.scopeOf(tx, bare))).toBeUndefined();
  answer = Promise.withResolvers();
  answer.resolve({ code: 0, out: "git@github.com:Acme/Bare.git\n" });
  expect(await bindBehind(one.service, b, node, bare)).toEqual({ repoKey: "github.com/acme/bare", base: "main" });
});
