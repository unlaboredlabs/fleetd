import { afterEach, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { leads } from "../src/hub/leads/index.ts";
import { Debouncer, WAKE_COALESCE_MS, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { trainDigest } from "../src/hub/train/index.ts";
import { watchMerge } from "../src/hub/train/watch.ts";
import { Kit, PROJECT, REPO } from "./train_kit.ts";

const minute = 60_000;
const name = "test (mobile)";
const run = 123456789;
const job = { id: 44, name, status: "completed", conclusion: "failure", html_url: `https://github.com/${REPO}/actions/runs/${run}/job/44` };
const kits: Kit[] = [];
afterEach(() => {
  for (const kit of kits.splice(0)) kit.done();
});

function lab() {
  const kit = new Kit();
  kits.push(kit);
  kit.gh.required = ["unit"];
  kit.gh.runEvents.push([run, "push"]);
  kit.gh.jobLogs.set(44, "(fail) cart > restores the basket [10ms]");
  kit.gh.runs = () => [job];
  kit.train.records.ensureTrain(REPO, PROJECT, kit.clock.ms);
  const sha = kit.gh.headOf("main")!;
  const boot = (train = kit.train) => {
    const hub = new Hub({ home: kit.dir, listen: { host: "127.0.0.1", port: 0 } }, kit.db, kit.clock);
    hub.area("merge_train", () => ({ train }));
    hub.db.conn.query("INSERT OR IGNORE INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', '', ?)")
      .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify({ ...PROJECT, title: "Storefront", workspaceRoot: "/lab/storefront" }));
    leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead", startedAt: new Date(kit.clock.ms).toISOString(), sessionGeneration: 1 });
    const host = new HubHost(hub);
    Object.assign(kit.host, { wakeLead: host.wakeLead.bind(host) });
    const pending: (() => void)[] = [];
    const wakes = leads(hub).wakes;
    wakes.freshIfDue = async () => false;
    const debouncer = new Debouncer<Trigger>(() => kit.clock.ms, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS, WAKE_COALESCE_MS,
      () => new Promise<void>((resolve) => pending.push(resolve)));
    Object.assign(wakes, { debouncer });
    leadWakes(hub).trigger = (owner, trigger) => {
      expect(owner).toEqual(PROJECT);
      wakes.trigger(owner, trigger);
    };
    const sent: string[] = [];
    const wiring = leadWiring(hub);
    wiring.hooks.trainLines = (owner, since) => trainDigest(hub, owner, since);
    wiring.ports.send = async (_thread, text) => {
      sent.push(text);
      return false;
    };
    const flush = async (...others: Trigger[]) => {
      for (const trigger of others) wakes.trigger(PROJECT, trigger);
      for (const resolve of pending.splice(0)) resolve();
      await Promise.resolve();
      await wakes["flushing"];
    };
    const pass = async (minutes = 1) => {
      kit.clock.ms += minutes * minute;
      await train.step(REPO);
    };
    return { train, pass, pending, sent, flush, wakes, wiring, hub };
  };
  return { kit, sha, ...boot(), restart: () => boot(kit.restarted()) };
}

test("an unchanged red push reaches its own lead once without another push, even across restart and a refused send", async () => {
  const first = lab();
  await first.pass();
  expect(first.train.mainCiNote(REPO)).toBe("`test (mobile)` is red on main, no fix under way");
  await first.pass(14);
  expect(first.pending).toHaveLength(0);
  const next = first.restart();
  await next.pass();
  expect(next.pending).toHaveLength(1);
  next.wiring.ports.send = async () => { throw new Error("refused"); };
  await next.flush();
  const resumed = first.restart();
  await resumed.pass();
  resumed.wiring.hooks.leadWorking = () => true;
  await resumed.pass();
  expect(resumed.pending).toHaveLength(1);
  await resumed.flush({ kind: "line", line: "task_result", text: "Unrelated task finished" });
  expect(resumed.sent).toHaveLength(1);
  expect(resumed.sent[0]!.split(name)).toHaveLength(2);
  for (const fact of [name, REPO, first.sha.slice(0, 7), String(run), "Unrelated task finished"]) expect(resumed.sent[0]).toContain(fact);
  const later = first.restart();
  await later.pass(24 * 60);
  await later.pass();
  expect(later.pending).toHaveLength(0);
  expect(later.wakes.digest(PROJECT)).toContain(name);
  expect(later.wakes.digest({ ...PROJECT, projectId: "other" })).not.toContain(name);
  expect(first.kit.gh.failedReruns).toEqual([]);
  expect(first.kit.host.orders).toEqual([]);
});

test("green cancels a held advisory, and a later regression gets its own full window and one wake", async () => {
  const { kit, pass, pending, flush, sent, wakes } = lab();
  await pass();
  await pass(15);
  expect(pending).toHaveLength(1);
  kit.gh.runs = () => [{ ...job, conclusion: "success" }];
  await pass();
  await flush();
  expect(sent).toHaveLength(0);
  expect(wakes.digest(PROJECT)).not.toContain(name);
  kit.gh.runs = () => [job];
  await pass();
  await pass(14);
  expect(pending).toHaveLength(0);
  await pass();
  await flush();
  expect(sent).toHaveLength(1);
  kit.gh.runs = () => [{ ...job, conclusion: "success" }];
  await pass();
  kit.gh.runs = () => [job];
  await pass();
  await pass(15);
  await flush();
  expect(sent).toHaveLength(2);
});

test("an offline lead's other work queues without a stale red if green wins before reconnect", async () => {
  const { kit, pass, wiring, flush, sent } = lab();
  await pass();
  await pass(15);
  wiring.ports.isOnline = () => false;
  await flush({ kind: "line", line: "task_result", text: "Other work" });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Other work");
  expect(sent[0]).not.toContain(name);
  kit.gh.runs = () => [{ ...job, conclusion: "success" }];
  wiring.ports.isOnline = () => true;
  await pass();
  await flush();
  expect(sent).toHaveLength(1);
});

test("an advisory alone stays due rather than queuing, and a matching writer can take it before delivery", async () => {
  const { kit, pass, wiring, hub, pending, flush, sent, wakes } = lab();
  const queue = new WriteQueue(hub, {
    isConnected: () => false,
    awaitLive: (_machine, signal) => new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve())),
    sendWith: async () => { throw new Error("unexpected send"); },
  });
  const send = wiring.ports.send;
  wiring.ports.send = async (target, text, id) => (await queue.send(target, text, id)).queued;
  await pass();
  await pass(15);
  await flush();
  queue.stop();
  expect(kit.db.all("SELECT * FROM queued_writes")).toHaveLength(0);
  wiring.ports.send = send;
  await pass();
  expect(pending).toHaveLength(1);
  kit.host.underWay.push({ taskId: "T4", workstreamId: "W1", text: `Investigate run ${run}` });
  await flush();
  expect(sent).toHaveLength(0);
  expect(wakes.digest(PROJECT)).not.toContain(name);
  kit.host.underWay[0]!.text = "Working on something unrelated";
  await pass();
  await flush();
  expect(sent).toHaveLength(1);
});

