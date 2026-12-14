// Legacy per-bot profiles and Settings > AI use the same automatic handoff, even during a turn.
import { afterEach, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { switches } from "../src/hub/projects/models.ts";
import { mirror, send, sendHeld } from "../src/hub/chat/flow.ts";
import { ExecutorError, executors } from "../src/hub/executor/index.ts";
import { put } from "../src/hub/intake/attachments.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { bindInput, leadOrigin } from "../src/hub/leads/inputs.ts";
import { nodeTurn } from "./lead-input.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { WriteError, writeQueue } from "../src/hub/queue/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { chat } from "../src/hub/chat/index.ts";
import { accounts } from "../src/hub/claude_accounts/tools.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { signedInAgain } from "../src/hub/leads/signed_in.ts";
import { link } from "../src/hub/link/server.ts";
import { ModelAccountStore, providerFor } from "../src/hub/model_accounts/index.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { statusRows } from "../src/hub/status/index.ts";
import { events, type NewEvent } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { wireUsage } from "../src/hub/usage/loops.ts";
import { resumedEvent, UsageState } from "../src/hub/usage/state.ts";
import { usage } from "../src/hub/usage/wire.ts";
import type { AiPicksGetOutput, ProfilesListOutput, ProjectSetOutput } from "../src/shared/contracts.ts";
import { CAP_CODEX } from "../src/shared/node_link.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { project } from "./work-kit.ts";

const PERSON = caller("admin", true, { personId: "p_ada", name: "Ada" });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

let threads = 0;

/** A hub with tools to call and a fake launch: the profiles its leads were launched on. */
function hubWithTools() {
  const t = testHub();
  cleanups.push(t.done, () => writeQueue(t.hub).stop());
  start(t.hub);
  t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'owner', 0)");
  switches(t.hub).set("claude-sonnet-5-5", true);
  switches(t.hub).set("gemini-4-neon", true);
  const launched: string[] = [];
  const prompts: string[] = [];
  const interrupted: string[] = [];
  Object.assign(leadWiring(t.hub).ports, {
    launch: async (_machineId: string, input: { profile: string; prompt: string }) => {
      launched.push(input.profile);
      prompts.push(input.prompt);
      return `lead-${++threads}`;
    },
    send: async () => false,
    retire: async (thread: { threadId: string }) => void interrupted.push(thread.threadId),
    interrupt: async (thread: { threadId: string }) => void interrupted.push(thread.threadId),
  });
  // A fake node never ends the turn it stops: the restart waits only a moment for it.
  leads(t.hub).settleMs = 10;
  const tools = new Registry();
  registerAll(tools);
  const call = async <T>(tool: string, input: unknown, who = PERSON): Promise<T> => {
    const out = await tools.call(t.hub, who, tool, input);
    if ("output" in out) return out.output as T;
    // A call its schema refuses has no ToolError: its message says why.
    throw out.error.kind === "tool" ? out.error.error : new Error(`${out.error.kind}: ${"message" in out.error ? out.error.message : tool}`);
  };
  const s = profiles(t.hub);
  const opus = s.create({ name: "opus", model: "claude-opus-5-5", effort: "max", default: false }, isoMs(t.clock.now()));
  const sonnet = s.create({ name: "sonnet", model: "claude-sonnet-5-5", effort: "high", default: false }, isoMs(t.clock.now()));
  return { ...t, launched, prompts, interrupted, call, opus, sonnet };
}

/** The lead's thread as its node last reported it. */
function threadIs(hub: Hub, status: "idle" | "running" | "failed") {
  const lead = leads(hub).records.leadGet(PROJECT)!;
  const at = isoMs(hub.clock.now());
  store(hub).threadUpsert({
    thread: { machineId: PROJECT.machineId, threadId: lead.threadId, projectId: PROJECT.projectId, title: "lead", status, headline: "", latestMessageTail: "", lastProgressAt: at, stale: false, asOf: at } as never,
  });
  return lead.threadId;
}

const until = async (what: () => boolean) => {
  for (let i = 0; i < 200 && !what(); i++) await Bun.sleep(5);
  expect(what()).toBe(true);
};

const settle = () => Bun.sleep(30);

const view = (t: ReturnType<typeof hubWithTools>) => t.call<ProfilesListOutput>("profiles_list", { projectRef: PROJECT });
const picksView = (t: ReturnType<typeof hubWithTools>) => t.call<AiPicksGetOutput>("ai_picks_get", PROJECT);

test("a bot with its own lead profile starts its lead on it", async () => {
  const t = hubWithTools();
  const out = await t.call<ProjectSetOutput>("project_set", { ...PROJECT, leadProfile: "opus" });
  expect(out.leadProfile).toBe("opus");
  // An older app still reads what the bot allows: every profile, as every model may run.
  expect(out.profiles).toEqual(profiles(t.hub).list().map((p) => p.name));
  expect((await view(t)).leadProfile).toBe("opus");
  await leads(t.hub).start(PROJECT);
  expect(t.launched).toEqual(["opus"]);
  expect(leads(t.hub).records.leadProfileGet(PROJECT)).toBe("opus");
  expect(events(t.hub).page(0).events.find((e) => e.type === "lead.started")?.data).toMatchObject({ profile: "opus" });
  expect(await picksView(t)).not.toHaveProperty("leadRestart");
  // A pick changed under it outside a settings call: legacy apps can tell it differs.
  picks(t.hub).set(PROJECT, "leads", { model: "claude-sonnet-5-5", reasoning: "high" });
  expect((await picksView(t)).leadRestart).toBe(true);
  expect((await view(t)).leadRestart).toBe(true);
});

