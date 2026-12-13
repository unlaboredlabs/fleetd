// The session service over a session host (test/node/fake-host.ts, the Rust `session-host`'s socket protocol):
// projects, launches in the root and a worktree, the machine and thread streams, a permission asked and answered,
// a stop that removes its worktree, and a session re-adopted from its host after the node restarted.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toThreadSummary } from "../../src/hub/executor/shell_mapper.ts";
import { RETRY_LINE } from "../../src/hub/leads/cut_off.ts";
import { HostedDown } from "../../src/node/place/hosted.ts";
import * as places from "../../src/node/place/index.ts";
import { processPlace } from "../../src/node/place/process.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import type { NodeFrame } from "../../src/node/wire.ts";
import { tempHome } from "../helpers.ts";
import { hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const frames: NodeFrame[] = [];
let service: SessionService;
// How far the node's clock is ahead of the real one: a test moves it past a Monitor's time rather than wait that out.
let skew = 0;

const config = () => sessionConfig(home.dir, { now: () => Date.now() + skew });

const git = (...args: string[]) => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const { call, ok } = hubCalls(() => service);
// Each launch starts a host process (sh, then bun), and a run goes through it: a loaded machine (CI, or a busy devbox)
// takes longer than bun's 5 s default.
setDefaultTimeout(30_000);
const summary = (id: string) => service.store.session(id)?.summary;

beforeAll(async () => {
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  service = await SessionService.start(config());
  service.attach((f) => frames.push(f));
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a bot is upserted and a subscribe gets a snapshot, then live summaries", async () => {
  expect(await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo })).toEqual({ kind: "done" });
  await ok("subscribe", { caughtUp: true });
  const snapshot = frames.find((f) => f.t === "machine_event" && (f.event as { type: string }).type === "snapshot") as Record<string, any>;
  expect(snapshot.event.projects.map((p: { projectId: string }) => p.projectId)).toEqual(["p1"]);
  expect(frames.some((f) => (f.event as { type?: string })?.type === "caught_up")).toBe(true);
  const missing = await call("project_upsert", { projectId: "p2", title: "x", workspaceRoot: join(home.dir, "nope") });
  expect(missing.result).toMatchObject({ err: { code: "invalid" } });
});

test("a launch runs its first message through the host, and the thread streams it to a follower", async () => {
  const launched = await ok("launch", {
    sessionId: "s1",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "root" },
    prompt: "hello there",
    runId: "r1",
    role: "lead",
  });
  expect(launched.kind).toBe("launched");
  await until("the run to complete", () => summary("s1")?.latestRun?.status === "completed");
  expect(summary("s1")).toMatchObject({ status: "idle", latestAssistantTail: "ok: hello there", model: "claude-opus-5-5", effort: "high" });
  // A retried launch gets the session the first one made.
  expect((await ok("launch", { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "x", runId: "r9" })).summary.sessionId).toBe("s1");
  frames.length = 0;
  await ok("follow", { sessionId: "s1" });
  const snap = frames.find((f) => f.t === "thread_event") as Record<string, any>;
  expect(snap.event.type).toBe("snapshot");
  expect(snap.event.messages.map((m: { text: string }) => m.text)).toEqual(["hello there", "ok: hello there"]);
  await ok("send", { sessionId: "s1", runId: "r2", text: "again" });
  await until("the second run", () => summary("s1")?.latestRun?.id === "r2" && summary("s1")?.latestRun?.status === "completed");
  // A retry can carry newer instructions, but the node already recorded this run with the old text.
  expect(await ok("send", { sessionId: "s1", runId: "r2", text: "changed after the link dropped" })).toMatchObject({ kind: "sent", differentText: true });
  expect(service.store.message("s1", "r2")?.text).toBe("again");
  const streamed = frames.filter((f) => f.t === "thread_event").map((f) => (f.event as { type: string }).type);
  expect(streamed).toContain("message");
  expect(streamed).toContain("run");
});

