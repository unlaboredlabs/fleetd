import { expect, test } from "bun:test";
import { effectsOf } from "../../app/desktop/src/renderer/src/data/effects.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { Requests } from "../src/hub/approvals/store.ts";
import { chat } from "../src/hub/chat/index.ts";
import { apply, digestLines, read, remove } from "../src/hub/checklist/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { found } from "../src/hub/executor/sessions.ts";
import { wakeStalledIncidents } from "../src/hub/leads/incident.ts";
import { leads } from "../src/hub/leads/index.ts";
import { LeadWakes } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { recoveryExpired, STALLED_MS } from "../src/hub/leads/stalled.ts";
import { wire } from "../src/hub/leads/wiring.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import type { ChecklistGetOutput } from "../src/shared/contracts.ts";
import { AT, key, kit, project, workstream } from "./work-kit.ts";

const bot = { machineId: "devbox", projectId: "shop" };

function fixture() {
  const { hub, clock, ok } = kit();
  project(hub, bot);
  const records = new LeadRecords(hub.db);
  records.leadPut({ projectRef: bot, threadId: "lead", startedAt: AT, sessionGeneration: 1 });
  store(hub).threadUpsert({ thread: {
    ...bot, threadId: "lead", title: "Lead", status: "completed", headline: "", latestMessageTail: "", stale: false,
    asOf: AT, lastProgressAt: AT,
  } });
  const open = (title: string) => {
    const order = workstream(hub, bot, title);
    records.workstreamPut({ ...order, brief: { goal: title, why: title, constraints: [], pointers: [], doneWhen: [title] } });
    return order.workstreamId;
  };
  const task = (workstreamId: string, state: "running" | "queued" | "failed" | "done" | "cancelled") => TaskRecords.create(hub.db.conn, {
    taskId: "", projectRef: bot, workstreamId, kind: "write", state, title: "Work", prompt: "", attempt: 1, createdAt: AT,
    ...(state === "running" || state === "queued" ? {} : { endedAt: new Date(clock.ms).toISOString(), result: { status: state, at: AT, tail: "" } }),
  });
  const sent: string[] = [];
  const host = (instance: Hub) => {
    const pending: Trigger[] = [];
    leadWakes(instance).trigger = (_, trigger) => void pending.push(trigger);
    leadWiring(instance).ports.send = async (_, text) => { sent.push(text); return false; };
    const sweep = () => { wakeStalledIncidents(instance); return pending; };
    const wakes = new LeadWakes(instance);
    const flush = () => wakes["flushInner"](bot, pending.splice(0));
    return { sweep, flush, wakes, ports: leadWiring(instance).ports };
  };
  const restart = () => host(new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, hub.db, clock));
  const requests = new Requests(hub.db);
  const approval = (workstreamId: string) => requests.create({ projectRef: bot, workstreamId, kind: "approval", text: "Publish?", at: AT, atMs: clock.ms,
    permission: { requestId: "publish", threadId: "review", toolName: "publish", summary: "Publish the report" } });
  const get = () => ok<ChecklistGetOutput>(key("admin", { human: true }), "checklist_get", { projectRef: bot });
  return { ...host(hub), hub, clock, sent, open, task, restart, approval, requests, get };
}

test("an earlier denial or cancellation holds that order but not a later unlinked obligation", async () => {
  for (const reason of ["denied", "cancelled"]) {
    const { hub, clock, open, task, requests, approval, sweep, flush, sent } = fixture();
    const id = open("Past work");
    if (reason === "denied") requests.update(approval(id).requestId, request => { request.state = "denied"; request.answeredAt = AT; });
    else task(id, "cancelled");
    apply(hub.db, bot, { items: [{ text: "Earlier item", state: "doing" }] }, clock.ms);
    clock.ms += 10 * STALLED_MS;
    expect(sweep()).toHaveLength(0);
    apply(hub.db, bot, { items: [{ text: "New work", state: "doing" }] }, clock.ms);
    clock.ms += STALLED_MS + 1;
    expect(sweep()).toHaveLength(1);
    await flush();
    const notice = sent[0]!.split("Follow up once.")[1]!;
    expect(notice).toContain("New work");
    expect(notice).not.toMatch(/Past work|Earlier item/);
  }
});