test("saving a pick retires a busy lead without waiting for thread.completed or Restart", async () => {
  const t = hubWithTools();
  await leads(t.hub).start(PROJECT);
  const old = threadIs(t.hub, "running");
  chat(t.hub).add(PROJECT, { author: "human", text: "is the docs page gone?" });
  chat(t.hub).add(PROJECT, { author: "lead", text: "Yes: it moved to /docs/start." });
  chat(t.hub).add(PROJECT, { author: "human", text: "fix the link" });
  const pick = { model: "claude-sonnet-5-5", reasoning: "high" } as const;
  const saved = await t.call<AiPicksGetOutput>("ai_picks_set", { ...PROJECT, part: "leads", pick });
  expect(saved.bot?.leads).toEqual(pick);
  expect(saved.leadRestarting).toBe(true);
  await until(() => t.interrupted.length > 0);
  expect(t.interrupted).toEqual([old]);
  await until(() => t.launched.length === 2);
  expect(t.launched[1]).toBe("sonnet");
  expect(t.prompts[1]).toMatch(/^Human \([^)]*\): is the docs page gone\?$/m);
  expect(t.prompts[1]).toMatch(/^You \([^)]*\): Yes: it moved to \/docs\/start\.$/m);
  expect(t.prompts[1]).toMatch(/^Human \([^)]*unanswered\): fix the link$/m);
  expect(leads(t.hub).get(PROJECT)!.threadId).not.toBe(old);
  expect(leads(t.hub).records.leadProfileGet(PROJECT)).toBe("sonnet");
  expect((await view(t)).leadRestarting).toBeUndefined();
});

test("a lead whose last turn failed switches to its new profile as an idle one does, never held on the session that fails", async () => {
  // A lead whose every turn fails (its key out of credit) reads stalled, never idle: a switch waiting for it to be idle
  // never reached it, and each next turn ran, and failed, on the old session.
  const t = hubWithTools();
  await leads(t.hub).start(PROJECT);
  const old = threadIs(t.hub, "failed");
  chat(t.hub).add(PROJECT, { author: "human", text: "are you there?" });
  await t.call("project_set", { ...PROJECT, leadProfile: "sonnet" });
  await until(() => t.launched.length === 2);
  expect(t.launched[1]).toBe("sonnet");
  expect(t.interrupted).toEqual([old]);
  expect(t.prompts[1]).toMatch(/^Human \([^)]*\): are you there\?/m);
  expect(leads(t.hub).get(PROJECT)!.threadId).not.toBe(old);
  expect(leads(t.hub).records.leadProfileGet(PROJECT)).toBe("sonnet");
  expect((await view(t)).leadRestarting).toBeUndefined();
});

test("a failed lead's next message starts its new session on the switched profile", async () => {
  // A switch marked and not yet started (its machine away when it was picked): the person's next message takes it.
  const t = hubWithTools();
  await leads(t.hub).start(PROJECT);
  threadIs(t.hub, "failed");
  leads(t.hub).records.leadSwitchSet(PROJECT, true);
  picks(t.hub).set(PROJECT, "leads", { model: "claude-sonnet-5-5", reasoning: "high" });
  expect(leads(t.hub).freshDue(PROJECT)).toBe(true);
  await leads(t.hub).freshIfDue(PROJECT, "hello again");
  expect(t.launched.slice(1)).toEqual(["sonnet"]);
});

test("a lead mid-turn asked to restart has its turn stopped, as Stop does, and starts on its new profile at once", async () => {
  const t = hubWithTools();
  await leads(t.hub).start(PROJECT);
  const threadId = threadIs(t.hub, "running");
  await t.call("project_set", { ...PROJECT, leadProfile: "sonnet", leadRestart: true });
  await until(() => t.launched.length === 2);
  expect(t.interrupted).toEqual([threadId]);
  expect(t.launched[1]).toBe("sonnet");
  const after = await view(t);
  expect([after.leadRestart, after.leadRestarting]).toEqual([undefined, undefined]);
});

test("a restart a launch would refuse (out of usage, moved to the cloud) never stops the turn, and says why", async () => {
  const t = hubWithTools();
  await leads(t.hub).start(PROJECT);
  threadIs(t.hub, "running");
  const hooks = leadWiring(t.hub).hooks;
  hooks.usageGate = () => "the login is out of usage until 14:00";
  await expect(t.call("project_set", { ...PROJECT, leadRestart: true })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("out of usage") });
  await settle();
  expect([t.launched.length, t.interrupted]).toEqual([1, []]);
  // Nothing waits marked either: the apps offer Restart lead again, not "Restarts after its turn".
  expect((await view(t)).leadRestarting).toBeUndefined();
  delete hooks.usageGate;
  hooks.moved = () => "this hub's bots moved to fleetd cloud";
  await expect(t.call("project_set", { ...PROJECT, leadRestart: true })).rejects.toMatchObject({ message: expect.stringContaining("moved to fleetd cloud") });
  await settle();
  expect([t.launched.length, t.interrupted]).toEqual([1, []]);
});


const set = (t: ReturnType<typeof hubWithTools>, model: string) =>
  t.call<AiPicksGetOutput>("ai_picks_set", { ...PROJECT, part: "leads", pick: { model, reasoning: "high" } });

const astra = "gpt-6.3-astra";

async function meteredLead() {
  const fixture = hubWithTools();
  const { hub, clock } = fixture;
  const { machineId } = PROJECT;
  const at = isoMs(clock.now());
  store(hub).machineUpsert({ machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: at });
  leadWiring(hub).ports.isOnline = () => true;
  const held = { sealedOn: [{ machineId, fingerprint: "ab12cd34" }], updatedAt: at };
  accounts(hub).putHubApi(held);
  accounts(hub).putOpenaiKey({ ...held, endpoint: "https://devbox.test/v1" });
  switches(hub).set(astra, true);
  picks(hub).set(PROJECT, "leads", { model: "claude-opus-5-5", reasoning: "max" });
  wireUsage(hub);
  const meter = usage(hub);
  await meter.drain();
  const pause = async (account: string | undefined, first = `${account}-one`, model?: string) => {
    for (const threadId of [first, `${account ?? model}-two`]) {
      if (account) accounts(hub).setThreadAccountKey(machineId, threadId, account);
      events(hub).append({ type: "thread.usage_limited", machineId, threadId, at, summary: "rate limited", data: { usageClass: "rate_limit", proxy: true, model } });
    }
    await meter.drain();
  };
  const select = async (model: string) => {
    await set(fixture, model);
    const release = await chat(hub).sending(PROJECT);
    release();
  };
  const reason = () => statusRows(hub)[0]?.usagePausedReason;
  return { ...fixture, area: leads(hub), meter, pause, select, reason };
}

