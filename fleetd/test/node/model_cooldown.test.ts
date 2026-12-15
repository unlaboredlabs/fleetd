// A model the gateway has cooling down (CLIProxyAPI's "All credentials for model X are cooling down … (retry after
// 96h49m25s)"): from 2026-12-08 a pair of claude-sonnet-5-5 requests every 10 s was turned away so for days. A session
// on a model its profile's setting chose (the approval checker's Sonnet) goes on on the profile's own model, once, and
// flags nothing; one with no other model to go to ends limited at the named reset, never tried again at once.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { SessionService } from "../../src/node/sessions/index.ts";
import { launchCall } from "../../src/hub/executor/launch_call.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

setDefaultTimeout(30_000);
const home = tempHome();
const repo = join(home.dir, "repo");
let service: SessionService;
const { ok } = hubCalls(() => service);
const SONNET = "claude-sonnet-5-5";
const summary = (id: string) => service.store.session(id)?.summary;
const launch = (sessionId: string, more: Record<string, unknown>) =>
  ok("launch", { sessionId, projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "cooled-model: judge it", runId: `r-${sessionId}`, ...more });
const ended = (id: string) => until(`${id}'s run`, () => (summary(id)?.latestRun?.status !== "running" && summary(id)?.latestRun?.status !== "starting" ? summary(id)?.latestRun : undefined));

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start(sessionConfig(home.dir));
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

test("a chip-bound worker cannot fall back to another model on cooldown", async () => {
  const chip = { model: SONNET, effort: "high" } as const;
  const prompt = "cooled-model: check it";
  const profile = `${SONNET}-high`;
  const call = launchCall("devbox", { projectId: "p1", prompt, profile, runtimeMode: "full-access", clientRequestId: "chip" },
    { chip, role: "worker" }, { title: "Check", runner: "claude", rules: { allow: [], deny: [] }, skills: [], prompt, chosen: { ...chip, profile, fast: false } });
  await ok("launch", call);
  const run = await ended(call.sessionId);
  expect(run.status).toBe("failed");
  expect(run.failure).toMatchObject({ class: "usage_limit", model: SONNET });
  expect(summary(call.sessionId)).toMatchObject(chip);
});

test("a lead on a cooled-down model ends limited at the named reset instead of retrying", async () => {
  await launch("s-lead", { role: "lead", profile: "custom", model: SONNET });
  const run = await ended("s-lead");
  expect(run.status).toBe("failed");
  expect(run.failure).toMatchObject({ class: "usage_limit", model: SONNET });
  expect(Date.parse(run.failure!.resetAt!) - Date.now()).toBeGreaterThan(96 * 3600_000);
  expect(summary("s-lead")?.model).toBe(SONNET);
});