test("a matching PR, durable fix or explicit stop suppresses the warning to the lead; a missing order does not", async () => {
  const { kit, sha, pass, pending, train, hub } = lab();
  kit.pr(1, "repair", { "file.txt": "fix" }, { title: "Fix restores the basket", draft: true });
  await pass();
  await pass(15);
  expect(pending).toHaveLength(0);
  kit.gh.pulls.get(1)!.state = "closed";
  const host = new HubHost(hub);
  kit.host.workstream = (id) => host.workstream(id);
  const { records } = leads(hub);
  const { workstream } = records.workstreamCreate({
    projectRef: PROJECT, title: name, text: `Fix ${name}`, channel: "train", by: "hub:train", at: new Date(kit.clock.ms).toISOString(),
  });
  train.records.putFixOrder(REPO, name, sha, workstream.workstreamId, kit.clock.ms);
  await pass();
  expect(pending).toHaveLength(0);
  records.workstreamPut({ ...workstream, state: "stopped" });
  await pass();
  expect(pending).toHaveLength(0);
  kit.db.conn.run("DELETE FROM workstreams");
  await pass();
  expect(pending).toHaveLength(1);
});

test("a missing lead is not started or counted as notified, and a pending wake lost to a restart is offered again", async () => {
  const { kit, pass, pending, restart } = lab();
  kit.db.conn.run("DELETE FROM leads");
  await pass();
  await pass(15);
  expect(pending).toHaveLength(0);
  const next = restart();
  await next.pass();
  expect(next.pending).toHaveLength(1);
  const last = restart();
  await last.pass();
  await last.flush();
  expect(last.sent).toHaveLength(1);
  await last.pass();
  expect(last.pending).toHaveLength(0);
});