test("a fresh worker handoff reports receipts for the first prompt and its riders once", async () => {
  const launch = {
    sessionId: "fresh-worker", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, role: "worker",
    prompt: "handoff and pending messages", runId: "fresh-run", steer: { id: "S2", riders: ["S1"] },
  };
  await ok("launch", launch);
  await until("the handoff to complete", () => summary("fresh-worker")?.latestRun?.status === "completed");
  await ok("launch", launch);
  const receipts = frames.flatMap((f) => {
    if (f.t !== "machine_event") return [];
    const e = f.event as { type: string; sessionId: string; runId: string; steerId: string; stage: string } | undefined;
    return e?.type === "steer" && e.sessionId === "fresh-worker" ? [[e.runId, e.steerId, e.stage]] : [];
  });
  expect(receipts).toEqual([
    ["fresh-run", "S1", "delivered"], ["fresh-run", "S2", "delivered"],
    ["fresh-run", "S1", "acknowledged"], ["fresh-run", "S2", "acknowledged"],
  ]);
});

test("a prompt under full access is answered by the node; one under approval waits for the hub's answer", async () => {
  await ok("send", { sessionId: "s1", runId: "r3", text: "ask: may I" });
  await until("the auto-answered run", () => summary("s1")?.latestRun?.id === "r3" && summary("s1")?.latestRun?.status === "completed");
  expect(service.store.item("s1", "perm-req-r3")).toMatchObject({ status: "completed", kind: { decision: { behavior: "allow" } } });
  await ok("launch", {
    sessionId: "s3",
    projectId: "p1",
    runtimeMode: "approval-required",
    workspace: { type: "root" },
    prompt: "ask: may I",
    runId: "a1",
  });
  const pending = await until("the prompt", () => summary("s3")?.pendingPermission);
  expect(summary("s3")?.status).toBe("waiting");
  // A message behind the waiting run is queued; one withdrawn before claude takes it in never runs.
  expect((await ok("send", { sessionId: "s3", runId: "a2", text: "behind" })).queued).toBe(true);
  expect((await ok("send", { sessionId: "s3", runId: "a3", text: "withdrawn" })).queued).toBe(true);
  expect(await ok("withdraw", { sessionId: "s3", runId: "a3" })).toEqual({ kind: "withdrawn", cancelled: true });
  expect(await ok("withdraw", { sessionId: "s3", runId: "a1" })).toEqual({ kind: "withdrawn", cancelled: false });
  const wrong = await call("answer", { sessionId: "s3", requestId: "nope", decision: { behavior: "allow" } });
  expect(wrong.result).toMatchObject({ err: { code: "not_found" } });
  await ok("answer", { sessionId: "s3", requestId: pending.requestId, decision: { behavior: "allow" } });
  await until("the answered run and the one behind it", () => summary("s3")?.latestRun?.id === "a2" && summary("s3")?.latestRun?.status === "completed");
  expect(service.store.runs("s3").find((r) => r.id === "a3")).toMatchObject({ status: "interrupted" });
  expect(service.store.item("s3", `perm-${pending.requestId}`)?.status).toBe("completed");
  expect(summary("s3")?.pendingPermission).toBeUndefined();
});

test("a writer works in a worktree of its own, and its stop removes it once nothing would be lost", async () => {
  const launched = await ok("launch", {
    sessionId: "s2",
    projectId: "p1",
    runtimeMode: "full-access",
    workspace: { type: "worktree", baseRef: "main", branch: "fleetd/t1" },
    prompt: "write it",
    runId: "w1",
    role: "worker",
  });
  const path = launched.summary.worktreePath as string;
  expect(launched.summary.branch).toBe("fleetd/t1");
  expect(launched.base).toMatchObject({ ref: "main", error: { kind: "no_remote" } });
  expect(existsSync(path)).toBe(true);
  await until("the writer's run", () => summary("s2")?.latestRun?.status === "completed");
  expect((await ok("changes", { sessionId: "s2" })).paths).toEqual([]);
  await ok("stop", { sessionId: "s2", removeWorktree: true });
  expect(existsSync(path)).toBe(false);
  expect(summary("s2")?.worktreePath).toBeUndefined();
});

