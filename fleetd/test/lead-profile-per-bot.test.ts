// A bot's own lead profile (W825, project_set leadProfile): its lead starts on it, a bot that picked none starts on the
// hub's lead profile, and a change reaches the lead at its next start, or now with leadRestart, which stops a turn
// under way as Stop does (a profile switch alone waits for the turn to end). The lead's own setup calls carry no such field (D442). Fake ports throughout: no node.
import { afterEach, expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import type { AiPicksGetOutput, ProfilesListOutput, ProjectSetOutput } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const PERSON = caller("operate", true, { personId: "p_ada", name: "Ada" });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

let threads = 0;

/** A hub with tools to call and a fake launch: the profiles its leads were launched on. */
function hubWithTools() {
  const t = testHub();
  cleanups.push(t.done);
  start(t.hub);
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
  // A pick changed under it (switched at idle in the apps): Settings › AI offers Restart lead.
  picks(t.hub).set(PROJECT, "leads", { model: "claude-sonnet-5-5", reasoning: "high" });
  expect((await picksView(t)).leadRestart).toBe(true);
  expect((await view(t)).leadRestart).toBe(true);
});

test("a bot's own pick reaches a lead mid-turn once the turn ends: its next message runs on the new model, with the recap", async () => {
  const t = hubWithTools();
  await leads(t.hub).start(PROJECT);
  const old = threadIs(t.hub, "running");
  chat(t.hub).add(PROJECT, { author: "human", text: "is the docs page gone?" });
  await t.call("project_set", { ...PROJECT, leadProfile: "sonnet" });
  await settle();
  // Never stopped: the turn under way runs on, and the apps show the switch waiting on it.
  expect([t.launched.length, t.interrupted]).toEqual([1, []]);
  expect((await view(t)).leadRestarting).toBe(true);
  // Restarts after its turn, on the new picks as on the old list.
  expect(await picksView(t)).toMatchObject({ leadRestarting: true });
  chat(t.hub).add(PROJECT, { author: "lead", text: "Yes: it moved to /docs/start." });
  threadIs(t.hub, "idle");
  events(t.hub).append({ at: isoMs(t.clock.now()), type: "thread.completed", machineId: PROJECT.machineId, threadId: old, summary: "" });
  await until(() => t.launched.length === 2);
  expect(t.launched[1]).toBe("sonnet");
  expect(t.prompts[1]).toMatch(/^Human \([^)]*\): is the docs page gone\?$/m);
  expect(t.prompts[1]).toMatch(/^You \([^)]*\): Yes: it moved to \/docs\/start\.$/m);
  // The next message goes to the new session, on the new model.
  const lead = leads(t.hub).get(PROJECT)!;
  expect(lead.threadId).not.toBe(old);
  expect(leads(t.hub).records.leadProfileGet(PROJECT)).toBe("sonnet");
  expect((await view(t)).leadRestarting).toBeUndefined();
  const after = await picksView(t);
  expect([after.leadRestart, after.leadRestarting]).toEqual([undefined, undefined]);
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
  expect(t.interrupted).toEqual([]);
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

