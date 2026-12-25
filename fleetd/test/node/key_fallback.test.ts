// A person's work runs on their own plan; when the plan hits its usage limit mid-turn, the node goes on on the
// workspace's key where the hub allowed it (SessionLaunch.keyFallback), and the summary says so for Usage. The stand-in
// claude (fake-host.ts `plan-limit:`) fails at the limit while it runs on a token without a key. Antigravity's, and a
// bot's own key winning, are in sessions_antigravity.test.ts.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import type { SpanWire } from "../../src/node/runner/host/spans.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until, untilTruthy } from "./session-kit.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const nodeHome = join(home.dir, "node");
const repo = join(home.dir, "repo");
const boxKey = loadOrCreateBoxKey(nodeHome);
const sealed = sealer(boxKey);
let service: SessionService;
const { ok } = hubCalls(() => service);
const alice = { kind: "person", personId: "p_aaaaaaaa" };
const summary = (id: string) => service.store.session(id)?.summary;
const envOf = (id: string) => JSON.parse(readFileSync(join(nodeHome, "hosts", id, "env.json"), "utf8")) as Record<string, string>;
const launch = (sessionId: string, projectId: string, more: Record<string, unknown>) =>
  ok("launch", { sessionId, projectId, runtimeMode: "full-access", workspace: { type: "root" }, prompt: "plan-limit: build it", runId: `r-${sessionId}`, claudeAccount: alice, ...more });
const ended = (id: string) => until(`${id}'s run`, () => (summary(id)?.latestRun?.status !== "running" && summary(id)?.latestRun?.status !== "starting" ? summary(id)?.latestRun : undefined));
/** What each of the session's runs ran on, as its span says it to the hub. */
const paid = (id: string, runs: number) =>
  untilTruthy(`${id}'s spans`, async () => {
    const spans = (await service.store.spansAfter(0, 1_000)).map(([, s]) => s as SpanWire).filter((s) => s.sessionId === id && s.kind === "run");
    return spans.length >= runs ? spans.map((s) => s.extra?.paid) : undefined;
  });

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start({ ...sessionConfig(home.dir), boxKey });
  await ok("claude_account_secret", { account: alice, set: { sealed: sealed("tok-alice") } });
  await ok("claude_account_secret", { account: { kind: "hub" }, set: { sealed: sealed("sk-ant-api03-workspace") } });
  await ok("project_upsert", { projectId: "p1", title: "p1", workspaceRoot: repo });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a turn on a person's plan that hits its limit goes on on the workspace's key, and says so", async () => {
  await launch("s-falls", "p1", { keyFallback: true });
  const run = await ended("s-falls");
  expect(run.status).toBe("completed");
  const s = summary("s-falls")!;
  expect(s.keyFallback).toMatchObject({ provider: "claude", personId: "p_aaaaaaaa" });
  // The same session goes on, on the key, from then on.
  const env = envOf("s-falls");
  expect([env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN ?? ""]).toEqual(["sk-ant-api03-workspace", ""]);
  expect(service.store.session("s-falls")?.local.claudeAccount).toEqual({ kind: "hub" });
  // Each try's span says what that try ran on, for Usage.
  expect(await paid("s-falls", 2)).toEqual(["plan", "key"]);
});

test("a run on the machine's own Claude sign-in doesn't say what it ran on: what that bills isn't known", async () => {
  await launch("s-machine", "p1", { prompt: "hi", claudeAccount: undefined });
  await ended("s-machine");
  expect(await paid("s-machine", 1)).toEqual([undefined]);
});

test("without the hub's leave, the limit ends the turn on the plan", async () => {
  await launch("s-stays", "p1", {});
  const run = await ended("s-stays");
  expect(run.status).toBe("failed");
  expect(run.failure?.class).toBe("usage_limit");
  expect(summary("s-stays")?.keyFallback).toBeUndefined();
  expect(envOf("s-stays").CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-alice");
});