test("an origin-side teammate mention does not preempt a reminder", () => {
  const { hub, clock, open, sweep } = fixture();
  open("Never started");
  chat(hub).add(bot, { author: "human", text: "@Dana FYI", mentions: [{ kind: "person", personId: "dana", name: "Dana" }] });
  clock.ms += STALLED_MS + 1;
  expect(sweep()).toHaveLength(1);
});

test("a new doing episode on the same item re-arms, a wording change does not", async () => {
  const { hub, clock, sweep, flush, restart } = fixture();
  apply(hub.db, bot, { items: [{ text: "Verify", state: "doing" }] }, clock.ms);
  clock.ms += STALLED_MS + 1;
  expect(sweep()).toHaveLength(1);
  await flush();
  apply(hub.db, bot, { items: [{ id: 1, text: "Verify again" }] }, ++clock.ms);
  clock.ms += STALLED_MS + 1;
  expect(sweep()).toHaveLength(0);
  apply(hub.db, bot, { items: [{ id: 1, state: "done" }] }, ++clock.ms);
  apply(hub.db, bot, { items: [{ id: 1, state: "doing" }] }, ++clock.ms);
  clock.ms += STALLED_MS + 1;
  const next = restart();
  expect(next.sweep()).toHaveLength(1);
  await next.flush();
  expect(restart().sweep()).toHaveLength(0);
});

test("a cold lead rechecks the item under its launch lock and never gets start instructions", async () => {
  for (const deleted of [true, false]) {
    const { hub, clock, open, sweep, sent } = fixture();
    const wiring = leadWiring(hub);
    wiring.hooks.tasks = {
      agents: () => ({ running: 0, cap: 2, queued: 0, source: "test", idleSinceMs: Date.parse(AT), idleMinutes: 90 }),
      digestLines: () => [], cancel: async () => {}, leftovers: () => [],
    };
    wiring.ports.launch = async (_, input) => { sent.push(input.prompt); return "second"; };
    if (deleted) apply(hub.db, bot, { items: [{ state: "doing", text: "Deleted item" }] }, clock.ms);
    else open("Stalled");
    clock.ms += 3 * STALLED_MS;
    const result = leads(hub).wakes["flushInner"](bot, sweep());
    if (deleted) remove(hub.db, bot, [1], ++clock.ms);
    await result;
    if (deleted) expect(sent).toHaveLength(0);
    else {
      expect(leads(hub).get(bot)?.threadId).toBe("second");
      expect(sent[0]).toContain("Follow up once.");
      expect(sent[0]).not.toContain("spawn them now");
    }
  }
});

test("a deletion during launch preparation cancels the real port's dispatch", async () => {
  const { hub, clock, sweep, ports } = fixture();
  wire(hub);
  ports.isOnline = () => true;
  const executor = executors(hub);
  executor.cachedRunner = () => ({ runner: "claude", login: "logged_in", supported: "test", versionOk: true, conformanceOk: true });
  const outgoing: string[] = [];
  executor.callPatient = async (_, operation) => { outgoing.push(operation); throw Error("No node"); };
  const original = found.beforeLaunch;
  try {
    found.beforeLaunch = async () => { remove(hub.db, bot, [1], ++clock.ms); };
    apply(hub.db, bot, { items: [{ state: "doing", text: "Deleted item" }] }, clock.ms);
    clock.ms += 3 * STALLED_MS;
    await leads(hub).wakes["flushInner"](bot, sweep());
    expect(read(hub.db, bot).items).toHaveLength(0);
    expect(outgoing).toHaveLength(0);
    expect(hub.db.all("SELECT * FROM lead_follow_up")).toHaveLength(0);
  } finally { found.beforeLaunch = original; }
});

