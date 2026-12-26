// The session service over a session host (test/node/fake-host.ts, the Rust `session-host`'s socket protocol):
// prompt receipts, permissions and re-adoption after a node restart.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { RETRY_LINE } from "../../src/hub/leads/cut_off.ts";
import { HostedDown } from "../../src/node/place/hosted.ts";
import * as places from "../../src/node/place/index.ts";
import { processPlace } from "../../src/node/place/process.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import * as util from "../../src/node/util.ts";
import type { NodeFrame } from "../../src/node/wire.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const frames: NodeFrame[] = [];
let service: SessionService;
const config = () => sessionConfig(home.dir);
const { call, ok } = hubCalls(() => service);
// Each launch starts a host process (sh, then bun), and a run goes through it: a loaded machine (CI, or a busy devbox)
// takes longer than bun's 5 s default.
setDefaultTimeout(30_000);
const summary = (id: string) => service.store.session(id)?.summary;

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start(config());
  service.attach((f) => frames.push(f));
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("subscribe", { caughtUp: true });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a stalled project read leaves runner checks and steers to a live agent free to finish", async () => {
  const sessionId = "devbox-slow-read";
  await ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, runId: "initial", prompt: "hello" });
  await until("the initial run", () => summary(sessionId)?.latestRun?.status === "completed");
  const started = Promise.withResolvers<void>();
  const disk = Promise.withResolvers<string>();
  const files: { readFile(path: string, encoding: "utf8"): Promise<string> } = fs;
  const read = spyOn(files, "readFile").mockImplementationOnce(() => {
    started.resolve();
    return disk.promise;
  });
  try {
    const file = ok("read_file", { projectId: "p1", path: ".git/HEAD" });
    expect(await Promise.race([started.promise, file])).toBeUndefined();
    expect((await ok("runner_info")).kind).toBe("runner_info");
    await ok("send", { sessionId, runId: "steer", text: "hello again", steer: { id: "slow", riders: [] } });
    await until("steer receipt", () => frames.some(frame => frame.t === "machine_event" && (frame.event as { steerId?: string }).steerId === "slow"));
    disk.resolve("read after the steer");
    expect(await file).toEqual({ kind: "file", contents: "read after the steer" });
  } finally {
    disk.resolve("");
    read.mockRestore();
    await ok("stop", { sessionId });
  }
});

test("runner checks and a steer finish while a chat file piece and a checkout config are stalled", async () => {
  const sessionId = "devbox-bulk-read";
  await ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, runId: "initial", prompt: "hello" });
  await until("the initial run", () => summary(sessionId)?.latestRun?.status === "completed");
  const checkout = join(home.dir, "code", "team", "demo");
  await fs.mkdir(join(checkout, ".git"), { recursive: true });
  const path = join(repo, "proof.csv");
  await fs.writeFile(path, "a,b\n1,2\n");
  const pieceStarted = Promise.withResolvers<void>();
  const configStarted = Promise.withResolvers<void>();
  const disk = Promise.withResolvers<void>();
  const realPath = await fs.realpath(path);
  const { open, readFile } = fs;
  const openFile = spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] !== realPath) return handle;
    const file: { read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> } = handle;
    const read = file.read.bind(file);
    spyOn(file, "read").mockImplementation(async (buffer, offset, length, position) => {
      if (position === 4) {
        pieceStarted.resolve();
        await disk.promise;
      }
      return read(buffer, offset, length, position);
    });
    return handle;
  });
  const base = spyOn(util, "homeDir").mockReturnValueOnce(home.dir);
  const files: { readFile(path: string, encoding: "utf8"): Promise<string> } = fs;
  const configRead = spyOn(files, "readFile").mockImplementation(async (name, encoding) => {
    if (name !== join(checkout, ".git", "config")) return readFile(name, encoding);
    configStarted.resolve();
    await disk.promise;
    return '[remote "origin"]\nurl = demo';
  });
  try {
    const scan = ok("repo_scan");
    const image = ok("read_image", { sessionId, path, file: true, offset: 4 });
    expect(await Promise.race([pieceStarted.promise, image])).toBeUndefined();
    expect(await Promise.race([configStarted.promise, scan])).toBeUndefined();
    expect((await ok("runner_info")).kind).toBe("runner_info");
    await ok("send", { sessionId, runId: "steer", text: "hello again", steer: { id: "bulk", riders: [] } });
    await until("steer receipt", () => frames.some(frame => frame.t === "machine_event" && (frame.event as { steerId?: string }).steerId === "bulk"));
    disk.resolve();
    expect((await image).dataB64).toBe(Buffer.from("1,2\n").toString("base64"));
    expect(await scan).toMatchObject({ cloneRoot: join(home.dir, "code"), repos: [{ path: checkout, remote: "demo" }] });
  } finally {
    disk.resolve();
    configRead.mockRestore();
    base.mockRestore();
    openFile.mockRestore();
    await fs.unlink(path);
    await ok("stop", { sessionId });
  }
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
  await ok("launch", { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, runId: "r3", prompt: "ask: may I" });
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

test("a session an older node ran for the benchmark that is gone is read and carries on as an ordinary one", async () => {
  const sessionId = "devbox-old-bench";
  await ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, runId: "first", prompt: "hello" });
  await until("the first turn", () => summary(sessionId)?.latestRun?.status === "completed");
  const bench = { generation: "g1", task: { taskId: "T1", attempt: 2 }, ready: true };
  const row = service.store.session(sessionId)!;
  row.local.bench = bench;
  service.store.commit(row, [], false);
  await service.shutdown();
  service = await SessionService.start(config());
  service.attach((frame) => frames.push(frame));
  await ok("subscribe", { caughtUp: true });
  expect(service.store.session(sessionId)?.local.bench).toEqual(bench);
  await ok("send", { sessionId, runId: "second", text: "carry on" });
  await until("the second turn", () => summary(sessionId)?.latestRun?.id === "second" && summary(sessionId)?.latestRun?.status === "completed");
  expect(summary(sessionId)?.latestAssistantTail).toBe("ok: carry on");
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

for (const { failures, update, role = "lead" } of [
  { failures: 1, update: "Routine update" },
  { failures: 2, role: "assistant" },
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
