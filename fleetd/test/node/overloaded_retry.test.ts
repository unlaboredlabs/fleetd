// B1 of the Nov 26 sweep: Claude overloaded, then back. The lead showed "retrying…" for 17 minutes, and a message sent
// once Claude was back got no reply until Stop, because the node's retry waited out its delay (1, 4, then 15 min)
// whatever came meanwhile. Here claude (test/node/fake-host.ts) asks a stand-in endpoint that answers 529, then
// recovers: a new message sends the waiting retry at once, and both turns complete without waiting out the delay.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { hubCalls, sessionConfig, until as waitFor } from "./session-kit.ts";

setDefaultTimeout(30_000);
const home = tempHome();
let overloaded = true;
let asked = 0;
const endpoint = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => {
    asked++;
    return overloaded ? new Response('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', { status: 529 }) : Response.json({ ok: true });
  },
});
let service: SessionService;

// A wait no test sits through: only a message cuts it short.
const WAIT_MS = 120_000;
const config = () => sessionConfig(home.dir, { retryScheduleMs: [WAIT_MS, WAIT_MS, WAIT_MS] });

const { ok } = hubCalls(() => service);
const until = <T>(what: string, fn: () => T | undefined, ms = 10_000) => waitFor(what, fn, ms);
const run = (id: string) => service.store.runs("s1").find((r) => r.id === id);

beforeAll(async () => {
  const repo = join(home.dir, "repo");
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "-C", repo, "init", "-q", "-b", "main"]);
  Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
  writeFileSync(join(home.dir, "claude.env"), `ANTHROPIC_BASE_URL=http://127.0.0.1:${endpoint.port}\n`);
  service = await SessionService.start(config());
  service.attach(() => {});
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
});

afterAll(async () => {
  await service.stopAll();
  endpoint.stop(true);
  home.done();
});

test("a message sent while a turn waits out an Overloaded retry sends the retry at once, and both turns complete", async () => {
  await ok("launch", { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hello", runId: "r1" });
  // Claude gave up on the 529s: the node keeps the turn and says when it goes again.
  const retry = await until("the node's retry", () => service.store.item("s1", "node-retry-r1-1"));
  expect(retry.kind).toMatchObject({ type: "node_retry", attempt: 1, delayMs: WAIT_MS, reason: { class: "overloaded" } });
  const retryAt = Date.parse((retry.kind as { retryAt: string }).retryAt);
  expect(retryAt - Date.parse(retry.completedAt!)).toBe(WAIT_MS);
  expect(run("r1")?.status).toBe("running");

  // Claude is back; the person writes again, well before the retry's time.
  overloaded = false;
  const before = asked;
  await ok("send", { sessionId: "s1", runId: "r2", text: "are you there?" });
  await until("both turns", () => run("r1")?.status === "completed" && run("r2")?.status === "completed");
  expect(Date.now()).toBeLessThan(retryAt);
  // The retry went first, then the message, each one call.
  expect(asked - before).toBe(2);
  expect(service.store.message("s1", "msg-r2")?.text).toBe("ok: are you there?");
});
