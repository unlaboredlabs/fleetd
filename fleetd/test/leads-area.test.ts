// The leads area (wakes.rs's debouncer tests, lead.rs, workstreams.rs, cut_off.rs).
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { end, notStartedLine, retryWaitMs } from "../src/hub/leads/cut_off.ts";
import { troubleLine, troubleOf } from "../src/shared/sandbox.ts";
import { leads } from "../src/hub/leads/index.ts";
import { Debouncer, LeadWakes, WAKE_COALESCE_MS, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS } from "../src/hub/leads/lead_wakes.ts";
import { start } from "../src/hub/leads/loops.ts";
import { start as startUsage } from "../src/hub/usage/loops.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { work } from "../src/hub/work/index.ts";
import { start as startWork } from "../src/hub/work/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { events } from "../src/hub/store/events.ts";
import { changeRecords } from "../src/hub/train/index.ts";
import { PEOPLE_MERGE_LINE } from "../src/hub/train/digest_lines.ts";
import { setMerges } from "../src/hub/project_lead/store.ts";
import * as repos from "../src/hub/repos/store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import type { Change, HubEvent, ProjectRef } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { quickWakes } from "./quick_wakes.ts";

/** A manual clock whose sleeps resolve as it advances. */
function manual() {
  const clock = { ms: 0, now: () => clock.ms };
  const sleepers: { at: number; resolve: () => void }[] = [];
  const sleep = (ms: number) => new Promise<void>((resolve) => sleepers.push({ at: clock.ms + ms, resolve }));
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const advance = async (secs: number) => {
    const target = clock.ms + secs * 1000;
    for (;;) {
      sleepers.sort((a, b) => a.at - b.at);
      const next = sleepers[0];
      if (!next || next.at > target) break;
      sleepers.shift();
      clock.ms = Math.max(clock.ms, next.at);
      next.resolve();
      await settle();
    }
    clock.ms = target;
    await settle();
  };
  return { clock, sleep, advance, settle };
}

function debouncer() {
  const m = manual();
  const d = new Debouncer<number>(m.clock.now, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS, WAKE_COALESCE_MS, m.sleep);
  const flushes: [string, number[], number][] = [];
  const push = (key: string, item: number, now = false) => d.push(key, item, now, (k, items) => void flushes.push([k, items, m.clock.ms]));
  return { ...m, d, flushes, push };
}

test("coalesces into one flush ten seconds after the last trigger", async () => {
  const { push, advance, flushes } = debouncer();
  push("1", 1);
  await advance(5);
  push("1", 2);
  await advance(9);
  push("1", 3);
  await advance(9);
  expect(flushes).toEqual([]);
  await advance(1);
  expect(flushes).toEqual([["1", [1, 2, 3], 24_000]]);
  await advance(60);
  expect(flushes.length).toBe(1);
});

test("a dropped item leaves its flush, which keeps its time", async () => {
  const { d, push, advance, flushes } = debouncer();
  push("1", 1);
  push("1", 2);
  d.drop("1", (i) => i === 1);
  await advance(10);
  expect(flushes).toEqual([["1", [2], 10_000]]);
});

test("a task's newer turn end or result stands in for its older line, held or pending", async () => {
  const { hub } = testHub();
  const m = manual();
  const wakes = new LeadWakes(hub, m.sleep);
  const turn = (task: string, text: string) => ({ kind: "line" as const, line: "quiet" as const, text, fold: `task:${task}` });
  wakes.trigger(PROJECT, turn("T1", "- T1 ended a turn: first"));
  wakes.trigger(PROJECT, turn("T2", "- T2 ended a turn"));
  wakes.trigger(PROJECT, turn("T1", "- T1 ended a turn: second"));
  wakes.trigger(PROJECT, { kind: "line", line: "quiet", text: "- T1's PR: #3" });
  expect(wakes.held(PROJECT)).toEqual(["- T2 ended a turn", "- T1 ended a turn: second", "- T1's PR: #3"]);
  // Its final result takes its turn's place.
  wakes.trigger(PROJECT, { kind: "line", line: "task_result", text: "- T1 finished", fold: "task:T1" });
  expect(wakes.held(PROJECT)).toEqual(["- T2 ended a turn", "- T1's PR: #3"]);
  hub.shutdown.abort();
});