for (const phase of ["preparing", "refused", "handed"] as const) {
  test(`cold follow-up ${phase}: only a frame handed to the node stays bound to the old lead`, async () => {
    const { hub, clock, open, sweep, ports, restart, sent } = fixture();
    wire(hub);
    ports.isOnline = () => true;
    const executor = executors(hub);
    executor.cachedRunner = () => ({ runner: "claude", login: "logged_in", supported: "test", versionOk: true, conformanceOk: true });
    let attempts = 0;
    executor.attach(bot.machineId, { linkId: 1, send: frame => {
      if (frame.call.op !== "launch") return;
      attempts++;
      if (phase === "refused") return false;
      queueMicrotask(() => executor.detach(bot.machineId));
    } });
    const original = found.beforeLaunch;
    try {
      if (phase === "preparing") found.beforeLaunch = async () => {
        hub.db.conn.run("CREATE TEMP TABLE preparing AS SELECT * FROM lead_follow_up");
        ports.isOnline = () => false;
      };
      open("Stalled");
      clock.ms += 3 * STALLED_MS;
      await leads(hub).wakes["flushInner"](bot, sweep().splice(0));
    } finally {
      found.beforeLaunch = original;
      executor.detach(bot.machineId);
    }
    expect(attempts).toBe(phase === "preparing" ? 0 : 1);
    if (phase === "preparing") hub.db.conn.run("INSERT OR REPLACE INTO lead_follow_up SELECT * FROM preparing");
    ports.isOnline = () => true;
    ports.launch = async (_, input) => {
      expect(input.prompt).not.toContain("Follow up once.");
      return "replacement";
    };
    await leads(hub).freshIfDue(bot, "Direct input");
    store(hub).threadUpsert({ thread: { ...store(hub).threadGet({ ...bot, threadId: "lead" })!.thread, threadId: "replacement" } });
    clock.ms += 5 * STALLED_MS;
    const next = restart();
    expect(next.sweep()).toHaveLength(phase === "handed" ? 0 : 1);
    await next.flush();
    if (phase !== "handed") expect(sent[0]).toContain("no agent started: Stalled");
    expect(next.sweep()).toHaveLength(0);
  });
}

test("shutdown after a cold launch preserves the original session identity until acknowledgement", async () => {
  const { hub, clock, open, restart } = fixture();
  open("Stalled");
  clock.ms += 3 * STALLED_MS;
  const ids: string[] = [];
  for (const host of [hub, new Hub(hub.config, hub.db, clock)]) {
    const pending: Trigger[] = [];
    leadWakes(host).trigger = (_, trigger) => void pending.push(trigger);
    leadWiring(host).ports.launch = async (_, input) => {
      ids.push(input.clientRequestId);
      if (host === hub) hub.shutdown.abort();
      return "second";
    };
    wakeStalledIncidents(host);
    await leads(host).wakes["flushInner"](bot, pending);
    clock.ms += STALLED_MS + 1;
  }
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(hub.db.all("SELECT request FROM lead_follow_up")).toEqual([{ request: null }]);
  expect(restart().sweep()).toHaveLength(0);
});

test("an uncertain warm send cannot be replayed on a replacement thread", async () => {
  const { hub, clock, open, sweep, flush, restart, ports, sent } = fixture();
  open("Stalled");
  clock.ms += STALLED_MS + 1;
  ports.send = async () => {
    hub.db.conn.run("CREATE TEMP TABLE pending AS SELECT * FROM lead_follow_up");
    return false;
  };
  sweep();
  await flush();
  hub.db.conn.run("INSERT OR REPLACE INTO lead_follow_up SELECT * FROM pending");
  const next = restart();
  new LeadRecords(hub.db).leadPut({ projectRef: bot, threadId: "new", startedAt: new Date(++clock.ms).toISOString(), sessionGeneration: 2 });
  store(hub).threadUpsert({ thread: { ...store(hub).threadGet({ ...bot, threadId: "lead" })!.thread, threadId: "new" } });
  clock.ms += STALLED_MS + 1;
  next.sweep();
  await next.flush();
  expect(sent).toHaveLength(0);
  open("New obligation");
  clock.ms += STALLED_MS + 1;
  expect(next.sweep()).toHaveLength(1);
  await next.flush();
  expect(sent[0]).toContain("New obligation");
  expect(sent[0]).not.toContain("no agent started: Stalled");
});