test("a run that failed on the network is retried by the node under a fresh uuid, and completes as the same run", async () => {
  await ok("send", { sessionId: "s1", runId: "r6", text: "flaky: once" });
  await until("the retried run", () => summary("s1")?.latestRun?.id === "r6" && summary("s1")?.latestRun?.status === "completed");
  expect(service.store.item("s1", "node-retry-r6-1")).toMatchObject({ kind: { type: "node_retry", attempt: 1, of: 3, reason: { class: "network" } } });
  expect(service.store.runs("s1").filter((r) => r.id === "r6")).toHaveLength(1);
});

/** T4888 and T4830 on 2026-11-22: a check already done made each one's Monitor end within a second, while the agent
 * wrote its last answer. The turn ended with the notice still queued in claude, the task's end closed claude as its
 * own turn for the notice began, and nothing woke the agent again. */

test("a session whose host ran on through a node restart is re-adopted and keeps going", async () => {
  const pid = service.store.session("s1")?.local.pid;
  await service.shutdown();
  service = await SessionService.start(config());
  service.attach((f) => frames.push(f));
  expect(service.store.session("s1")?.local.pid).toBe(pid);
  await ok("send", { sessionId: "s1", runId: "r4", text: "after the restart" });
  await until("the run after the restart", () => summary("s1")?.latestRun?.id === "r4" && summary("s1")?.latestRun?.status === "completed");
  // Nothing was applied twice: each run's message is stored once.
  const [messages] = service.store.newestMessages("s1", 50);
  expect(messages.filter((m) => m.text === "ok: hello there")).toHaveLength(1);
});

test("an acknowledged stop still separates the next turn after node adoption", async () => {
  const sessionId = "devbox-stop";
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("launch", {
    sessionId, projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" },
    prompt: "ask: stop on adoption", runId: "first", role: "lead", leadGroup: "ada",
  });
  await until("the first turn", () => summary(sessionId)?.pendingPermission);
  expect(service.store.session(sessionId)?.local.leadGroups).toEqual([["first", "ada"]]);
  expect(await ok("send", { sessionId, runId: "second", text: "fresh", mode: "now", leadGroup: "bo" })).toMatchObject({ sendNow: "stopped" });
  const pid = service.store.session(sessionId)?.local.pid;
  await service.shutdown();
  service = await SessionService.start(config());
  service.attach((f) => frames.push(f));
  expect(service.store.session(sessionId)?.local.pid).toBe(pid);
  await until("the second turn", () => summary(sessionId)?.activeRunId === "second" && summary(sessionId)?.latestRun?.status === "running");
  expect(service.store.runs(sessionId)[0]).toMatchObject({ supersededBy: "second", supersededByStop: true });
  expect(service.store.session(sessionId)?.local.stoppedFor).toBeUndefined();
  expect(service.store.session(sessionId)?.local.leadGroups).toEqual([["second", "bo"]]);
  await ok("stop", { sessionId });
});

for (const relay of [false, true, "upgrade"]) test(`an adopted legacy Codex host separates a boundary send in both directions (relay: ${relay})`, async () => {
  const sessionId = `devbox-legacy-${relay}`;
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("launch", {
    sessionId, projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" },
    prompt: relay ? "ask: direct" : "ask: routine", runId: "first", role: "lead", ...(relay === true ? { leadGroup: "ada" } : {}),
  });
  await until("the routine turn", () => summary(sessionId)?.pendingPermission);
  const row = service.store.session(sessionId)!;
  row.summary.model = "gpt-6.3-astra";
  service.store.commit(row, [], false);
  const pid = service.store.session(sessionId)?.local.pid;
  await service.shutdown();
  service = await SessionService.start(config());
  service.attach(frame => frames.push(frame));
  expect(service.store.session(sessionId)?.local.pid).toBe(pid);
  await ok("send", { sessionId, runId: "next", text: "echo send mode", mode: "boundary", ...(relay ? {} : { leadGroup: "ada" }) });
  await ok("answer", { sessionId, requestId: summary(sessionId)!.pendingPermission!.requestId, decision: { behavior: "allow" } });
  await until("the direct turn", () => summary(sessionId)?.latestRun?.status === "completed");
  expect(summary(sessionId)?.latestAssistantTail).toBe("ok: plain");
  await ok("stop", { sessionId });
});