test("a steady stream flushes sixty seconds after the first trigger, then opens a fresh window", async () => {
  const { push, advance, flushes } = debouncer();
  for (let i = 1; i <= 7; i++) {
    push("1", i);
    await advance(8);
  }
  expect(flushes).toEqual([]);
  push("1", 8);
  await advance(3);
  expect(flushes).toEqual([]);
  await advance(1);
  expect(flushes).toEqual([["1", [1, 2, 3, 4, 5, 6, 7, 8], 60_000]]);
  push("1", 9);
  await advance(9);
  expect(flushes.length).toBe(1);
  await advance(1);
  expect(flushes[1]).toEqual(["1", [9], 70_000]);
});

test("a now item flushes soon with what comes by then, unless the key just flushed", async () => {
  const { push, advance, settle, flushes } = debouncer();
  push("1", 1);
  await advance(3);
  push("1", 2, true);
  await advance(2);
  push("1", 3, true);
  await advance(2);
  push("1", 4);
  await settle();
  expect(flushes).toEqual([]);
  await advance(1);
  expect(flushes).toEqual([["1", [1, 2, 3, 4], 8_000]]);
  await advance(1);
  push("1", 5, true);
  push("1", 6);
  await advance(9);
  expect(flushes.length).toBe(1);
  await advance(1);
  expect(flushes[1]).toEqual(["1", [5, 6], 19_000]);
  push("2", 7, true);
  await advance(5);
  expect(flushes[2]).toEqual(["2", [7], 24_000]);
  await advance(5);
  push("1", 8, true);
  await advance(5);
  expect(flushes[3]).toEqual(["1", [8], 34_000]);
});

test("a joined item rides along and starts no flush", async () => {
  const { d, push, advance, flushes } = debouncer();
  expect(d.join("1", 9)).toBe(9);
  await advance(60);
  expect(flushes).toEqual([]);
  push("1", 1);
  await advance(9);
  expect(d.join("1", 2)).toBeUndefined();
  await advance(1);
  expect(flushes).toEqual([["1", [1, 2], 70_000]]);
});

function withLead() {
  const t = testHub();
  const launches: { machineId: string; prompt: string; system?: string; role: string }[] = [];
  const sends: [string, string][] = [];
  // After the start, which wires the real ports: these stand in for the executor and the queue.
  start(t.hub);
  Object.assign(leadWiring(t.hub).ports, {
    launch: async (machineId: string, input: { prompt: string; systemPrompt?: string }, role: string) => {
      launches.push({ machineId, prompt: input.prompt, ...(input.systemPrompt ? { system: input.systemPrompt } : {}), role });
      return `lead-${launches.length}`;
    },
    send: async (_thread: unknown, message: string, crid: string) => {
      sends.push([message, crid]);
      return false;
    },
  });
  return { ...t, launches, sends };
}

test("lead_start launches once with the lead prompt and digest; a wake reaches it with its event lines", async () => {
  const { hub, clock, launches, sends, done } = withLead();
  quickWakes(hub);
  const tools = new Registry();
  registerAll(tools);
  const ws = workstreams(hub).intake({ projectRef: PROJECT, text: "add dark mode", clientRequestId: "c1", channel: "app", by: "human" });
  expect(ws.workstreamId).toBe("W1");
  // Made before the lead started: its first message lists it, so no wake says it again.
  clock.ms += 1000;
  const out = (await tools.call(hub, caller("operate"), "lead_start", { machineId: "lab-a", projectId: "p1" })) as { output: Record<string, unknown> };
  expect(out.output).toMatchObject({ threadId: "lead-1", state: "starting", sessionGeneration: 0 });
  expect(launches.length).toBe(1);
  expect(launches[0]?.role).toBe("lead");
  expect(launches[0]?.prompt).toContain("# bot Shop (lab-a/p1)");
  expect(launches[0]?.prompt).toContain("- W1 open: add dark mode");
  expect(launches[0]?.system).toContain("## Automations");
  await tools.call(hub, caller("operate"), "lead_start", { machineId: "lab-a", projectId: "p1" });
  expect(launches.length).toBe(1);
  expect(events(hub).page(0).events.filter((e) => e.type === "lead.started").length).toBe(1);
  // A trigger after the lead started wakes it.
  leads(hub).wakes.trigger(PROJECT, { kind: "line", line: "task_result", text: "- T1 finished: dark mode" });
  // The wake's own 10 s wait: a thousandth of it in real time (quickWakes), all of it nightly.
  for (let i = 0; i < 1500 && sends.length === 0; i++) await Bun.sleep(10);
  expect(sends.length).toBe(1);
  expect(sends[0]?.[0]).toContain("- T1 finished: dark mode");
  expect(sends[0]?.[1]).toStartWith("fleetd-wake:lab-a/p1:0:");
  const woken = events(hub).page(0).events.find((e) => e.type === "lead.woken");
  expect(woken).toMatchObject({ summary: "Lead of p1 woken with 1 trigger", data: { triggers: ["task_result"] } });
  done();
}, 30_000);

