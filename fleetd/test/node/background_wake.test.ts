// 2026-12-05: writers ended turns on "I'll push when the check passes" with the check running in claude's background
// (Bash run_in_background) and no Monitor on it. claude wakes itself when such a command exits, as for a Monitor, but
// the node counted only Monitors as something to wait for: it closed the idle claude, the command died with it, and
// nothing woke the agent. A background command still running at the turn's end now keeps its agent as a Monitor does.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SessionService, type SessionConfig } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";

const until = async <T>(what: string, fn: () => T | undefined | false, ms = 10_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const got = fn();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

const home = tempHome();
const repo = join(home.dir, "repo");
let service: SessionService;
let n = 0;
// How far the node's clock runs ahead of the wall's: past a background command's deadline without waiting for it.
let skew = 0;
const ok = async (op: string, args: Record<string, unknown> = {}) => {
  const reply = await service.handle({ id: `c${++n}`, call: { op, ...args } as never });
  if (!("ok" in reply.result)) throw new Error(JSON.stringify(reply.result));
  return reply.result.ok as Record<string, unknown>;
};
const session = (id: string) => service.store.session(id);
const launch = (id: string, prompt: string) =>
  ok("launch", { sessionId: id, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt, runId: `${id}-r1` });
const turnEnded = (id: string) => until("the turn", () => session(id)?.summary.latestRun?.id === `${id}-r1` && session(id)?.summary.latestRun?.status === "completed");

beforeAll(async () => {
  mkdirSync(repo);
  spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  const config: SessionConfig = {
    home: join(home.dir, "node"),
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
    claudeBin: "/bin/true",
    fleetd: [join(import.meta.dir, "fake-host.sh")],
    retryScheduleMs: [50, 50, 50],
    now: () => Date.now() + skew,
    // An idle claude is closed after a second: well before the background command exits.
    idleReapMs: 1_000,
  };
  service = await SessionService.start(config);
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("an agent that ends its turn on a background command, with no Monitor, is woken when the command exits", async () => {
  await launch("bg", "background-ms=3000: run the check in the background");
  await turnEnded("bg");
  const ended = structuredClone(session("bg")!);
  // The task ends with that turn: the hub has the node close its claude unless it may still go on by itself.
  expect(await ok("stop", { sessionId: "bg", idle: true })).toEqual({ kind: "done" });
  // Before the fix the idle reaper (or the task's end) closed its claude first: the command died with it, unwoken.
  const outcome = await until("the agent's wake or its close", () =>
    service.store.runs("bg").some((r) => r.id === "woke-bg-r1" && r.status === "completed") ? "woken" : session("bg")?.local.pid === undefined && "closed",
  );
  expect(outcome).toBe("woken");
  expect(service.store.message("bg", "msg-woke-bg-r1")?.text).toBe("ok: the check passed");
  expect(session("bg")?.local.pid).toBe(ended.local.pid);
  // The node held its claude for it as for a Monitor. The hub was told of no wait: one may never end (a dev server
  // it shares), and the task's end is told and its messages delivered as before.
  expect(ended.local.monitors).toMatchObject([{ id: "bg-bg-r1", description: "check", command: true }]);
  expect(ended.summary.watching).toBeUndefined();
  expect(ended.summary.watchingUntil).toBeUndefined();
  // Woken, it waits on nothing any more.
  expect(session("bg")?.local.monitors).toBeUndefined();
  expect(session("bg")?.summary.watching).toBeUndefined();
  expect(session("bg")?.summary.watchingUntil).toBeUndefined();
  // Its wait over, the idle claude is closed as any other.
  await until("the reaper to close it", () => session("bg")?.local.pid === undefined || undefined);
}, 20_000);

test("an agent that ends its turn with nothing running is closed when idle, as before", async () => {
  await launch("plain", "hello there");
  await turnEnded("plain");
  expect(session("plain")?.local.monitors).toBeUndefined();
  expect(session("plain")?.summary.watching).toBeUndefined();
  expect(session("plain")?.summary.watchingUntil).toBeUndefined();
  await until("the reaper to close it", () => session("plain")?.local.pid === undefined || undefined);
}, 20_000);

test("a command still running at its deadline (a dev server it shares) lets its claude close, with nothing said lost", async () => {
  await launch("srv", "background-ms=600000: start the dev server in the background");
  await turnEnded("srv");
  expect(session("srv")?.local.monitors).toMatchObject([{ id: "bg-srv-r1", command: true }]);
  await Bun.sleep(1_500);
  expect(session("srv")?.local.pid).toBeDefined();
  // Past its 30 minutes (and the grace): the idle reaper closes it, and no turn tells the agent its command was lost.
  skew = 32 * 60_000;
  try {
    await until("the reaper to close it", () => session("srv")?.local.pid === undefined || undefined);
    await Bun.sleep(300);
    expect(service.store.runs("srv").map((r) => r.id)).toEqual(["srv-r1"]);
    expect(session("srv")?.local.monitors).toBeUndefined();
  } finally {
    skew = 0;
  }
}, 20_000);