test("an adopted legacy Claude host receives incompatible plain sends separately across restart", async () => {
  const sessionId = "devbox-legacy-claude";
  const restart = async () => {
    const pid = service.store.session(sessionId)?.local.pid;
    await service.shutdown();
    service = await SessionService.start(config());
    service.attach(frame => frames.push(frame));
    expect(service.store.session(sessionId)?.local.pid).toBe(pid);
  };
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("launch", {
    sessionId, projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" },
    prompt: "ask: routine", runId: "first", role: "lead",
  });
  await until("the routine turn", () => summary(sessionId)?.pendingPermission);
  await restart();
  const direct = { sessionId, runId: "direct", text: "New request", leadGroup: "ada" };
  await ok("send", { sessionId, runId: "routine", text: "Update" });
  await ok("send", direct);
  await ok("send", { sessionId, runId: "withdraw", text: "Cancel me", leadGroup: "bo" });
  await restart();
  expect(await ok("send", direct)).toMatchObject({ queued: true });
  expect(await ok("withdraw", { sessionId, runId: "withdraw" })).toMatchObject({ cancelled: true });
  await ok("answer", { sessionId, requestId: summary(sessionId)!.pendingPermission!.requestId, decision: { behavior: "allow" } });
  await until("both separate turns", () => service.store.runs(sessionId).filter(run => run.status === "completed").length === 3);
  const [messages] = service.store.newestMessages(sessionId, 20);
  expect(messages.filter(message => message.role === "assistant").map(message => message.text).sort()).toEqual(["ok: New request", "ok: Update", "ok: ask: routine"]);
  expect(service.store.runs(sessionId).filter(run => run.startedAt).map(run => run.id)).toEqual(["first", "direct", "routine"]);
  await ok("stop", { sessionId });
});

for (const cause of ["watchdog", "host exit"]) test(`legacy Claude keeps never-handed requests separate after ${cause}`, async () => {
  const sessionId = `devbox-legacy-${cause.replace(" ", "-")}`;
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("launch", {
    sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" },
    prompt: "hang: routine", runId: "first", role: "lead",
  });
  await until("the first turn", () => summary(sessionId)?.latestRun?.status === "running");
  const pid = service.store.session(sessionId)!.local.pid!;
  await ok("send", { sessionId, runId: "person", text: "Direct request", leadGroup: "ada" });
  expect(service.store.session(sessionId)?.local.legacyWaiting?.ids).toEqual(["person"]);
  if (cause === "watchdog") await ok("interrupt", { sessionId, runId: "first", reason: "interrupted through fleetd" });
  else process.kill(pid, "SIGTERM");
  await until("the held request to settle", () => !summary(sessionId)?.activeRunId);
  await ok("send", { sessionId, runId: "recovery", text: "Routine update" });
  await until("the routine update", () => summary(sessionId)?.latestRun?.status === "completed");
  const [messages] = service.store.newestMessages(sessionId, 20);
  expect(messages.filter(message => message.role === "assistant").map(message => [message.runId, message.text]).sort()).toEqual([
    ["person", "ok: Direct request"], ["recovery", "ok: Routine update"],
  ]);
  expect(service.store.runs(sessionId).map(run => run.carriedRunIds)).toEqual([[], [], []]);
  expect(service.store.session(sessionId)?.local.pid === pid).toBe(cause === "watchdog");
  await ok("stop", { sessionId });
});

