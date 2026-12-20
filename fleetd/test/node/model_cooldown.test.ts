// A model the gateway has cooling down (CLIProxyAPI's "All credentials for model X are cooling down … (retry after
// 96h49m25s)"): from 2026-12-08 a pair of claude-sonnet-5-5 requests every 10 s was turned away so for days. A session
// on a model its profile's setting chose (the approval checker's Sonnet) goes on on the profile's own model, once, and
// flags nothing; one with no other model to go to ends limited at the named reset, never tried again at once.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import * as grokInstall from "../../src/node/runner/grok_install.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./session-kit.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const repo = join(home.dir, "repo");
const boxKey = loadOrCreateBoxKey(join(home.dir, "node"));
let service: SessionService;
const { ok } = hubCalls(() => service);
const SONNET = "claude-sonnet-5-5";
const summary = (id: string) => service.store.session(id)?.summary;
const launch = (sessionId: string, more: Record<string, unknown>) =>
  ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "cooled-model: judge it", runId: `r-${sessionId}`, ...more });
const ended = (id: string) => until(`${id}'s run`, () => (summary(id)?.latestRun?.status !== "running" && summary(id)?.latestRun?.status !== "starting" ? summary(id)?.latestRun : undefined));

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start(sessionConfig(home.dir, { boxKey }));
  await ok("project_upsert", { projectId: "p1", title: "p1", workspaceRoot: repo });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a checker's turn on a cooled-down Sonnet goes on on its profile's own model, once, flagging nothing", async () => {
  await launch("s-checker", { role: "plain", profile: "high", model: SONNET, effort: "medium" });
  const run = await ended("s-checker");
  expect(run.status).toBe("completed");
  const s = summary("s-checker")!;
  expect(s.model).toBe("claude-opus-5-5");
  // A cooldown passes: the profiles keep the model.
  expect(s.modelRefused).toBeUndefined();
});

test("a Grok worker with a model-specific gateway cooldown pauses without a chip instead of switching to Claude", async () => {
  const install = spyOn(grokInstall, "ensure").mockResolvedValue("/bin/true");
  try {
    await ok("xai_key", { set: { sealed: sealer(boxKey)("xai-test") } });
    const model = "grok-4.7";
    await launch("s-grok", { role: "worker", profile: "high", model, effort: "high", modelAccount: { provider: "xai", account: { kind: "hub" } } });
    const run = await ended("s-grok");
    expect(summary("s-grok")?.model).toBe(model);
    expect(run.failure).toMatchObject({ class: "usage_limit", model });
    expect(Date.parse(run.failure!.resetAt!) - Date.now()).toBeGreaterThan(96 * 3600_000);
  } finally {
    install.mockRestore();
  }
});

test("a lead on a cooled-down model ends limited at the named reset instead of retrying", async () => {
  await launch("s-lead", { role: "lead", profile: "custom", model: SONNET });
  const run = await ended("s-lead");
  expect(run.status).toBe("failed");
  expect(run.failure).toMatchObject({ class: "usage_limit", model: SONNET });
  expect(Date.parse(run.failure!.resetAt!) - Date.now()).toBeGreaterThan(96 * 3600_000);
  expect(summary("s-lead")?.model).toBe(SONNET);
});