test("a lead out of credit hands its unanswered request to the other pick without changing settings", async () => {
  const { hub, area, launched, interrupted, prompts, clock } = await meteredLead();
  const preferred = { model: "claude-opus-5-5", reasoning: "high" as const };
  picks(hub).set(PROJECT, "leads", preferred);
  picks(hub).set(PROJECT, "agents", { model: astra, reasoning: "medium" });
  await area.start(PROJECT);
  const old = threadIs(hub, "failed");
  accounts(hub).setThreadAccountKey(PROJECT.machineId, old, "hub");
  chat(hub).add(PROJECT, { author: "human", text: "continue my example" });
  const handedOff = new Promise<void>(resolve => {
    const off = events(hub).subscribe(event => {
      if (event.type !== "lead.started" && !(event.type === "chat.activity" && (event.data as { endsWait?: boolean })?.endsWait)) return;
      off();
      resolve();
    });
  });
  events(hub).append({ type: "thread.failed", ...PROJECT, threadId: old, at: isoMs(clock.now()), summary: "failed",
    data: { runId: "limited", error: { class: "invalid_request", message: "Your credit balance is too low" } } });
  await handedOff;
  expect(interrupted).toEqual([old]);
  expect(launched[1]).toBe(`${astra}-high`);
  expect(prompts[1]?.match(/continue my example/g)).toHaveLength(1);
  expect(picks(hub).resolved(PROJECT, "leads")).toEqual(preferred);
  expect(events(hub).page(0).events.filter(event => event.type === "chat.activity" && event.summary.includes("switched to GPT-6.3 Astra"))).toHaveLength(1);
});

test("a lead on a usage handoff returns to its pick on the first fresh start after reset", async () => {
  const { hub, area, launched, clock, meter } = await meteredLead();
  const preferred = { model: astra, reasoning: "high" as const };
  picks(hub).set(PROJECT, "leads", preferred);
  picks(hub).set(PROJECT, "agents", { model: "claude-opus-5-5", reasoning: "high" });
  await area.start(PROJECT);
  const old = threadIs(hub, "failed");
  accounts(hub).setThreadAccountKey(PROJECT.machineId, old, "openai:hub");
  const reset = clock.ms + 7_200_000;
  const started = new Promise<void>(resolve => {
    const off = events(hub).subscribe(event => {
      if (event.type !== "lead.started") return;
      off();
      resolve();
    });
  });
  events(hub).append({ type: "thread.usage_limited", ...PROJECT, threadId: old, at: isoMs(clock.now()), summary: "HTTP 429",
    data: { runId: "limited", model: astra, usageClass: "rate_limit", resumeAt: isoMs(reset) } });
  await started;
  expect(profiles(hub).byName(launched[1]!)).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
  expect(meter.outOfCapacity(PROJECT.machineId, "openai:hub", astra)).toBeTrue();
  clock.ms = reset;
  await area.restart(PROJECT);
  expect(launched[2]).toBe(`${astra}-high`);
  expect(await meter.resume(PROJECT.machineId, "person")).toBe(0);
});

test("an exhausted Claude key cannot block a switch to Astra or a fresh Astra start", async () => {
  const fixture = await meteredLead();
  const { hub, area, pause, select, reason, meter } = fixture;
  await area.start(PROJECT);
  const old = threadIs(hub, "failed");
  accounts(hub).setThreadAccountKey(PROJECT.machineId, old, "hub");
  chat(hub).add(PROJECT, { author: "human", text: "continue my example" });
  await pause("hub");
  expect(reason()).toContain("workspace's API key");
  await expect(area.switchSoon(PROJECT)).rejects.toThrow("workspace's API key");
  link(hub).load = () => ({ cpus: 2, load1: 0, limits: [{ limitType: "five_hour", status: "rejected" }] });
  await select(astra);
  expect(area.switchError(PROJECT)).toBeUndefined();
  expect(fixture.interrupted).toEqual([old]);
  expect(fixture.launched).toEqual(["opus", `${astra}-high`]);
  expect(fixture.prompts[1]?.match(/continue my example/g)).toHaveLength(1);
  expect(reason()).toBeUndefined();
  expect(statusRows(hub)[0]?.blockedReason).toBeUndefined();
  expect(meter.gateFor(PROJECT.machineId, "hub")).toBeDefined();
  await area.switchSoon(PROJECT);
  expect(fixture.launched[2]).toBe(`${astra}-high`);
  accounts(hub).setThreadAccountKey(PROJECT.machineId, area.get(PROJECT)!.threadId, "openai:hub");
  picks(hub).set(PROJECT, "leads", { model: "claude-opus-5-5", reasoning: "max" });
  expect(reason()).toBeUndefined();
  expect(leadWiring(hub).hooks.usageGate!(PROJECT, PROJECT.machineId)).toBeUndefined();
  expect(leadWiring(hub).hooks.usageGate!(PROJECT, PROJECT.machineId, "claude-opus-5-5")).toBeDefined();
});

test("a new lead skips a usage-paused login and its wake digest follows the running login", async () => {
  const { hub, area, launched, meter, clock } = await meteredLead();
  picks(hub).set(PROJECT, "leads", { model: "claude-sonnet-5-5", reasoning: "high" });
  picks(hub).set(PROJECT, "agents", { model: astra, reasoning: "high" });
  for (const threadId of ["one", "two"]) {
    accounts(hub).setThreadAccountKey(PROJECT.machineId, threadId, "hub");
    events(hub).append({ type: "thread.usage_limited", ...PROJECT, threadId, at: isoMs(clock.ms), summary: "paused",
      data: { model: "claude-opus-5-5", usageClass: "usage_limit", resumeAt: isoMs(clock.ms + 7_200_000) } });
  }
  await meter.drain();
  expect(meter.gateFor(PROJECT.machineId, "hub")).toBeDefined();
  await area.start(PROJECT);
  expect(launched).toEqual([`${astra}-high`]);
  accounts(hub).setThreadAccountKey(PROJECT.machineId, threadIs(hub, "idle"), "openai:hub");
  expect(leadWiring(hub).hooks.usageGate!(PROJECT, PROJECT.machineId)).toBeUndefined();
  expect(area.wakes.digest(PROJECT)).not.toContain("usage: paused");
});

