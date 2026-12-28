import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChecklistGetOutput, ChecklistRemoveOutput, ProjectRef, TodoItem } from "fleetd/contracts";
import * as rules from "fleetd/hub/checklist/list";
import { effectsOf } from "../../node_modules/fleetd/app/desktop/src/renderer/src/data/effects.ts";
import { type Instance } from "../../src/instance.ts";
import { factoryStatus } from "../../src/orders/bridge.ts";
import { checklistCall, digestFor, read } from "../../src/orders/checklist.ts";
import { linkStatus } from "../../src/orders/checklist_status.ts";
import { followUp } from "../../src/orders/follow_up.ts";
import { closeOrder } from "../../src/orders/workstreams.ts";
import { database, instance, key, mcpClient, project, type TestDb, team } from "../harness.ts";

const now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const history = "CHECKLIST_OPEN_MAX" in rules;
const presentation = "presentChecklist" in rules;
const by = "lead:devbox/bench";
let db: TestDb;
let one: Instance;
let two: Instance;
let tenant: string;
let person: Awaited<ReturnType<typeof mcpClient>>;

beforeAll(async () => {
  db = await database();
  tenant = await team(db, "bench");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  person = await mcpClient([one.httpPort, two.httpPort], "bench", await key(db, tenant, "desk", { role: "admin", human: true }));
});

afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

const edit = (projectRef: ProjectRef, items: unknown[], where = one) =>
  where.service.db.transaction(tenant, (tx) => checklistCall(tx, clock, projectRef, by, { items }));
const stored = (projectRef: ProjectRef) => two.service.db.transaction(tenant, (tx) => read(tx, projectRef));

async function closeRefreshes(projectRef: ProjectRef) {
  const rows = await db.admin<{ event: Parameters<typeof effectsOf>[0] }[]>`
    select data || jsonb_build_object('seq', seq) as event from events where team_id = ${tenant}
      and seq >= (select max(seq) from events where team_id = ${tenant} and type = 'workstream.done'
        and machine_id = ${projectRef.machineId} and data->>'projectId' = ${projectRef.projectId})`;
  return rows.flatMap(({ event }) => effectsOf(event).invalidate.filter(({ tool }) => tool === "checklist_get").map(({ where }) => where));
}

test("reopening a closed order shows verification to the app and lead without rewriting edits or restoring removals", async () => {
  const { projectRef, workstreamId } = await project(db, tenant, "devbox", "reopen", "Report");
  const foreign = await project(db, tenant, "devbox", "elsewhere", "Other");
  const link = { workstreamId };
  await edit(projectRef, [
    { text: "Report", state: "doing", link }, { text: "Task", state: "doing", link: { ...link, taskId: "T88" } },
    { text: "Other", state: "doing", link: { workstreamId: foreign.workstreamId } }, { text: "Remove", state: "doing", link },
  ]);
  const get = () => person.call<ChecklistGetOutput>("checklist_get", { projectRef });
  const before = await stored(projectRef);
  expect((await get()).items).toEqual(before.items);
  const later = { now: () => now + 1000 };
  await one.service.db.transaction(tenant, (tx) => closeOrder(tx, later, foreign.projectRef, foreign.workstreamId, "Finished", by));
  const closed = await one.service.db.transaction(tenant, (tx) => closeOrder(tx, later, projectRef, workstreamId, "Finished", by));
  expect(await closeRefreshes(projectRef)).toEqual(presentation ? [projectRef] : []);
  const first: TodoItem = presentation ? { ...before.items[0]!, state: "todo", text: "Verify: Report" } : before.items[0]!;
  expect((await get()).items.slice(0, 3)).toEqual([first, ...before.items.slice(1, 3)]);
  expect(closed.next.includes("1 todo: Verify: Report")).toBe(presentation);
  const digest = await two.service.db.transaction(tenant, (tx) => digestFor(tx, projectRef, later.now()));
  expect(digest?.join("\n")).toContain(presentation ? "1 todo: Verify: Report" : "1 doing: Report");
  expect(await stored(projectRef)).toEqual(before);
  const removed = await person.call<ChecklistRemoveOutput>("checklist_remove", { projectRef, ids: [4] });
  expect(removed.items).toEqual([first, ...before.items.slice(1, 3)]);
  const otherLead = await two.service.db.transaction(tenant, (tx) => factoryStatus(tx, two.service, foreign.projectRef, { project: projectRef.projectId }));
  expect(otherLead.projects[0]?.checklist).toEqual(removed.items);
  const reply = await edit(projectRef, [{ id: 2, text: "Updated" }], two);
  expect(reply.items?.[0]).toEqual(first);
  await one.service.db.transaction(tenant, (tx) => checklistCall(tx, later, projectRef, by, { items: [{ id: 1, text: "Edited" }] }));
  expect((await get()).items).toEqual((await stored(projectRef)).items);
  expect((await get()).items.map(({ id }) => id)).toEqual([1, 2, 3]);
});