test("a refused rerun followed by a refused order retries just the order", async () => {
  const { kit, sha, pass, train } = lab();
  watchMerge(train, REPO, "main", sha, `https://github.com/${REPO}/pull/1`);
  let attempts = 0;
  train.github.rerunFailedJobs = async () => { attempts++; throw new Error("rerun refused"); };
  const open = kit.host.openOrder.bind(kit.host);
  kit.host.openOrder = async () => { throw new Error("intake unavailable"); };
  await pass(6);
  kit.host.openOrder = open;
  await pass();
  expect(attempts).toBe(1);
  expect(kit.host.orders).toHaveLength(1);
  expect(train.records.watches(REPO)).toHaveLength(0);
});

test("only a confirmed push qualifies, with a separate persistence window for a changed check or revision", async () => {
  const { kit, pass, pending } = lab();
  kit.gh.runEvents.push([12, "workflow_dispatch"], [13, "schedule"], [14, "pull_request"]);
  kit.gh.runs = () => [
    ...[12, 13, 14, 15].map((id) => ({ ...job, id, name: `other ${id}`, html_url: `https://github.com/${REPO}/actions/runs/${id}/job/${id}` })),
    { ...job, conclusion: "cancelled" },
  ];
  await pass();
  await pass(20);
  kit.gh.runs = () => [job];
  await pass();
  kit.commitMain({ "next.txt": "new head" });
  await pass(15);
  kit.gh.runs = () => [{ ...job, name: "other test" }];
  await pass(15);
  expect(pending).toHaveLength(0);
  await pass(15);
  expect(pending).toHaveLength(1);
  expect(kit.host.eventsOf("ci.main")).toHaveLength(1);
});

test("a watch's flaky job stays excluded after the watch ends, without masking another check", async () => {
  const { kit, train, sha, pass, restart } = lab();
  kit.gh.runs = () => [job, { ...job, id: 45, name: "other check" }];
  await pass();
  train.mainRed.flaky(REPO, sha, job);
  train.records.endWatch(REPO, sha);
  const next = restart();
  await next.pass(15);
  await next.flush();
  expect(next.sent).toHaveLength(1);
  expect(next.sent[0]).toContain("other check");
  expect(next.sent[0]).not.toContain(name);
});

test("a refused post-merge order stays retryable after settle, without another rerun or a parallel advisory", async () => {
  const { kit, sha, pass, restart } = lab();
  watchMerge(kit.train, REPO, "main", sha, `https://github.com/${REPO}/pull/1`);
  await pass();
  expect(kit.gh.failedReruns).toEqual([run]);
  const open = kit.host.openOrder.bind(kit.host);
  kit.host.openOrder = async () => { throw new Error("intake unavailable"); };
  await pass(16);
  expect(kit.train.records.watches(REPO)).toHaveLength(1);
  kit.host.openOrder = open;
  const next = restart();
  await next.pass();
  await next.pass(16);
  expect(kit.host.orders).toHaveLength(1);
  expect(kit.gh.failedReruns).toEqual([run]);
  expect(next.pending).toHaveLength(0);
  expect(next.train.records.watches(REPO)).toHaveLength(0);
});