test("the target's own pause holds the handoff and its unanswered message until capacity returns", async () => {
  const fixture = await meteredLead();
  const { hub, area, pause, select, reason, meter } = fixture;
  await area.start(PROJECT);
  const old = threadIs(hub, "running");
  chat(hub).add(PROJECT, { author: "human", text: "one outstanding request" });
  await pause("hub", old);
  await pause("openai:hub");
  expect(meter.gateFor(PROJECT.machineId, "openai:hub")).toContain("OpenAI key");
  expect(meter.gate(PROJECT.machineId)).toBeUndefined();
  expect(reason()).toContain("workspace's API key");
  await select(astra);
  expect((await picksView(fixture)).leadSwitchError).toContain("OpenAI key");
  expect(reason()).toContain("OpenAI key");
  expect(area.records.handingOff(PROJECT)).toBe(true);
  expect(fixture.interrupted).toEqual([]);
  expect(fixture.launched).toEqual(["opus"]);
  const continued: string[] = [];
  queuePorts(hub).send = async (thread) => {
    continued.push(thread.threadId);
    return { queued: false };
  };
  const started = Promise.withResolvers<void>();
  const unsubscribe = events(hub).subscribe((event) => {
    if (event.type === "lead.started") started.resolve();
  });
  await meter.resume(PROJECT.machineId, "test");
  await started.promise;
  unsubscribe();
  expect(continued).toEqual([]);
  expect(meter.gateFor(PROJECT.machineId, "openai:hub")).toBeUndefined();
  await Promise.all([area.switchIfDue(PROJECT), area.switchIfDue(PROJECT)]);
  expect(fixture.interrupted).toEqual([old]);
  expect(fixture.launched).toEqual(["opus", `${astra}-high`]);
  expect(fixture.prompts[1]?.match(/one outstanding request/g)).toHaveLength(1);
  expect(hub.db.all("SELECT thread_id FROM queued_writes")).toEqual([{ thread_id: area.get(PROJECT)!.threadId }]);
  expect(area.records.handingOff(PROJECT)).toBe(false);
});

test("a target limit arriving during retirement is rechecked at launch", async () => {
  const fixture = await meteredLead();
  const { hub, area, pause, select } = fixture;
  await area.start(PROJECT);
  leadWiring(hub).ports.retire = () => pause("openai:hub");
  await select(astra);
  expect(area.switchError(PROJECT)).toContain("OpenAI key");
  expect(fixture.launched).toEqual(["opus"]);
  expect(area.records.handingOff(PROJECT)).toBe(true);
});

test.each(["open", "cleared", "mixed", "node ahead", "second pause"])("replay a pre-split local login pause: %s", async (scenario) => {
  const { hub, clock, meter } = await meteredLead();
  accounts(hub).removeHubApi();
  const { machineId } = PROJECT;
  const gemini = "gemini-4-neon";
  const opus = "claude-opus-5-5";
  const old = new UsageState();
  const append = (event: NewEvent) => {
    old.apply(events(hub).append(event), undefined, undefined);
  };
  const hit = (threadId: string, model: string, delta: number) => {
    const at = isoMs(clock.now() + delta);
    store(hub).threadUpsert({ thread: {
      ...PROJECT, threadId, model, title: "example", status: "failed", headline: "", latestMessageTail: "", lastProgressAt: at, stale: false, asOf: at,
    } });
    append({ type: "thread.usage_limited", at, machineId, threadId, summary: "rate limited", data: { model, usageClass: "rate_limit" } });
  };
  if (scenario === "second pause") {
    hit("first", gemini, -60_000);
    hit("second", gemini, -50_000);
    append(old.trip(machineId, isoMs(clock.now() - 50_000))![0]);
    hit("inflight", opus, -45_000);
    append(resumedEvent(machineId, isoMs(clock.now() - 40_000), [], true, "reset")!);
  }
  hit("one", scenario === "mixed" ? opus : gemini, -30_000);
  hit("two", gemini, scenario === "node ahead" ? 500 : 0);
  append(old.trip(machineId, isoMs(clock.now()))![0]);
  if (scenario === "cleared") append(resumedEvent(machineId, isoMs(clock.now()), [], true, "reset")!);
  const stop = new AbortController();
  const serving = meter.serve(stop.signal);
  await meter.drain();
  stop.abort();
  await serving;
  const gate = leadWiring(hub).hooks.usageGate!;
  expect(!!gate(PROJECT, machineId, gemini)).toBe(scenario !== "cleared" && scenario !== "mixed");
  expect(!!gate(PROJECT, machineId, opus)).toBe(scenario === "mixed");
});

test("local Claude and Antigravity sign-ins pause independently on one machine", async () => {
  const { hub, area, pause, select, reason, launched } = await meteredLead();
  accounts(hub).removeHubApi();
  await area.start(PROJECT);
  await pause(undefined, "opus-one", "claude-opus-5-5");
  await select("gemini-4-neon");
  expect(area.switchError(PROJECT)).toBeUndefined();
  expect(reason()).toBeUndefined();
  await pause(undefined, "gemini-one", "gemini-4-neon");
  expect(reason()).toContain("Google");
  await expect(area.switchSoon(PROJECT)).rejects.toThrow("Google");
  expect(launched).toHaveLength(2);
});

test.each(["reset", "sign-in"])("a pending handoff uses a new workspace key after a %s on the owner's paused plan", async (trigger) => {
  const { hub, area, pause, select, meter, launched, interrupted } = await meteredLead();
  const key = accounts(hub).openaiKey()!;
  accounts(hub).removeOpenaiKey();
  new ModelAccountStore(hub.db, providerFor("openai")!).putSubscription("p_ada", { sealedOn: key.sealedOn, connectedAt: key.updatedAt });
  await area.start(PROJECT);
  await pause("openai:p_ada");
  await select(astra);
  expect(area.switchError(PROJECT)).toContain("ChatGPT sign-in");
  accounts(hub).putOpenaiKey(key);
  if (trigger === "reset") await meter.resume(PROJECT.machineId, "test");
  else signedInAgain(hub);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(area.records.handingOff(PROJECT)).toBe(false);
  expect(interrupted).toHaveLength(1);
  expect(launched).toEqual(["opus", `${astra}-high`]);
});