test("a hub lost after acceptance retries only the uncertain batch with the same node request", async () => {
  const { hub, clock, open, sweep, flush, restart } = fixture();
  open("First");
  clock.ms += STALLED_MS + 1;
  const ids: string[] = [];
  leadWiring(hub).ports.send = async (_, _text, id) => {
    ids.push(id);
    hub.db.conn.run("CREATE TEMP TABLE at_acceptance AS SELECT * FROM lead_follow_up");
    return false;
  };
  sweep();
  await flush();
  hub.db.conn.run("INSERT OR REPLACE INTO lead_follow_up SELECT * FROM at_acceptance");
  open("Second");
  clock.ms += STALLED_MS + 1;
  const next = restart();
  next.ports.send = async (_, _text, id) => { ids.push(id); return false; };
  expect(next.sweep()).toHaveLength(1);
  await next.flush();
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(next.sweep()).toHaveLength(1);
  await next.flush();
  expect(ids[2]).not.toBe(ids[0]);
  expect(next.sweep()).toHaveLength(0);
});

test("a closed plan no longer looks active; only a proven recovery of the exact item reads done", async () => {
  const { hub, clock, open, get } = fixture();
  const records = new LeadRecords(hub.db);
  const titles = ["Report", "Dropped", "Superseded", "Cancelled", "Restored", "Blocked", "Changed"];
  const ids = titles.map(open);
  apply(hub.db, bot, { items: titles.map((text, index) => ({ text, state: "doing", link: { workstreamId: ids[index]! } })) }, clock.ms);
  const at = new Date(++clock.ms).toISOString();
  for (const id of ids) {
    const order = records.workstreamGet(id)!;
    const incident = order.title === "Restored" || order.title === "Blocked";
    records.workstreamPut({ ...order, state: "done", updatedAt: at, ...(incident ? {
      brief: { ...order.brief!, incident: { report: "Offline", retry: "Run the check" } },
      recovery: order.title === "Restored" ? { at, recovered: "Check passed" } : { at, blocker: "Check failed" },
    } : {}) });
  }
  apply(hub.db, bot, { items: [{ id: 7, text: "Edited later" }] }, ++clock.ms);
  const { items } = await get();
  expect(items.map(item => item.state)).toEqual(["todo", "todo", "todo", "todo", "done", "todo", "doing"]);
  expect(items[0]?.text).toBe("Verify: Report");
  expect(digestLines(hub, bot, clock.ms)?.join("\n")).toContain("todo: Verify: Report");
  expect(read(hub.db, bot).items.every(item => item.state === "doing")).toBe(true);
});

test("reopening a cached desktop plan refreshes once per close that changes a linked item", async () => {
  const { hub, clock, open, get } = fixture();
  const records = new LeadRecords(hub.db);
  const restore = open("Restore checkout");
  const order = records.workstreamGet(restore)!;
  records.workstreamPut({ ...order, brief: { ...order.brief!, incident: { report: "Offline", retry: "Run checkout" } } });
  const report = open("Report");
  const edited = open("Just edited");
  const { list } = apply(hub.db, bot, { items: [
    { text: order.title, state: "doing", link: { workstreamId: restore } },
    { text: "Confirm totals", state: "doing", link: { workstreamId: restore } },
    { text: "Report", state: "doing", link: { workstreamId: report } },
    { text: "Just edited", state: "doing", link: { workstreamId: edited } },
  ] }, clock.ms);
  let cached = await get();
  expect(cached.items.every(item => item.state === "doing")).toBe(true);
  const close = async (id: string, done?: number) => {
    const { cursor } = events(hub).page(0);
    await workstreams(hub).close(bot, id, "Closed", "lead", id === restore ? { recovered: "Checkout passed" } : {});
    const updates = events(hub).page(cursor).events;
    const refreshes = updates.flatMap(event => effectsOf(event).invalidate).filter(change => change.tool === "checklist_get");
    expect(refreshes.map(change => change.where)).toEqual(done === undefined ? [] : [bot]);
    if (refreshes.length) {
      expect(updates.find(event => event.type === "checklist.changed")?.data).toMatchObject({ by: "lead", done, total: 4 });
      cached = await get();
    }
  };
  await close(edited);
  clock.ms++;
  await close(report, 0);
  expect(cached.items[2]?.text).toBe("Verify: Report");
  await close(restore, 1);
  expect(cached.items.map(item => item.state)).toEqual(["done", "todo", "todo", "doing"]);
  await close(open("Unrelated"));
  expect(read(hub.db, bot)).toEqual(list);
});