for (const { failures, update, role = "lead" } of [
  { failures: 0 },
  { failures: 1, update: "Routine update" },
  { failures: 2 },
  { failures: 2, role: "assistant" },
  { failures: 3, update: RETRY_LINE },
]) test(`legacy Claude delivers real inputs once across ${failures} replacement sandbox failures (${role})`, async () => {
  const sessionId = `devbox-legacy-replace-${role}-${failures}`;
  let starts = 0;
  const place = spyOn(places, "pick").mockReturnValue({
    ...processPlace,
    async start(launch) {
      if (++starts > 1 && starts <= failures + 1) throw new HostedDown("provider unavailable");
      return processPlace.start(launch);
    },
  });
  try {
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    await ok("launch", {
      sessionId, projectId: "p1", runtimeMode: role === "assistant" ? "approval-required" : "full-access", workspace: { type: "root" },
      prompt: "hang: routine", runId: "routine", role, place: "boat",
    });
    await until("the routine turn", () => summary(sessionId)?.latestRun?.status === "running");
    await ok("send", { sessionId, runId: "cancel", text: "Withdraw this", leadGroup: "bo" });
    const direct = { sessionId, runId: "person", text: "Direct request", leadGroup: "ada" };
    await ok("send", direct);
    if (!failures) await ok("withdraw", { sessionId, runId: "cancel" });
    process.kill(service.store.session(sessionId)!.local.pid!, "SIGTERM");
    await until("the replacement", () => !summary(sessionId)?.activeRunId);
    let latest = direct.runId;
    for (let attempt = 1; attempt <= failures; attempt++) {
      expect(summary(sessionId)?.latestRun).toMatchObject({ id: latest, status: "failed", failure: { class: "sandbox" } });
      if (attempt === failures) {
        await service.shutdown();
        service = await SessionService.start(config());
        service.attach(frame => frames.push(frame));
        await ok("subscribe", { caughtUp: true });
        expect(await ok("withdraw", { sessionId, runId: "cancel" })).toMatchObject({ cancelled: true });
        expect(service.store.session(sessionId)?.local.leadGroups).toEqual([["person", "ada"]]);
        await ok("send", direct);
        expect(starts).toBe(failures + 1);
      }
      const request = attempt === 1 && update ? { runId: "update", text: update } : { runId: `retry-${attempt}`, text: RETRY_LINE, startRetry: true };
      latest = request.runId;
      await ok("send", { sessionId, ...request });
      await until("the recovery", () => !summary(sessionId)?.activeRunId);
      await ok("send", { sessionId, ...request });
    }
    await ok("send", { sessionId, runId: "late", text: RETRY_LINE, startRetry: true });
    await until("the late reminder", () => !summary(sessionId)?.activeRunId);
    const [messages] = service.store.newestMessages(sessionId, 20);
    expect(messages.filter(message => message.role === "assistant").map(message => [message.runId, message.text]).sort()).toEqual([
      ["person", "ok: Direct request"], ...(update ? [["update", `ok: ${update}`]] : []),
    ]);
    expect(service.store.runs(sessionId).filter(run => run.startedAt).map(run => run.id)).toEqual(["routine", "person", ...(update ? ["update"] : [])]);
    expect(service.store.runs(sessionId).every(run => run.carriedRunIds?.length === 0)).toBe(true);
    expect(summary(sessionId)?.latestRun?.status).toBe("completed");
    expect(starts).toBe(failures + 2);
  } finally {
    place.mockRestore();
    await ok("stop", { sessionId });
  }
});

test("legacy Claude interrupts immediately for Send Now and never releases held sends after Stop", async () => {
  const sessionId = "devbox-legacy-interrupt";
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("launch", {
    sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" },
    prompt: "hang: routine", runId: "first", role: "lead",
  });
  await until("the first turn", () => summary(sessionId)?.latestRun?.status === "running");
  expect(await ok("send", { sessionId, runId: "direct", text: "hang: direct", mode: "now", leadGroup: "ada" })).toMatchObject({ sendNow: "delivering" });
  await until("the direct turn", () => summary(sessionId)?.latestRun?.status === "running");
  await ok("send", { sessionId, runId: "wake", text: "Update" });
  await ok("interrupt", { sessionId });
  await until("stop", () => !summary(sessionId)?.activeRunId);
  expect(service.store.runs(sessionId).map(run => [run.id, run.status, !!run.startedAt])).toEqual([
    ["first", "interrupted", true], ["direct", "interrupted", true], ["wake", "interrupted", false],
  ]);
  await ok("stop", { sessionId });
});