test("a displaced handoff shows the destination's pause and Resume machine", async () => {
  const { hub, area, pause, select } = await meteredLead();
  await area.start(PROJECT);
  area.records.leadPut({ ...area.records.leadGet(PROJECT)!, threadMachine: "devbox-old" });
  await pause("openai:hub");
  await select(astra);
  expect(area.switchError(PROJECT)).toContain("OpenAI key");
  expect(statusRows(hub)[0]).toMatchObject({ usagePausedOn: PROJECT.machineId, blockedReason: expect.stringContaining("OpenAI key") });
});

test("A → B → C while B launches: only C gets a turn, and neither an old reply nor an old tool can land", async () => {
  const t = hubWithTools();
  const area = leads(t.hub);
  await area.start(PROJECT);
  const old = { machineId: PROJECT.machineId, threadId: threadIs(t.hub, "running") };
  const ports = leadWiring(t.hub).ports;
  const pending = Promise.withResolvers<void>();
  const launching = Promise.withResolvers<void>();
  const choices: string[] = [];
  ports.launch = async (_machine, input) => {
    expect(input.ahead).toBe(true);
    choices.push(input.choice.model!);
    if (choices.length === 1) {
      launching.resolve();
      await pending.promise;
      return "loser";
    }
    return "winner";
  };
  const late = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const views = executors(t.hub).views;
  let first = true;
  views.messages = async () => {
    if (!first) return [];
    first = false;
    reading.resolve();
    await late.promise;
    return [{ id: "late", role: "assistant", text: "obsolete", runId: "run", createdAt: isoMs(t.clock.now()) }];
  };
  views.runs = async () => [{ id: "run", status: "completed", ordinal: 1 }];
  await chat(t.hub).readHistory(PROJECT, () => []);
  const stale = mirror(t.hub, PROJECT, old);
  await reading.promise;
  await set(t, "claude-sonnet-5-5");
  await launching.promise;
  expect(() => leadCalls(t.hub).agentOf(old, PROJECT)).toThrow(/neither a bot's lead/);
  await set(t, "gemini-4-neon");
  const input = { projectRef: PROJECT, text: "new follow-up", clientRequestId: "follow" };
  const waiting = await send(t.hub, PERSON, input);
  expect(waiting.leadWaiting).toContain("Switching");
  pending.resolve();
  await until(() => area.get(PROJECT)?.threadId === "winner");
  late.resolve();
  expect(await stale).toBe(false);
  expect(choices).toEqual(["claude-sonnet-5-5", "gemini-4-neon"]);
  expect(t.interrupted).toContain("loser");
  expect(area.get(PROJECT)?.sessionGeneration).toBe(1);
  await sendHeld(t.hub, PROJECT);
  await send(t.hub, PERSON, input);
  expect(chat(t.hub).held(PROJECT)).toEqual([]);
  const writes = t.hub.db.all<{ thread_id: string; message: string }>("SELECT * FROM queued_writes ORDER BY write_id");
  expect(writes.map((w) => w.thread_id)).toEqual(["winner"]);
  expect(writes[0]?.message).toContain("new follow-up");
  expect(chat(t.hub).sinceHuman(PROJECT)).toEqual([]);
});

test("a failed switch survives a hub restart and reconnect; the old offline write is never replayed", async () => {
  const t = hubWithTools();
  const old = await leads(t.hub).start(PROJECT);
  threadIs(t.hub, "running");
  const { message } = await send(t.hub, PERSON, { projectRef: PROJECT, text: "queued offline", clientRequestId: "offline" });
  expect(message.delivery).toBe("queued");
  const previous = { machineId: PROJECT.machineId, threadId: old.threadId };
  bindInput(t.hub, PROJECT, previous, sendRunId(previous, "fleetd-wake:old"), { kind: "background" });
  await writeQueue(t.hub).send(previous, "the waiting agent finished", "fleetd-wake:old");
  leadWiring(t.hub).ports.retire = async () => { throw new Error("computer offline"); };
  await set(t, "claude-sonnet-5-5");
  await until(() => !!leads(t.hub).switchError(PROJECT));
  expect((await picksView(t)).leadSwitchError).toContain("computer offline");
  expect(chat(t.hub).held(PROJECT).map((m) => m.messageId)).toEqual([message.messageId]);
  expect(t.hub.db.all("SELECT message FROM queued_writes")).toEqual([{ message: "the waiting agent finished" }]);
  t.hub.shutdown.abort();
  writeQueue(t.hub).stop();
  const hub = new Hub(t.hub.config, HubDb.open(t.home), t.clock);
  cleanups.push(() => { hub.shutdown.abort(); writeQueue(hub).stop(); hub.db.close(); });
  start(hub);
  const area = leads(hub);
  const ports = leadWiring(hub).ports;
  ports.retire = async () => { throw new Error("still offline"); };
  await until(() => !!area.switchError(PROJECT));
  const starts: string[] = [];
  ports.retire = async (thread) => { expect(thread.threadId).toBe(old.threadId); };
  ports.launch = async (_machine, input) => {
    starts.push(input.choice.model!);
    expect(input.prompt).not.toContain("queued offline");
    return "after-reconnect";
  };
  events(hub).append({ type: "machine.online", machineId: PROJECT.machineId, at: isoMs(t.clock.now()), summary: "connected" });
  await until(() => area.get(PROJECT)?.threadId === "after-reconnect");
  await sendHeld(hub, PROJECT);
  expect(starts).toEqual(["claude-sonnet-5-5"]);
  const next = { machineId: PROJECT.machineId, threadId: "after-reconnect" };
  nodeTurn(hub, next, [sendRunId(next, "fleetd-wake:old")]);
  expect(leadOrigin(hub, PROJECT).kind).toBe("background");
  nodeTurn(hub, next, [sendRunId(next, `chat:${message.messageId}`)]);
  expect(leadOrigin(hub, PROJECT)).toMatchObject({ kind: "person", person: { personId: "p_ada" } });
  expect(hub.db.all("SELECT thread_id FROM queued_writes WHERE client_request_id = 'fleetd-wake:old'")).toEqual([{ thread_id: "after-reconnect" }]);
  expect(hub.db.all("SELECT thread_id FROM queued_writes WHERE client_request_id LIKE 'chat:%'")).toEqual([{ thread_id: "after-reconnect" }]);
});

test("workspace, Auto, an inherited refused pin and a direct profile edit each affect only their followers", async () => {
  const t = hubWithTools();
  const other = { machineId: "devbox", projectId: "other" };
  store(t.hub).projectsUpsertMany(other.machineId, [{ ...store(t.hub).projectGet(PROJECT)!, ...other }]);
  const area = leads(t.hub);
  picks(t.hub).set(other, "leads", { auto: true });
  await area.start(PROJECT);
  threadIs(t.hub, "idle");
  const unaffected = await area.start(other);
  const pick = { model: "claude-sonnet-5-5", reasoning: "high" };
  await t.call("ai_picks_set", { part: "leads", pick });
  await until(() => area.get(PROJECT)?.sessionGeneration === 1);
  expect(area.records.leadProfileGet(PROJECT)).toBe("sonnet");
  expect(area.get(other)).toEqual(unaffected);
  await t.call("ai_picks_set", { ...PROJECT, part: "leads", pick: { auto: true } });
  await until(() => area.get(PROJECT)?.sessionGeneration === 2);
  const choices: (string | undefined)[] = [];
  leadWiring(t.hub).ports.launch = async (_, input) => {
    choices.push(input.choice.model);
    return `switch-${choices.length}`;
  };
  profiles(t.hub).refuse(pick.model, "9999", "model not found");
  await t.call("ai_picks_set", { ...PROJECT, part: "leads", pick: null });
  await until(() => area.get(PROJECT)?.sessionGeneration === 3);
  await t.call("profile_update", { id: t.sonnet.id, model: "claude-haiku-5-5" });
  await until(() => area.get(PROJECT)?.sessionGeneration === 4);
  expect(choices).toEqual([pick.model, "claude-haiku-5-5"]);
  expect(area.get(other)).toEqual(unaffected);
  expect(t.interrupted).not.toContain(unaffected.threadId);
});


test("a switch after a lost send acknowledgment recovers the completed reply without resending the request", async () => {
  const t = hubWithTools();
  const area = leads(t.hub);
  const old = await area.start(PROJECT);
  const queue = writeQueue(t.hub);
  const delivered: string[] = [];
  let online = true;
  queue.writer.isConnected = () => online;
  queue.writer.sendWith = async (target, _message, key) => {
    if (key.startsWith("chat:")) delivered.push(target.threadId);
    if (target.threadId === old.threadId) {
      online = false;
      throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
    }
    return { runId: sendRunId(target, key) };
  };
  const { message } = await send(t.hub, PERSON, { projectRef: PROJECT, text: "order one cake", clientRequestId: "one" });
  const id = sendRunId({ machineId: PROJECT.machineId, threadId: old.threadId }, `chat:${message.messageId}`);
  expect(t.hub.db.all("SELECT sent_ms IS NOT NULL AS handed FROM queued_writes")).toEqual([{ handed: 1 }]);
  // Even an interrupted enqueue that didn't clear the held bit must not become a fresh request.
  chat(t.hub).hold(message);
  const views = executors(t.hub).views;
  views.runs = async () => [{ id, status: "completed", ordinal: 1 }];
  views.messages = async () => [{ id: "answer", runId: id, role: "assistant", text: "cake ordered", createdAt: isoMs(t.clock.now()) }];
  await set(t, "claude-sonnet-5-5");
  online = true;
  await area.switchIfDue(PROJECT);
  await sendHeld(t.hub, PROJECT);
  expect(chat(t.hub).sinceHuman(PROJECT).map((m) => m.text)).toEqual(["cake ordered"]);
  expect(delivered).toEqual([old.threadId]);
  expect(t.prompts[1]).not.toContain("unanswered): order one cake");
});

test("failover after a failed switch launch does not reopen a confirmed lost-ack request", async () => {
  const t = hubWithTools();
  const area = leads(t.hub);
  const old = await area.start(PROJECT);
  const queue = writeQueue(t.hub);
  let online = true;
  queue.writer.isConnected = () => online;
  queue.writer.sendWith = async () => {
    online = false;
    throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
  };
  const { message } = await send(t.hub, PERSON, { projectRef: PROJECT, text: "order one cake", clientRequestId: "one" });
  const id = sendRunId({ machineId: PROJECT.machineId, threadId: old.threadId }, `chat:${message.messageId}`);
  const views = executors(t.hub).views;
  views.runs = async () => [{ id, status: "completed", ordinal: 1 }];
  views.messages = async () => [{ id: "answer", runId: id, role: "assistant", text: "cake ordered", createdAt: isoMs(t.clock.now()) }];
  const ports = leadWiring(t.hub).ports;
  ports.launch = async (machine, input) => {
    t.prompts.push(input.prompt);
    if (machine === PROJECT.machineId) throw new Error("connection lost during launch");
    return "replacement";
  };
  await set(t, "claude-sonnet-5-5");
  await until(() => !!area.switchError(PROJECT));
  expect(chat(t.hub).sinceHuman(PROJECT).map((m) => m.text)).toEqual(["cake ordered"]);
  expect(await area.moveLead(PROJECT, "devbox", "offline")).toBe(true);
  expect(t.prompts).toHaveLength(3);
  for (const prompt of t.prompts.slice(1)) {
    expect(prompt).toContain("cake ordered");
    expect(prompt).not.toContain("unanswered): order one cake");
    expect(prompt).not.toContain("answer them now");
  }
});

test("an uncertain follow-up missing from the old node stays unanswered when its preceding reply lands", async () => {
  const t = hubWithTools();
  const area = leads(t.hub);
  const old = await area.start(PROJECT);
  const queue = writeQueue(t.hub);
  const delivered: string[] = [];
  let online = true;
  queue.writer.isConnected = () => online;
  queue.writer.sendWith = async (target, _message, key) => {
    if (target.threadId === old.threadId && delivered.length === 1) {
      online = false;
      throw new WriteError("MachineNotConnected", "link lost before receipt", undefined, true);
    }
    if (key.startsWith("chat:")) delivered.push(key);
    return { runId: sendRunId(target, key) };
  };
  const ask = (text: string) => send(t.hub, PERSON, { projectRef: PROJECT, text, clientRequestId: text });
  const first = await ask("Where is Paris?");
  const second = await ask("What about Tokyo?");
  const id = sendRunId({ machineId: PROJECT.machineId, threadId: old.threadId }, `chat:${first.message.messageId}`);
  const views = executors(t.hub).views;
  views.runs = async () => [{ id, status: "completed", ordinal: 1 }];
  views.messages = async () => [{ id: "answer", runId: id, role: "assistant", text: "Paris is in France", createdAt: isoMs(t.clock.now()) }];
  await set(t, "claude-sonnet-5-5");
  online = true;
  await area.switchIfDue(PROJECT);
  await sendHeld(t.hub, PROJECT);
  expect(t.prompts[1]).toContain(`${second.message.messageId}; unanswered): What about Tokyo?`);
  expect(t.prompts[1]?.match(/What about Tokyo/g)).toHaveLength(1);
  expect(t.prompts[1]).toContain("Paris is in France");
  expect(delivered).toEqual([`chat:${first.message.messageId}`]);
  expect(t.hub.db.all("SELECT thread_id FROM queued_writes WHERE thread_id = ?", [old.threadId])).toEqual([]);
});

test("a switch interrupted by another switch retains the earlier unanswered follow-up until an actual reply", async () => {
  const t = hubWithTools();
  const area = leads(t.hub);
  const old = await area.start(PROJECT);
  const c = chat(t.hub);
  await c.readHistory(PROJECT, () => []);
  const paris = c.add(PROJECT, { author: "human", text: "Where is Paris?" }).message;
  const second = c.add(PROJECT, { author: "human", text: "What about Tokyo?" }).message;
  c.add(PROJECT, { author: "lead", text: `[${paris.messageId}] Paris is in France` });
  const views = executors(t.hub).views;
  views.messages = async () => [];
  views.runs = async (thread) => thread.threadId === old.threadId
    ? [{ id: "first", ordinal: 1, status: "completed" }, { id: sendRunId(thread, `chat:${second.messageId}`), ordinal: 2, status: "interrupted" }]
    : [{ id: sendRunId(thread, `fleetd-handoff:${thread.machineId}/${thread.threadId}`), ordinal: 1, status: "interrupted" }];
  for (const model of ["claude-sonnet-5-5", "gemini-4-neon"]) {
    await set(t, model);
    await area.switchIfDue(PROJECT);
    const prompt = t.prompts.at(-1)!;
    expect(prompt).toContain(`${second.messageId}; unanswered): What about Tokyo?`);
    expect(prompt.match(/What about Tokyo/g)).toHaveLength(1);
    expect(prompt).not.toContain("unanswered): Where is Paris?");
  }
  const answering = area.get(PROJECT)!.threadId;
  c.add(PROJECT, { author: "lead", text: "Tokyo is in Japan", source: `lead:${answering}:reply` });
  await set(t, "claude-sonnet-5-5");
  await area.switchIfDue(PROJECT);
  expect(t.prompts.at(-1)).not.toContain("unanswered): What about Tokyo?");
});

test("a model handoff that fails over to another machine keeps the entire unanswered request", async () => {
  const t = hubWithTools();
  const area = leads(t.hub);
  const text = "Refactor\n" + "a".repeat(4200) + "\nPreserve the public API";
  await send(t.hub, PERSON, { projectRef: PROJECT, text, clientRequestId: "one" });
  leadWiring(t.hub).ports.retire = async () => { throw new Error("offline"); };
  await set(t, "claude-sonnet-5-5");
  await until(() => !!area.switchError(PROJECT));
  const queue = writeQueue(t.hub);
  const turns: string[] = [];
  queue.writer.isConnected = () => true;
  queue.writer.sendWith = async (target, message, key) => {
    turns.push(message);
    nodeTurn(t.hub, target, [sendRunId(target, key)]);
    return {};
  };
  expect(await area.moveLead(PROJECT, "devbox", "offline")).toBe(true);
  expect(t.prompts[1]).not.toContain(text);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain(`unanswered): ${text}`);
  expect(leadOrigin(t.hub, PROJECT).kind).toBe("unknown");
});

test("a switch to a model its computer's fleetd release can't run keeps the lead, says why, and switches once when it relinks updated", async () => {
  const t = hubWithTools();
  switches(t.hub).set("gpt-6.3-astra", true);
  const area = leads(t.hub);
  const old = await area.start(PROJECT);
  threadIs(t.hub, "idle");
  // The computer's node runs a release from before Codex.
  link(t.hub).lacks = (_m, cap) => cap === CAP_CODEX;
  await set(t, "gpt-6.3-astra");
  await until(() => !!area.switchError(PROJECT));
  expect(area.switchError(PROJECT)).toContain(`The computer ${PROJECT.machineId} runs a fleetd release that can't run Codex`);
  expect((await picksView(t)).leadSwitchError).toContain("can't run Codex");
  // Nothing was retired or launched for it: the lead session is kept.
  expect(t.interrupted).not.toContain(old.threadId);
  expect(t.launched).toHaveLength(1);
  // Reconnecting still old, and a message meanwhile, try nothing on that computer.
  await area.switchIfDue(PROJECT);
  const { leadWaiting } = await send(t.hub, PERSON, { projectRef: PROJECT, text: "are you there", clientRequestId: "while-old" });
  expect(leadWaiting).toContain("can't run Codex");
  expect(t.launched).toHaveLength(1);
  expect(t.interrupted).not.toContain(old.threadId);
  // Updated: the relink switches it, once, however many tries arrive together.
  link(t.hub).lacks = () => false;
  events(t.hub).append({ type: "machine.online", machineId: PROJECT.machineId, at: isoMs(t.clock.now()), summary: "connected" });
  await Promise.all([area.switchIfDue(PROJECT), area.switchIfDue(PROJECT)]);
  await until(() => area.get(PROJECT)?.threadId !== old.threadId);
  expect(t.launched).toHaveLength(2);
  expect(t.interrupted.filter((id) => id === old.threadId)).toHaveLength(1);
  expect(area.switchError(PROJECT)).toBeUndefined();
});

test("a new lead starts on a computer whose release runs its model, and waits for the update, saying so, when none does", async () => {
  const t = hubWithTools();
  switches(t.hub).set("gpt-6.3-astra", true);
  const at = isoMs(t.clock.now());
  const newer = "other-devbox";
  for (const machineId of [PROJECT.machineId, newer]) store(t.hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at });
  leadWiring(t.hub).ports.isOnline = (m) => store(t.hub).machineGet(m)?.status === "online";
  const machines: string[] = [];
  const launch = leadWiring(t.hub).ports.launch;
  leadWiring(t.hub).ports.launch = (machineId, ...rest) => {
    machines.push(machineId);
    return launch(machineId, ...rest);
  };
  await set(t, "gpt-6.3-astra");
  // The first computer in placement order runs a release from before Codex: the lead goes to the next.
  link(t.hub).lacks = (m, cap) => m === PROJECT.machineId && cap === CAP_CODEX;
  await leads(t.hub).start(PROJECT);
  expect(machines).toEqual([newer]);
  // With only the old one online, it waits for its update, not for a machine to come online.
  const other = { machineId: PROJECT.machineId, projectId: "other" };
  project(t.hub, other);
  store(t.hub).machineUpsert({ machineId: newer, name: newer, nodeVersion: "1", status: "offline", lastSeenAt: at });
  picks(t.hub).set(other, "leads", { model: "gpt-6.3-astra", reasoning: "high" });
  await expect(leads(t.hub).start(other)).rejects.toThrow(`The computer ${PROJECT.machineId} runs a fleetd release that can't run Codex`);
  expect(machines).toEqual([newer]);
});

