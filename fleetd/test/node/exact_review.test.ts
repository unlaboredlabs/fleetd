// An assigned reviewer must fail before seeing the diff when its runner cannot honor the plan.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { refSha } from "../../src/node/worktree/index.ts";
import { geminiRelay } from "../../src/node/runner/host/gemini_relay.ts";
import { AcpDriver, type AcpSpec } from "../../src/node/runner/host/acp.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const now = { ms: 1, at: new Date(1).toISOString() };
const config = (model: string, effort: string) => [
  { id: "model", currentValue: model, options: [{ value: "assigned" }] },
  { id: "thought_level", currentValue: effort, options: [{ value: "high" }] },
];

function start(resume = false) {
  const spec: AcpSpec = { exactReview: true, cwd: "/w", addDirs: [], mcpServers: [], model: "assigned", effort: "high",
    stateFile: "/w/session", approval: false, deny: [], allow: [], ask: [] };
  const driver = new AcpDriver(spec, resume ? "old" : undefined, classify);
  const reply = (id: number, configOptions?: unknown[]) => driver.line(JSON.stringify({ jsonrpc: "2.0", id,
    ...(configOptions ? { result: { sessionId: "s", configOptions } } : { error: { code: -32602, message: "refused" } }),
  }), now)!;
  driver.start();
  driver.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "1" } } }), now);
  driver.send("r1", "review the diff", "plain", now);
  return reply;
}

for (const resume of [false, true]) {
  test(`exact review refuses an unoffered model, missing effort or ignored option on ${resume ? "resume" : "launch"}`, () => {
    for (const options of [[], [{ id: "model", currentValue: "other" }], [{ id: "model", currentValue: "assigned" }]]) {
      const out = start(resume)(2, options);
      expect(out.replies).toEqual([]);
      expect(out.events).toContainEqual(expect.objectContaining({ RunEnded: expect.objectContaining({ outcome: { Failed: expect.anything() } }) }));
    }
    for (const ignored of [undefined, config("assigned", "low")]) {
      const reply = start(resume);
      expect(reply(2, config("assigned", "low")).replies).toMatchObject([{ method: "session/set_config_option" }]);
      const out = reply(3, ignored);
      expect(out.replies).toEqual([]);
      expect(out.close).toBe(true);
    }
  });
}

test("exact review confirms both options after switching model, before starting the turn", () => {
  const reply = start();
  expect(reply(2, config("other", "high")).replies).toMatchObject([{ params: { configId: "model", value: "assigned" } }]);
  expect(reply(3, config("assigned", "low")).replies).toMatchObject([{ params: { configId: "thought_level", value: "high" } }]);
  expect(reply(4, config("assigned", "high")).replies).toMatchObject([{ method: "session/prompt" }]);
});

test("a refused review fails on the requested model instead of retrying the profile default", async () => {
  const home = tempHome();
  const service = await SessionService.start(sessionConfig(home.dir));
  try {
    const { ok } = hubCalls(() => service);
    const root = join(home.dir, "repo");
    gitRepo(root);
    const workspace = { type: "detached", baseRef: "main", pr: "https://github.com/acme/shop/pull/42", head: await refSha(root, "HEAD") };
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: root });
    const request = { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", workspace, prompt: "refuse-model: review",
      runId: "r1", role: "worker", profile: "high", model: "claude-sonnet-5-5", effort: "high", exactReview: true };
    const started = ok("launch", request);
    await expect(ok("launch", { ...request, workspace: { ...workspace, head: "c".repeat(40) } })).rejects.toThrow("assignment");
    await started;
    const summary = () => service.store.session("s1")?.summary;
    await until("the review to end", () => ["failed", "completed"].includes(summary()?.latestRun?.status ?? ""));
    expect(summary()).toMatchObject({ model: request.model, effort: request.effort, latestRun: { status: "failed" } });
    await expect(ok("launch", { ...request, effort: "low" })).rejects.toThrow("assignment");
    await expect(ok("launch", { ...request, workspace: { ...workspace, head: "a".repeat(40) } })).rejects.toThrow("assignment");
  } finally { await service.stopAll(); home.done(); }
});


test("an exact review refuses a missing detached head rather than reading the base", async () => {
  const home = tempHome();
  const service = await SessionService.start(sessionConfig(home.dir));
  try {
    const { ok } = hubCalls(() => service);
    const root = join(home.dir, "repo");
    gitRepo(root);
    await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: root });
    const request = { sessionId: "s1", projectId: "p1", runtimeMode: "full-access", prompt: "review", runId: "r1", role: "worker",
      profile: "high", model: "claude-opus-5-5", effort: "high", exactReview: true };
    const workspace = { type: "detached", baseRef: "main", pr: "https://github.com/acme/shop/pull/42", head: "b".repeat(40) };
    await expect(ok("launch", { ...request, workspace })).rejects.toThrow("assigned head");
    await expect(ok("launch", { ...request, workspace: { type: "root" } })).rejects.toThrow("assigned head");
    expect(service.store.session("s1")).toBeUndefined();
  } finally { await service.stopAll(); home.done(); }
});

test("a review relay refuses the nearest effort when only another level is served", async () => {
  const spec: AcpSpec = { exactReview: true, cwd: "/w", addDirs: [], mcpServers: [], model: "assigned", effort: "high",
    stateFile: "/w/session", approval: false, authMethod: "gemini-api-key", deny: [], allow: [], ask: [] };
  const env = { GOOGLE_GEMINI_BASE_URL: "https://example.invalid", GEMINI_API_KEY: "fixture" };
  const list = async () => Response.json({ models: [{ name: "models/assigned-low" }] });
  await expect(geminiRelay(spec, env, list).then(relay => relay?.stop())).rejects.toThrow("assigned review effort");
  expect(env.GOOGLE_GEMINI_BASE_URL).toBe("https://example.invalid");
});