test("a direct message restarts a lead after sandbox startup failed without taking its unsent request", async () => {
  const sessionId = "devbox-restart";
  const at = new Date().toISOString();
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  const old = { id: "old", status: "failed", ordinal: 1, failure: { class: "sandbox", message: "no sandbox", retries: 0 }, endedAt: at } as const;
  service.store.commit({
    summary: { sessionId, projectId: "p1", title: "Lead", status: "failed", latestRun: old, model: "claude-opus-5-5", effort: "high", runtimeMode: "full-access", createdAt: at, updatedAt: at },
    local: { role: "lead", started: false, cwd: repo, workspaceRoot: repo, addDirs: [], configDir: join(home.dir, ".claude"), unsent: ["Earlier request"], unsentRunIds: ["old"] },
  }, [old], false);
  await ok("send", { sessionId, runId: "direct", text: "New request", leadGroup: "ada" });
  await until("the new request", () => summary(sessionId)?.latestRun?.status === "completed");
  expect(summary(sessionId)?.latestAssistantTail).toBe("ok: New request");
  expect(service.store.runs(sessionId).at(-1)?.carriedRunIds).toEqual([]);
  expect(service.store.session(sessionId)?.local).toMatchObject({ started: true, unsent: ["Earlier request"], unsentRunIds: ["old"] });
  await ok("stop", { sessionId });
});

for (const held of [false, true]) test(`total host loss keeps an old queued wake for recovery, not a direct send (node-held: ${held})`, async () => {
  const sessionId = `devbox-recovery-${held}`;
  const at = new Date().toISOString();
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  service.store.commit({
    summary: { sessionId, projectId: "p1", title: "Lead", status: "running", activeRunId: "old", model: "claude-opus-5-5", effort: "high", runtimeMode: "full-access", createdAt: at, updatedAt: at },
    local: {
      role: "lead", started: true, cwd: repo, workspaceRoot: repo, addDirs: [], configDir: join(home.dir, ".claude"),
      ...(held ? { legacyWaiting: { ids: ["direct"], passes: 0 }, leadGroups: [["direct", "ada"]] } : {}),
    },
  }, [
    { id: "old", status: "running", ordinal: 1, startedAt: at },
    { id: "wake", status: "queued", ordinal: 2, carriedRunIds: [] },
    ...(held ? [{ id: "direct", status: "queued" as const, ordinal: 3, carriedRunIds: [] }] : []),
  ], false);
  for (const id of ["old", "wake"]) service.store.putMessage(sessionId, { id, runId: id, text: id, role: "user", createdAt: at });
  if (held) service.store.putMessage(sessionId, { id: "direct", runId: "direct", text: "New request", role: "user", createdAt: at });
  await service.shutdown();
  service = await SessionService.start(config());
  service.attach(frame => frames.push(frame));
  expect(service.store.session(sessionId)?.local.unsent).toEqual(["wake"]);
  if (held) {
    expect(service.store.session(sessionId)?.local.legacyWaiting?.ids).toEqual(["direct"]);
    await ok("subscribe", { caughtUp: true });
  } else await ok("send", { sessionId, runId: "direct", text: "New request", leadGroup: "ada" });
  await until("the independent request", () => summary(sessionId)?.latestRun?.status === "completed");
  expect(summary(sessionId)?.latestAssistantTail).toBe("ok: New request");
  expect(service.store.runs(sessionId).at(-1)?.carriedRunIds).toEqual([]);
  expect(service.store.session(sessionId)?.local.unsentRunIds).toEqual(["wake"]);
  await ok("send", { sessionId, runId: "recovery", text: "Continue" });
  expect(service.store.runs(sessionId).at(-1)?.carriedRunIds).toEqual(["wake"]);
  expect(service.store.session(sessionId)?.local.unsent).toBeUndefined();
  await ok("stop", { sessionId });
});

test("a lead's launch tells the screens, and what its browsers filled is masked in what it reports", async () => {
  const launched: string[] = [];
  const filled: [string, string][] = [];
  service.screens = {
    launched: (thread, role, projectId) => void launched.push(`${thread} ${role} ${projectId}`),
    filledSince: (_thread, known) => (filled.length > known ? [...filled] : undefined),
    holdsScreen: () => false,
  };
  try {
    filled.push(["op://Team/Shop/password", "Sekr3t-Value-99"]);
    await ok("launch", { sessionId: "s-filled", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "typed Sekr3t-Value-99", runId: "rf1", role: "lead" });
    await until("the run to complete", () => summary("s-filled")?.latestRun?.status === "completed");
    expect(launched).toEqual(["s-filled lead p1"]);
    expect(summary("s-filled")?.latestAssistantTail).toBe("ok: typed ***op://Team/Shop/password***");
  } finally {
    service.screens = undefined;
  }
});