test("a lead's failover and a message's move skip a computer whose release can't run its model", async () => {
  const t = hubWithTools();
  switches(t.hub).set("gpt-6.3-astra", true);
  const at = isoMs(t.clock.now());
  const [a, old, c] = [PROJECT.machineId, "other-devbox", "third-devbox"];
  const status = (machineId: string, s: "online" | "offline") => store(t.hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: s, lastSeenAt: at });
  for (const m of [a, old, c]) status(m, "online");
  leadWiring(t.hub).ports.isOnline = (m) => store(t.hub).machineGet(m)?.status === "online";
  const machines: string[] = [];
  const launch = leadWiring(t.hub).ports.launch;
  leadWiring(t.hub).ports.launch = (machineId, ...rest) => {
    machines.push(machineId);
    return launch(machineId, ...rest);
  };
  await set(t, "gpt-6.3-astra");
  link(t.hub).lacks = (m, cap) => m === old && cap === CAP_CODEX;
  const area = leads(t.hub);
  await area.start(PROJECT);
  expect(machines).toEqual([a]);
  // Its computer stays offline past the grace: it moves to the next that runs its model, never the old one.
  status(a, "offline");
  area.noteMachineOffline(a, -1e12);
  expect(await area.checkFailover()).toBe(1);
  expect(machines).toEqual([a, c]);
  // That one goes too, leaving only the old one: a message waits for its update, and nothing is tried there.
  status(c, "offline");
  area.noteMachineOffline(c, -1e12);
  expect(await area.checkFailover()).toBe(0);
  const { leadWaiting } = await send(t.hub, PERSON, { projectRef: PROJECT, text: "still there?", clientRequestId: "only-old" });
  expect(leadWaiting).toContain(`The computer ${old} runs a fleetd release that can't run Codex`);
  expect(machines).toEqual([a, c]);
});