test("only an exact proved recovery frees space on a full list, once all hosts can count it", async () => {
  const { projectRef, workstreamId } = await project(db, tenant, "devbox", "proof", "Restore");
  const link = { workstreamId };
  const brief = { goal: "Restore", why: "Failure", pointers: [], constraints: [], doneWhen: ["Working"], incident: { report: "Failed", retry: "Run again" } };
  await one.service.db.transaction(tenant, (tx) => tx`update workstreams set data = data || ${{ brief }}::jsonb where 'W' || n = ${workstreamId}`);
  await edit(projectRef, [{ text: "Restore", state: "doing", link }, { text: "Other", state: "doing", link }, ...Array(48).fill({ text: "More" })]);
  const before = await stored(projectRef);
  const add = () => edit(projectRef, [{ text: "New" }], two);
  await expect(add()).rejects.toThrow("holds 50");
  const later = { now: () => now + 1000 };
  const get = () => person.call<ChecklistGetOutput>("checklist_get", { projectRef });
  const cached = await get();
  expect(cached.items[0]?.state).toBe("doing");
  const closed = await one.service.db.transaction(tenant, (tx) => closeOrder(tx, later, projectRef, workstreamId, "Retried", by, undefined, { recovered: "Worked" }, true));
  const refreshes = await closeRefreshes(projectRef);
  const view = refreshes.length ? await get() : cached;
  expect(view.items[0]?.state).toBe(presentation ? "done" : "doing");
  expect(refreshes).toEqual(presentation ? [projectRef] : []);
  expect(view.items[1]?.state).toBe(presentation ? "todo" : "doing");
  expect(closed.next.includes("1 doing: Restore")).toBe(history && !presentation);
  expect(await stored(projectRef)).toEqual(before);
  const obligations = await two.service.db.transaction(tenant, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation)
      values ('devbox', 'proof', 'proof', ${new Date(now).toISOString()}, 1)`;
    await followUp(tx, { now: () => now + rules.STALE_MS }, projectRef);
    return tx<{ id: string }[]>`select entry->>'obligation' as id from lead_triggers, jsonb_array_elements(trigger->'followUp') entry
      where project_id = 'proof' order by id`;
  });
  expect(obligations.map((row) => row.id)).toEqual(presentation ? ["checklist:2"] : ["checklist:1", "checklist:2"]);
  if (!presentation) {
    await expect(add()).rejects.toThrow("holds 50");
    return;
  }
  const digest = await two.service.db.transaction(tenant, (tx) => digestFor(tx, projectRef, later.now()));
  expect(digest?.[0]).toContain("1 of 50 done");
  await add();
  expect((await get()).items.at(-1)).toMatchObject({ id: 51, text: "New" });
  expect((await stored(projectRef)).items.slice(0, 50)).toEqual(before.items);
  await expect(add()).rejects.toThrow("50 open");
});

test("an agent's wait on an Origin pull request counts whichever of its pages the item links", async () => {
  const { projectRef, workstreamId } = await project(db, tenant, "devbox", "both-pages");
  await one.service.db.transaction(tenant, async (tx) => {
    const [task] = await tx<{ n: string }[]>`insert into tasks (machine_id, project_id, workstream_id, state, ended_at, data)
      values ('devbox', 'both-pages', ${workstreamId}, 'done', ${new Date(now).toISOString()}, '{}') returning n`;
    await tx`insert into ci_waits (task_id, url, created_ms) values (${`T${task!.n}`}, 'https://cursor.com/codebase/acme/web/pull/7', ${now})`;
  });
  const waits = async (pr: string) => {
    const list = { items: [{ state: "open", link: { pr } }] } as unknown as Parameters<typeof linkStatus>[2];
    return (await two.service.db.transaction(tenant, (tx) => linkStatus(tx, projectRef, list, now))).waiting({ pr });
  };
  expect(await waits("https://cursor.com/codebase/acme/web/pull/7")).toBe(true);
  expect(await waits("https://cursor.com/origin/acme/web/pull/7")).toBe(true);
  expect(await waits("https://cursor.com/origin/acme/web/pull/8")).toBe(false);
});
