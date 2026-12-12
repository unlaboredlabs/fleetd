// A person's work runs on their own plan; when the plan hits its usage limit mid-turn, the node goes on on the
// workspace's key where the hub allowed it (SessionLaunch.keyFallback), and the summary says so for Usage. The stand-in
// claude (fake-host.ts `plan-limit:`) fails at the limit while it runs on a token without a key. Antigravity's, and a
// bot's own key winning, are in sessions_antigravity.test.ts.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { KEY_FALLBACK_NOTE, keyFallbackPrompt } from "../../src/shared/key_fallback.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./session-kit.ts";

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

test("a refused lead model fails instead of retrying the same turn on the profile default", async () => {
  const model = "claude-sonnet-5-5";
  await launch("s-exact", "p1", { role: "lead", profile: "custom", model, prompt: "refuse-model: hi" });
  const run = await ended("s-exact");
  expect(run.status).toBe("failed");
  expect(run.failure?.model).toBe(model);
  expect(summary("s-exact")?.model).toBe(model);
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
});

test("without the hub's leave, the limit ends the turn on the plan", async () => {
  await launch("s-stays", "p1", {});
  const run = await ended("s-stays");
  expect(run.status).toBe("failed");
  expect(run.failure?.class).toBe("usage_limit");
  expect(summary("s-stays")?.keyFallback).toBeUndefined();
  expect(envOf("s-stays").CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-alice");
});

test("Antigravity's and codex's new conversation on the key opens with the note, the brief, then the message under way", () => {
  expect(keyFallbackPrompt("the brief", "fix the test")).toBe(`${KEY_FALLBACK_NOTE}\n\n---\n\nthe brief\n\n---\n\nfix the test`);
  // The brief's own turn: once.
  expect(keyFallbackPrompt("the brief", "the brief")).toBe(`${KEY_FALLBACK_NOTE}\n\n---\n\nthe brief`);
});