test("a passing check on newer main supersedes a refused order for the old commit", async () => {
  const { kit, sha, train, pass } = lab();
  watchMerge(train, REPO, "main", sha, `https://github.com/${REPO}/pull/1`);
  const open = kit.host.openOrder.bind(kit.host);
  kit.host.openOrder = async () => { throw new Error("intake unavailable"); };
  await pass();
  await pass(16);
  expect(train.records.watches(REPO)).toHaveLength(1);
  kit.commitMain({ "fixed.txt": "fix" });
  kit.gh.runs = (ref) => ref === sha ? [job] : [{ ...job, id: 54, conclusion: "success" }];
  kit.host.openOrder = open;
  await pass();
  expect(train.mainCi(REPO)?.state).toBe("green");
  expect(kit.host.orders).toHaveLength(0);
  expect(train.records.watches(REPO)).toHaveLength(0);
});

test("retrying a refused fallback order after restart never repeats a refused bisect probe", async () => {
  const { kit, sha, train, pass, restart } = lab();
  watchMerge(train, REPO, "main", sha, `https://github.com/${REPO}/pull/1`, true);
  const mid = "a".repeat(40);
  const green = "b".repeat(40);
  kit.gh.runs = (ref) => ref === mid
    ? [{ ...job, conclusion: "cancelled", id: 43, html_url: `https://github.com/${REPO}/actions/runs/123456788/job/43` }]
    : ref === green ? [{ ...job, id: 42, conclusion: "success" }] : [job];
  let probes = 0;
  train.github.recentCommits = async () => [sha, mid, green];
  train.github.rerunJob = async () => { if (++probes === 1) throw new Error("probe refused"); };
  const open = kit.host.openOrder.bind(kit.host);
  kit.host.openOrder = async () => { throw new Error("intake unavailable"); };
  await pass();
  await pass(16);
  expect(probes).toBe(1);
  kit.host.openOrder = open;
  const next = restart();
  next.train.github.recentCommits = train.github.recentCommits;
  next.train.github.rerunJob = train.github.rerunJob;
  await next.pass();
  expect(probes).toBe(1);
  expect(kit.host.orders).toHaveLength(1);
  expect(kit.gh.failedReruns).toEqual([run]);
});

test("a wake queued despite an online machine delivers unrelated work without a healed advisory", async () => {
  const { kit, hub, pass, wiring, flush } = lab();
  let ready = false;
  const connected = Promise.withResolvers<void>();
  const sent: string[] = [];
  const writer = {
    isConnected: () => ready,
    awaitLive: () => connected.promise,
    sendWith: async (_target: unknown, text: string) => { sent.push(text); return {}; },
  };
  const queue = new WriteQueue(hub, writer);
  wiring.ports.isOnline = () => true;
  wiring.ports.send = async (target, text, id) => (await queue.send(target, text, id)).queued;
  await pass();
  await pass(15);
  await flush({ kind: "line", line: "task_result", text: "Other work" });
  expect(kit.db.all("SELECT sent_ms FROM queued_writes")).toEqual([{ sent_ms: null }]);
  expect(kit.db.all("SELECT notified_request FROM train_main_red")).toEqual([{ notified_request: null }]);
  kit.gh.runs = () => [{ ...job, conclusion: "success" }];
  await pass();
  queue.stop();
  connected.resolve();
  ready = true;
  const resumed = new WriteQueue(hub, writer);
  await resumed["flush"](PROJECT.machineId);
  resumed.stop();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Other work");
  expect(sent[0]).not.toContain(name);
});