test.each(["immediate", "waiting for update", "usage hold", "registration retry"])("prepare the compatible computer before the first file and launch there once: %s", async (scenario) => {
  const t = hubWithTools();
  switches(t.hub).set("gpt-6.3-astra", true);
  const at = isoMs(t.clock.now());
  const [old, destination] = ["devbox-a", "devbox-b"];
  for (const machineId of [old, destination]) store(t.hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at });
  leadWiring(t.hub).ports.isOnline = () => true;
  await set(t, "gpt-6.3-astra");
  let blocked = scenario;
  link(t.hub).lacks = (machine, cap) => cap === CAP_CODEX && (machine === old || blocked === "waiting for update");
  leadWiring(t.hub).hooks.usageGate = (_project, machine) => machine === destination && blocked === "usage hold" ? "out of usage" : undefined;
  const calls: string[][] = [];
  const registered = new Set<string>();
  executors(t.hub).isConnected = () => true;
  executors(t.hub).call = async (machine, kind, input) => {
    if (input.op === "repo_scan") return { kind: "repos", cloneRoot: "/repos", repos: [] };
    if (input.op === "folder_make") return { kind: "folder", path: input.path };
    if (input.op === "project_upsert" || input.op === "put_file") {
      const key = `${machine}/${input.projectId}`;
      if (input.op === "project_upsert" && blocked === "registration retry") throw ExecutorError.failed(machine, kind, "registration failed");
      calls.push([input.op, machine, input.projectId]);
      if (input.op === "project_upsert") {
        registered.add(key);
      } else {
        if (!registered.has(key)) throw ExecutorError.failed(machine, kind, "unknown project");
        link(t.hub).lacks = () => false;
      }
    }
    return { kind: "done" };
  };
  const launch = leadWiring(t.hub).ports.launch;
  leadWiring(t.hub).ports.launch = (machineId, ...rest) => {
    calls.push(["launch", machineId, rest[0].projectId]);
    return launch(machineId, ...rest);
  };
  const file = await put(t.hub, PERSON, { name: "proof.txt", dataB64: btoa("proof"), mime: "text/plain" });
  const { message, leadWaiting } = await send(t.hub, PERSON, { projectRef: PROJECT, text: "read this", attachments: [file.attachmentId], clientRequestId: "first-file" });
  if (scenario !== "immediate") {
    expect(leadWaiting).toContain(scenario === "registration retry" ? "registration failed" : scenario === "usage hold" ? "out of usage" : "can't run Codex");
    expect(chat(t.hub).isHeld(message)).toBe(true);
    expect(calls).toEqual([]);
    blocked = "immediate";
    await Promise.all([sendHeld(t.hub, PROJECT), sendHeld(t.hub, PROJECT)]);
  }
  expect(chat(t.hub).byId(message.messageId)?.delivery).toBe("turn");
  expect(calls).toEqual([
    ["project_upsert", destination, PROJECT.projectId],
    ["put_file", destination, PROJECT.projectId],
    ["launch", destination, PROJECT.projectId],
  ]);
  expect(t.prompts.at(-1)).toContain(".fleetd/attachments/chat/proof.txt");
  expect(t.prompts.at(-1)).not.toContain("not delivered");
});