test("only a proved recovery frees a slot for a new obligation, without rewriting stored items", async () => {
  const { hub, clock, open, get } = fixture();
  const records = new LeadRecords(hub.db);
  const id = open("Restore");
  const order = records.workstreamGet(id)!;
  apply(hub.db, bot, { items: [
    ...Array.from({ length: 49 }, (_, index) => ({ text: `Check ${index}` })),
    { text: "Restore", state: "doing", link: { workstreamId: id } },
  ] }, clock.ms);
  const at = new Date(++clock.ms).toISOString();
  const closed = { ...order, state: "done" as const, updatedAt: at, brief: { ...order.brief!, incident: { report: "Offline", retry: "Retry" } } };
  records.workstreamPut(closed);
  const add = () => apply(hub.db, bot, { items: [{ text: "New obligation" }] }, ++clock.ms);
  expect(add).toThrow("51");
  records.workstreamPut({ ...closed, recovery: { at, recovered: "Passed" } });
  expect((await get()).items.filter(item => item.state !== "done")).toHaveLength(49);
  expect(add().changed).toBe(true);
  expect(read(hub.db, bot).items[49]?.state).toBe("doing");
  expect((await get()).items.filter(item => item.state !== "done")).toHaveLength(50);
  expect(add).toThrow("51");
});

