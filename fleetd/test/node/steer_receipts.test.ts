// A host survives a node restart. A queued send and the tags riding it must survive too, without a second send.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { SessionService } from "../../src/node/sessions/index.ts";
import { Steers } from "../../src/node/sessions/steers.ts";
import type { SteerReceipt } from "../../src/node/sessions/types.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

test("OpenAI prompt dispatch, stopping and an unrelated model input do not confirm a queued steer", () => {
  const receipts: SteerReceipt[] = [];
  const steers = new Steers((r) => receipts.push(r));
  steers.track("devbox", "r1", "S1", true);
  steers.sendNow("r1", "stopped", "tool");
  steers.started("r1", "r1", true);
  steers.seen(["old"]);
  steers.text("old", "m1", "Other reply");
  expect(receipts).toEqual([]);
  steers.ended("r1", false);
  steers.seen(["r1"]);
  expect(receipts.map((r) => r.stage)).toEqual(["failed"]);
  steers.track("devbox", "r2", "S2", true);
  steers.started("r2", "r2", true);
  steers.seen(["r2"]);
  steers.seen(["r2"]);
  steers.text("r2", "m2", "The answer");
  steers.ended("r2", true);
  expect(receipts.slice(1)).toMatchObject([
    { steerId: "S2", stage: "delivered", seenAt: expect.any(String), how: "boundary" },
    { steerId: "S2", stage: "acknowledged", messageId: "m2" },
  ]);
});

test("without Seen only the successful run's own reply counts, not a streamed error or a previous turn", () => {
  const receipts: SteerReceipt[] = [];
  const steers = new Steers((r) => receipts.push(r));
  for (const id of ["error", "success"]) {
    steers.track("devbox", id, "S1", true);
    steers.started(id, id, true);
    steers.text(id, "first", "checking");
    steers.text(id, "last", id);
    expect(receipts.some((r) => r.runId === id)).toBe(false);
    steers.ended(id, id === "success");
  }
  expect(receipts).toMatchObject([
    { runId: "error", stage: "failed" },
    { runId: "success", stage: "delivered" },
    { runId: "success", stage: "acknowledged", messageId: "last", excerpt: "success" },
  ]);
});

test("adoption keeps pending and running steer receipts bound to the same runs, including riders and withdrawal", async () => {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const config = sessionConfig(home.dir);
  let service = await SessionService.start(config);
  const { ok } = hubCalls(() => service);
  const sessionId = "devbox-agent";
  const send = (runId: string, text: string, id: string, riders?: string[]) => ok("send", { sessionId, runId, text, mode: "boundary", steer: { id, riders } });
  const receipts = () => service.store.steerEventsAfter(0).flatMap(({ event: e }) => e.type === "steer" ? [`${e.runId} ${e.steerId} ${e.stage}`] : []);
  const pending = () => service.store.session(sessionId)?.summary.pendingPermission;
  const restart = async () => {
    const pid = service.store.session(sessionId)?.local.pid;
    await service.shutdown();
    service = await SessionService.start(config);
    expect(service.store.session(sessionId)?.local.pid).toBe(pid);
  };
  try {
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
    await ok("launch", { sessionId, projectId: "p1", prompt: "start", runId: "initial", runtimeMode: "approval-required", workspace: { type: "root" } });
    await until("initial turn", () => service.store.session(sessionId)?.summary.latestRun?.status === "completed");
    await send("active", "ask: test", "S1");
    const ask = await until("approval", pending);
    await send("pending", "second", "S3", ["S2"]);
    await send("cancel", "third", "S4");
    expect(receipts()).toEqual(["active S1 delivered"]);
    await restart();
    expect((await send("pending", "second", "S3", ["S2"])).queued).toBe(true);
    expect((await ok("withdraw", { sessionId, runId: "cancel" })).cancelled).toBe(true);
    await ok("answer", { sessionId, requestId: ask.requestId, decision: { behavior: "allow" } });
    await until("pending answer", () => service.store.runs(sessionId).find((r) => r.id === "pending")?.status === "completed");
    await restart();
    expect(receipts()).toEqual([
      "active S1 delivered", "cancel S4 withdrawn", "active S1 acknowledged",
      "pending S2 delivered", "pending S3 delivered", "pending S2 acknowledged", "pending S3 acknowledged",
    ]);
    expect(service.store.newestMessages(sessionId, 20)[0].filter((m) => m.role === "assistant").map((m) => m.runId)).toEqual(["initial", "active", "pending"]);
  } finally {
    await service.stopAll();
    home.done();
  }
}, 30_000);