test("ANTHROPIC_DEFAULT_HAIKU_MODEL follows the session's own Claude model in env and settings, ignoring stale helperModel", async () => {
  await ok("launch", {
    sessionId: "s-helper",
    projectId: "p1",
    profile: "claude-sonnet-5-5-medium",
    model: "claude-sonnet-5-5",
    effort: "medium",
    helperModel: "gemini-4-neon",
    runtimeMode: "full-access",
    workspace: { type: "root" },
    prompt: "hello",
    runId: "rh1",
    role: "worker",
  });
  await until("the run to complete", () => summary("s-helper")?.latestRun?.status === "completed");
  const spawnedEnv = JSON.parse(readFileSync(join(home.dir, "node", "hosts", "s-helper", "env.json"), "utf8")) as Record<string, string>;
  const settings = JSON.parse(readFileSync(join(home.dir, "node", "sessions", "s-helper", "settings.json"), "utf8")) as { env: Record<string, string> };
  expect(spawnedEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-sonnet-5-5");
  expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-sonnet-5-5");
});

test("a command the agent runs on past its turn is named in its summary till it exits, apart from its Monitors, and the hub's summary carries it", async () => {
  await ok("launch", { sessionId: "s-bg", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "background: run the benchmark", runId: "rb1", role: "worker" });
  await until("the turn that left its command running", () => summary("s-bg")?.latestRun?.id === "rb1" && summary("s-bg")?.latestRun?.status === "completed");
  const until1 = summary("s-bg")?.backgroundUntil;
  expect(until1 !== undefined && Date.parse(until1) > Date.now()).toBe(true);
  expect(summary("s-bg")?.watchingUntil).toBeUndefined();
  const thread = toThreadSummary("devbox", summary("s-bg")!, undefined, new Date().toISOString());
  expect(thread.backgroundUntil).toBe(until1);
  expect(Object.keys(thread)).toContain("backgroundUntil");
  // Its exit comes: nothing of it is left to wake the agent.
  await ok("send", { sessionId: "s-bg", runId: "rb2", text: "background-exit: it finished" });
  await until("the turn after its exit", () => summary("s-bg")?.latestRun?.id === "rb2" && summary("s-bg")?.latestRun?.status === "completed");
  expect(summary("s-bg")?.backgroundUntil).toBeUndefined();
  expect(toThreadSummary("devbox", summary("s-bg")!, undefined, new Date().toISOString()).backgroundUntil).toBeUndefined();
});

test("a command that exits while the turn's last answer is written stays named in its summary till the turn that tells the agent starts", async () => {
  await ok("launch", { sessionId: "s-bg-late", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "background-late: run the benchmark", runId: "rl1", role: "worker" });
  await until("the turn whose command exited as it ended", () => summary("s-bg-late")?.latestRun?.id === "rl1" && summary("s-bg-late")?.latestRun?.status === "completed");
  // Its exit's notice is still to come: the agent will be woken, so it isn't waiting on nothing.
  const pending = summary("s-bg-late")?.backgroundUntil;
  expect(pending !== undefined && Date.parse(pending) > Date.now()).toBe(true);
  expect(toThreadSummary("devbox", summary("s-bg-late")!, undefined, new Date().toISOString()).backgroundUntil).toBe(pending);
  // The next turn takes the notice in: nothing of it is left to wake the agent.
  await ok("send", { sessionId: "s-bg-late", runId: "rl2", text: "go on" });
  await until("the turn that told it", () => summary("s-bg-late")?.latestRun?.id === "rl2" && summary("s-bg-late")?.latestRun?.status === "completed");
  expect(summary("s-bg-late")?.backgroundUntil).toBeUndefined();
});