test("the existing sweep finds a never-started order behind fifty others and a failed handoff, once across hosts", async () => {
  const { clock, open, task, sweep, restart, flush, sent, approval, requests } = fixture();
  const ask = approval(open("Approved but not started"));
  requests.update(ask.requestId, request => { request.state = "approved"; request.answeredAt = AT; });
  task(open("Handoff"), "failed");
  for (let index = 0; index < 50; index++) task(open(`Busy ${index}`), "queued");
  clock.ms += STALLED_MS;
  expect(sweep()).toHaveLength(0);
  clock.ms++;
  expect(sweep()).toHaveLength(1);
  const second = restart();
  expect(second.sweep()).toHaveLength(1);
  await Promise.all([flush(), second.flush()]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Approved but not started");
  expect(sent[0]).toContain("Handoff");
  clock.ms += STALLED_MS * 10;
  expect(restart().sweep()).toHaveLength(0);
});

test("a failed send and expired queue are not receipts; a new task end, not a brief edit, rearms the reminder", async () => {
  const { hub, clock, open, task, sweep, flush, restart, sent } = fixture();
  const id = open("Verify migration");
  task(id, "failed");
  clock.ms += STALLED_MS + 1;
  expect(sweep()).toHaveLength(1);
  leadWiring(hub).ports.send = async () => { throw new Error("offline"); };
  await flush();
  const second = restart();
  expect(second.sweep()).toHaveLength(1);
  await second.flush();
  expect(sent).toHaveLength(1);
  const request = hub.db.all<{ request: string }>("SELECT request FROM lead_follow_up")[0]!.request;
  expect(request).toStartWith("fleetd-wake:");
  recoveryExpired(hub, request);
  clock.ms++;
  expect(second.sweep()).toHaveLength(1);
  await second.flush();
  const records = new LeadRecords(hub.db);
  records.workstreamPut({ ...records.workstreamGet(id)!, updatedAt: new Date(clock.ms).toISOString() });
  clock.ms += STALLED_MS + 1;
  expect(second.sweep()).toHaveLength(0);
  task(id, "failed");
  expect(second.sweep()).toHaveLength(0);
  clock.ms += STALLED_MS + 1;
  expect(second.sweep()).toHaveLength(1);
});

test("a lead hold, a direct message, an intervening start or a pending decision wins at dispatch", async () => {
  const { hub, clock, open, task, sweep, flush, sent, wakes, approval } = fixture();
  const id = open("Review");
  clock.ms += STALLED_MS + 1;
  const hooks = leadWiring(hub).hooks;
  hooks.leadWorking = () => true;
  expect(sweep()).toHaveLength(0);
  hooks.leadWorking = () => false;
  expect(sweep()).toHaveLength(1);
  hooks.usageHold = () => "paused";
  await flush();
  delete hooks.usageHold;
  expect(sweep()).toHaveLength(1);
  const { message } = chat(hub).add(bot, { author: "human", text: "First", held: true });
  await flush();
  chat(hub).release(message);
  expect(sweep()).toHaveLength(0);
  chat(hub).add(bot, { author: "lead", text: "Answered" });
  expect(sweep()).toHaveLength(1);
  wakes.freshIfDue = async () => { task(id, "running"); return false; };
  await flush();
  const other = open("Publish");
  expect(sweep()).toHaveLength(1);
  approval(other);
  await flush();
  expect(sent).toHaveLength(0);
  expect(hub.db.all("SELECT * FROM lead_follow_up")).toHaveLength(0);
});

test("no follow-up on an approval, denial, queued work, CI, an agent question, cancellation, active train, draft or stopped order", () => {
  const { hub, clock, open, task, sweep, approval, requests } = fixture();
  approval(open("Waiting"));
  const denied = approval(open("Denied"));
  requests.update(denied.requestId, request => { request.state = "denied"; });
  task(open("In queue"), "queued");
  task(open("Stopped agent"), "cancelled");
  const ci = task(open("CI"), "done");
  hub.db.conn.run("INSERT INTO ci_waits (task_id, url, created_ms) VALUES (?, ?, ?)", [ci.taskId, "https://github.com/acme/app/pull/7", clock.ms]);
  const ask = task(open("Question"), "done");
  hub.db.conn.run("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, 'one', ?, 'which?')", [ask.taskId, clock.ms]);
  new ChangeRecords(hub.db).create({ changeId: "", branch: "report", createdAt: AT, updatedAt: AT, headSha: "a".repeat(40), prNumber: 8,
    prUrl: "https://github.com/acme/app/pull/8", projectRef: bot, repo: "acme/app", reviews: [], state: "ci", workstreamId: open("Train") });
  workstream(hub, bot, "Draft");
  const stopped = workstream(hub, bot, "Dropped", "stopped");
  apply(hub.db, bot, { items: [{ text: "Unknown owner", state: "doing" }, { text: "Dropped", state: "doing", link: { workstreamId: stopped.workstreamId } }] }, clock.ms);
  clock.ms += STALLED_MS * 10;
  expect(sweep()).toHaveLength(0);
});

test("older closed links are for verification, never ticks; personal edits and changed items stay out", async () => {
  const { hub, clock, task, sweep, flush, sent } = fixture();
  const order = workstream(hub, bot, "Finished", "done");
  const agent = task(order.workstreamId, "done");
  const pr = "https://github.com/acme/app/pull/7";
  new ChangeRecords(hub.db).create({ changeId: "", branch: "report", createdAt: AT, updatedAt: AT, headSha: "a".repeat(40), prNumber: 7,
    prUrl: pr, projectRef: bot, repo: "acme/app", reviews: [], state: "merged", workstreamId: order.workstreamId });
  const link = { workstreamId: order.workstreamId };
  apply(hub.db, bot, { items: [{ text: "Report", link }, { text: "Verify", link: { taskId: agent.taskId } }, { text: "Ship", link: { pr } },
    { text: "Different", link }, { text: "Personal", link }].map(item => ({ ...item, state: "doing" })) }, clock.ms);
  hub.db.conn.run(`UPDATE checklists SET items = json_set(items, '$[4].person', json('{"personId":"casey","name":"Casey"}'))`);
  apply(hub.db, bot, { items: [{ id: 4, text: "Changed" }] }, ++clock.ms);
  clock.ms += STALLED_MS + 1;
  expect(sweep()).toHaveLength(1);
  await flush();
  const notice = sent[0]!.split("Follow up once.")[1]!;
  expect(notice).toContain("Report");
  expect(notice).toContain("Verify");
  expect(notice).toContain("Ship");
  expect(notice).not.toMatch(/Changed|Personal/);
  expect(read(hub.db, bot).items.every(item => item.state === "doing")).toBe(true);
  apply(hub.db, bot, { items: [{ id: 1, state: "done" }] }, ++clock.ms);
  expect(sweep()).toHaveLength(0);
  expect(read(hub.db, bot).items[0]?.state).toBe("done");
});

test("a quiet bot's unlinked doing item after fifty completions survives a missed wake, not a deletion", async () => {
  const { hub, clock, sweep, restart, sent } = fixture();
  apply(hub.db, bot, { items: Array.from({ length: 50 }, () => ({ text: "History", state: "done" })) }, clock.ms);
  apply(hub.db, bot, { items: [{ text: "Verify rollout", state: "doing" }, { text: "Later" }] }, clock.ms);
  clock.ms += STALLED_MS + 1;
  expect(sweep()).toHaveLength(1);
  const resumed = restart();
  expect(resumed.sweep()).toHaveLength(1);
  remove(hub.db, bot, [51], clock.ms);
  await resumed.flush();
  expect(sent).toHaveLength(0);
  expect(read(hub.db, bot).items.at(-1)?.id).toBe(52);
  expect(restart().sweep()).toHaveLength(0);
});

test("an unsent reminder never queues stale text; a direct wake goes alone and the next idle sweep is still due", async () => {
  const { hub, clock, sweep, flush, wakes, sent } = fixture();
  apply(hub.db, bot, { items: [{ text: "Follow through", state: "doing" }] }, clock.ms);
  clock.ms += STALLED_MS + 1;
  const queue = new WriteQueue(hub, {
    isConnected: () => false,
    awaitLive: (_, signal) => new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve())),
    sendWith: async () => { throw new Error("unexpected send"); },
  });
  const ports = leadWiring(hub).ports;
  const send = ports.send;
  ports.send = async (target, text, id) => (await queue.send(target, text, id)).queued;
  sweep().push({ kind: "line", line: "quiet", text: "Keep me" });
  await flush();
  queue.stop();
  expect(wakes.held(bot)).toEqual(["Keep me"]);
  expect(hub.db.all("SELECT * FROM queued_writes")).toHaveLength(0);
  ports.send = send;
  sweep().push({ kind: "line", line: "human", text: "A steer" });
  await flush();
  expect(sent[0]).toContain("A steer");
  expect(sent[0]).not.toContain("Follow up once.");
  clock.ms++;
  expect(sweep()).toHaveLength(1);
  await flush();
  expect(sent[1]).toContain("doing without a link or active owner: Follow through");
  const row = hub.db.all<{ input: string }>("SELECT input FROM lead_run_inputs ORDER BY run_id DESC LIMIT 1")[0]!;
  expect(JSON.parse(row.input)).toEqual({ kind: "background" });
  expect(sweep()).toHaveLength(0);
});

test("an interrupted claim expires, a fresh lead takes the reminder once, and a stop protects earlier unlinked items", async () => {
  const { hub, clock, open, restart } = fixture();
  apply(hub.db, bot, { items: [{ text: "Manual hold", state: "doing" }] }, clock.ms);
  workstream(hub, bot, "Stopped", "stopped");
  const id = open("Never started");
  clock.ms += STALLED_MS + 1;
  hub.db.conn.run("INSERT INTO lead_follow_up VALUES (?, ?, ?, ?, ?)", [bot.machineId, bot.projectId, id, "[null,null,null]", `pending:${clock.ms}:lost`]);
  const resumed = restart();
  expect(resumed.sweep()).toHaveLength(0);
  clock.ms += STALLED_MS + 1;
  expect(resumed.sweep()).toHaveLength(1);
  const starts: string[] = [];
  resumed.wakes.freshIfDue = async (_, first) => { starts.push(first); return true; };
  await resumed.flush();
  expect(starts).toHaveLength(1);
  expect(starts[0]).toContain("Never started");
  expect(starts[0]).not.toContain("Manual hold");
  expect(restart().sweep()).toHaveLength(0);
});