test("brief_create opens or edits an order; close refuses a closed one", async () => {
  const { hub, done } = withLead();
  const lead = { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" as const } };
  const brief = { doneWhen: ["the toggle works"] };
  const opened = (await leadCalls(hub).handler("brief_create")?.(lead, { op: "brief_create", text: "Dark mode", brief })) as Record<string, unknown>;
  expect(opened).toMatchObject({ workstreamId: "W1", state: "open", next: "Brief set. Spawn its agents with `spawn_agent` for W1." });
  const same = (await leadCalls(hub).handler("brief_create")?.(lead, { op: "brief_create", workstreamId: "W1", brief })) as Record<string, unknown>;
  expect(same.next).toStartWith("Unchanged.");
  const closed = (await leadCalls(hub).handler("close")?.(lead, { op: "close", workstreamId: "W1", why: "shipped" })) as Record<string, unknown>;
  expect(closed).toEqual({ workstreamId: "W1", state: "done", next: "Closed." });
  const again = await Promise.resolve(leadCalls(hub).handler("close")?.(lead, { op: "close", workstreamId: "W1", why: "x" })).catch((e: Error) => e.message);
  expect(again).toBe("W1 is already done.");
  const types = events(hub)
    .page(0)
    .events.filter((e) => e.type.startsWith("workstream."))
    .map((e) => e.type);
  expect(types).toEqual(["workstream.created", "workstream.running", "workstream.done"]);
  done();
});

test("a lead cut off by its node is woken every time; one whose own turn hung, once until a turn completes", () => {
  const leadsList = [{ projectRef: PROJECT, threadId: "lead-1", startedAt: "", sessionGeneration: 0 }];
  const ev = (type: string, data: Record<string, unknown>) => ({ seq: 1, at: "", type, machineId: "lab-a", threadId: "lead-1", summary: "", data }) as HubEvent;
  expect(end(ev("thread.failed", { endCause: "node_restarted" }), leadsList)?.end.kind).toBe("node_lost");
  expect(end(ev("thread.failed", { reason: "stalled", error: { message: "idle 30 min" } }), leadsList)?.end).toMatchObject({ kind: "own" });
  expect(end(ev("thread.interrupted", {}), leadsList)).toBeUndefined();
  expect(end(ev("thread.completed", {}), leadsList)?.end.kind).toBe("completed");
  expect(end({ ...ev("thread.failed", {}), threadId: "other" }, leadsList)).toBeUndefined();
  // Its hosted sandbox didn't come up, so its claude never started: a line for the person, and a start again later.
  const boxless = end(ev("thread.failed", { runId: "r1", endCause: "failed", error: { class: "sandbox", message: "no hosted sandbox came up at fleetd's computers: HTTP 402" } }), leadsList)?.end;
  expect(boxless).toMatchObject({ kind: "not_started", runId: "r1", message: "no hosted sandbox came up at fleetd's computers: HTTP 402" });
  expect(notStartedLine((boxless as { message: string }).message, 1)).toStartWith("The lead couldn't start: no sandbox came up for it at fleetd's computers.");
  // A box that came up but couldn't start it: the node's own sentence, without its wrapper.
  const unreached = end(ev("thread.failed", { runId: "r2", endCause: "failed", error: { class: "sandbox", message: "could not start /opt/claude/.local/bin/claude: a sandbox at fleetd's computers couldn't reach the hub's Claude account at devbox.tail1234.ts.net: it is on a private network. Connect Tailscale in Connections (cwd /srv/p)" } }), leadsList)?.end;
  expect(unreached?.kind).toBe("not_started");
  expect(notStartedLine((unreached as { message: string }).message, 1)).toBe(
    "The lead couldn't start: a sandbox at fleetd's computers couldn't reach the hub's Claude account at devbox.tail1234.ts.net: it is on a private network. Connect Tailscale in Connections. It tries again by itself in about 10 minutes, and your message is kept for it.",
  );
});

test("a lead fleetd's computers' start rate refused is started again in a minute, and its line says so (W8)", () => {
  // The node's words for it (shared/sandbox.ts troubleLine of a `rate` refusal): no clock time, no plan to raise.
  const line = troubleLine(troubleOf("boat", { what: "start", reason: "rate", why: "the limit of fleetd's computers on sandbox starts is reached for now (12 per minute).", until: Date.parse("2026-11-20T19:21:00Z") }));
  expect(line).toBe("fleetd's computers are at their start rate: trying again in a minute");
  expect(notStartedLine(line, 1)).toBe("The lead couldn't start: fleetd's computers are at their start rate: trying again in a minute. It tries again by itself in about a minute, and your message is kept for it.");
  expect(retryWaitMs(1, line)).toBe(90_000);
  expect(retryWaitMs(2, line)).toBe(90_000);
  // Any other refusal keeps the provider's set-aside, doubled.
  expect(retryWaitMs(2, "no hosted sandbox came up at fleetd's computers: HTTP 402")).toBe(20 * 60_000 + 30_000);
});

test("workstream_list and project_set", async () => {
  const { hub, done } = withLead();
  const tools = new Registry();
  registerAll(tools);
  workstreams(hub).intake({ projectRef: PROJECT, text: "one", clientRequestId: "c1", channel: "app", by: "human" });
  workstreams(hub).intake({ projectRef: PROJECT, text: "two", clientRequestId: "c2", channel: "app", by: "human" });
  const listed = (await tools.call(hub, caller("read"), "workstream_list", { machineId: "lab-a", projectId: "p1", limit: 1 })) as { output: any };
  expect(listed.output.workstreams.map((w: { title: string }) => w.title)).toEqual(["two"]);
  expect(listed.output.truncated).toBe(true);
  const set = (await tools.call(hub, caller("operate"), "project_set", { machineId: "lab-a", projectId: "p1", profiles: [] })) as { output: any };
  expect(set.output.profiles.length).toBeGreaterThan(0);
  done();
});

test("the intake area opens an order once per request, announced, and wakes the lead", async () => {
  const { hub, done } = withLead();
  const input = { projectRef: PROJECT, text: "Fix the check `rust` on main", clientRequestId: "train:1", channel: "train" as const, by: "train" };
  const { intake } = await import("../src/hub/leads/workstreams.ts");
  expect(intake(hub).intake(input)).toEqual({ workstreamId: "W1" });
  expect(intake(hub).submit(input)).toEqual({ workstreamId: "W1" });
  expect(events(hub).page(0).events.filter((e) => e.type === "workstream.created").map((e) => e.summary)).toEqual(["New intent W1: Fix the check `rust` on main"]);
  expect(leads(hub).wakes.pending(PROJECT)).toBe(true);
  expect(await intake(hub).close(PROJECT, "W1", "fixed", "train")).toMatchObject({ state: "done" });
  done();
});

test("the intake opens a briefed order for a labelled PR: open with its brief at once, once per request, read by the train as the label's", async () => {
  const { hub, done } = withLead();
  const { intake } = await import("../src/hub/leads/workstreams.ts");
  const { HubHost } = await import("../src/hub/train/hub_host.ts");
  const { labelBrief } = await import("../src/hub/train/label.ts");
  const brief = labelBrief({ title: "Bump bun to 1.4", body: "" }, "https://github.com/acme/storefront/pull/9");
  const host = new HubHost(hub);
  const { workstreamId: id } = await host.openBriefedOrder(PROJECT, "Bump bun to 1.4", "train-label:acme/storefront#9", brief);
  expect(await host.openBriefedOrder(PROJECT, "Bump bun to 1.4", "train-label:acme/storefront#9", brief)).toEqual({ workstreamId: id });
  expect(host.workstream(id)).toEqual({ workstreamId: id, projectRef: PROJECT, hasBrief: true, open: true, fromLabel: true });
  // A lead's own order is never taken for one.
  const own = intake(hub).intake({ projectRef: PROJECT, text: "add dark mode", clientRequestId: "c9", channel: "app", by: "human" }).workstreamId;
  expect(host.workstream(own)?.fromLabel).toBe(false);
  await host.closeOrder(PROJECT, id, "https://github.com/acme/storefront/pull/9 merged");
  expect(host.workstream(id)?.open).toBe(false);
  // The PR reopened: a new order for the same request, open with the brief.
  const { workstreamId: again } = await host.openBriefedOrder(PROJECT, "Bump bun to 1.4", "train-label:acme/storefront#9", brief);
  expect(again).not.toBe(id);
  expect(host.workstream(again)).toMatchObject({ open: true, hasBrief: true, fromLabel: true });
  // A person stops that one (chat/stop.ts writes it so): final for its PR.
  const records = leads(hub).records;
  records.workstreamPut({ ...records.workstreamGet(again)!, state: "stopped" });
  expect(await host.openBriefedOrder(PROJECT, "Bump bun to 1.4", "train-label:acme/storefront#9", brief)).toEqual({ workstreamId: again, stopped: true });
  done();
});

test("with the real ports, a lead start reaches the executor, and autoStart holds with why", async () => {
  const t = testHub();
  start(t.hub);
  const tools = new Registry();
  registerAll(tools);
  const out = (await tools.call(t.hub, caller("operate"), "lead_start", { machineId: "lab-a", projectId: "p1" })) as { error?: { error?: Error } };
  expect(out.error?.error?.message).toBeDefined();
  expect(out.error?.error?.message).not.toContain("not wired");
  const held = await leads(t.hub).autoStart(PROJECT);
  expect(held.kind).toBe("held");
  if (held.kind === "held") expect(held.message).toBe(held.error.message);
  t.done();
});

test("the digest's Merge train section comes from the train: a merged PR shows at the lead's start", async () => {
  const { hub, launches, done } = withLead();
  changeRecords(hub).create({
    changeId: "X1",
    projectRef: PROJECT,
    repo: "acme/shop",
    prNumber: 7,
    prUrl: "https://github.com/acme/shop/pull/7",
    branch: "pr-7",
    workstreamId: "W1",
    headSha: "a".repeat(40),
    state: "merged",
    reviews: [],
    createdAt: "2026-11-08T09:00:00.000Z",
    updatedAt: "2026-11-08T09:30:00.000Z",
  } as unknown as Change);
  await leads(hub).start(PROJECT);
  expect(launches[0]?.prompt).toContain("Merge train");
  expect(launches[0]?.prompt).toContain("- X1 merged: ");
  // Nothing new since: only the standing line that people merge this bot's PRs (its Who merges, You by default).
  expect(leadWiring(hub).hooks.trainLines?.(PROJECT, "2026-11-08T10:00:00.000Z")).toEqual([PEOPLE_MERGE_LINE]);
  done();
});

test("where people merge, the digest says so before the bot's first PR and when its repo's train is another bot's (W845)", async () => {
  const { hub, done } = withLead();
  const lines = () => leadWiring(hub).hooks.trainLines?.(PROJECT, undefined);
  // A bot with no GitHub repo has no PR to merge: no section, so a repo-less bot's every wake doesn't carry the line.
  expect(lines()).toBeUndefined();
  // Its GitHub repo, no train and no PR yet: the lead still reads that a person merges, never that the train does.
  hub.db.conn
    .query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES (?1, ?2, 'github.com/acme/shop', 'main', 0)")
    .run(PROJECT.machineId, PROJECT.projectId);
  repos.ensureOwn(hub.db.conn, PROJECT, "/work/shop");
  expect(lines()).toEqual([PEOPLE_MERGE_LINE]);
  // Its PR on a repo whose train is another bot's (the two share it): the train lists none of its own.
  const other = { machineId: PROJECT.machineId, projectId: "other-bot" };
  changeRecords(hub).create({
    changeId: "X2",
    projectRef: other,
    repo: "acme/shop",
    prNumber: 8,
    prUrl: "https://github.com/acme/shop/pull/8",
    branch: "pr-8",
    workstreamId: "W1",
    headSha: "b".repeat(40),
    state: "ready",
    reviews: [],
    createdAt: "2026-11-08T09:00:00.000Z",
    updatedAt: "2026-11-08T09:30:00.000Z",
  } as unknown as Change);
  changeRecords(hub).create({
    changeId: "X3",
    projectRef: PROJECT,
    repo: "acme/shop",
    prNumber: 9,
    prUrl: "https://github.com/acme/shop/pull/9",
    branch: "pr-9",
    workstreamId: "W1",
    headSha: "c".repeat(40),
    state: "ready",
    reviews: [],
    createdAt: "2026-11-08T09:40:00.000Z",
    updatedAt: "2026-11-08T09:40:00.000Z",
  } as unknown as Change);
  expect(lines()?.[0]).toBe(PEOPLE_MERGE_LINE);
  // A bot whose PRs fleetd merges hears nothing of it.
  setMerges(hub.db.conn, PROJECT, "fleetd");
  expect(lines()?.includes(PEOPLE_MERGE_LINE) ?? false).toBe(false);
  done();
});

test("the digest's usage pause and Elsewhere lines come from the usage and work areas the hub starts", async () => {
  const { hub, clock, done } = testHub();
  start(hub);
  startUsage(hub);
  startWork(hub);
  const digest = (r: ProjectRef) => leads(hub).wakes.digest(r);
  const elsewhere = (r: ProjectRef) => digest(r).split("## Elsewhere\n")[1]?.split("\n## ")[0];

  // No pause on the machine: no usage line.
  await usage(hub).drain();
  expect(digest(PROJECT)).not.toContain("Usage pause on");
  // Two limits on the machine's login trip its breaker: the lead's digest says so.
  for (const [i, thread] of ["w1", "w2"].entries()) {
    events(hub).append({
      at: isoMs(clock.ms + i * 1000),
      type: "thread.usage_limited",
      machineId: PROJECT.machineId,
      threadId: thread,
      summary: "hit the usage limit",
      data: { usageClass: "usage_limit", resumeAt: isoMs(clock.ms + 3_600_000) },
    });
  }
  await usage(hub).drain();
  expect(digest(PROJECT)).toContain(`Usage pause on lab-a: paused until `);
  expect(digest(PROJECT)).toContain("(usage limit on lab-a's login). Its parked agents go on by themselves when it ends.");
  expect(digest({ machineId: "lab-b", projectId: "p1" })).not.toContain("Usage pause on");

  // Work on the project's repo and base elsewhere: a claim by another project's lead, and a push outside fleetd.
  const shop = { repoKey: "github.com/acme/shop", base: "main" };
  const api = { machineId: "lab-a", projectId: "api" };
  const docs = { machineId: "lab-a", projectId: "docs" };
  const w = work(hub);
  w.bindProject(PROJECT, shop);
  w.bindProject(api, shop);
  w.bindProject(docs, { repoKey: "github.com/acme/docs", base: "main" });
  expect(digest(PROJECT)).not.toContain("## Elsewhere");
  const claim = w.claim({ scope: shop, owner: { kind: "lead", keyId: "lab-a/api" }, title: "checkout retries", keys: [], paths: [] });
  w.recordLanding(
    {
      repoKey: shop.repoKey,
      base: "main",
      sha: "abc1234".padEnd(40, "0"),
      at: isoMs(clock.ms - 60_000),
      seenAt: isoMs(clock.ms),
      route: "direct_push",
      subject: "feat: dark mode toggle",
      paths: [],
      claimIds: [],
      authorEmail: "ada@example.com",
    },
    "abc1234",
    api,
  );
  expect(elsewhere(PROJECT)).toBe(
    [
      `- ${claim.claimId} claimed by the lead of lab-a/api: checkout retries`,
      "- abc1234 pushed straight to main, outside fleetd by ada@example.com: feat: dark mode toggle",
    ].join("\n"),
  );
  // Another repo's project sees none of it.
  expect(digest(docs)).not.toContain("## Elsewhere");
  // The followers the starts began stop before the database closes.
  hub.shutdown.abort();
  await new Promise((resolve) => setTimeout(resolve, 10));
  done();
});
