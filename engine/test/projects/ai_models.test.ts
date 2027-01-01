import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AiModelsGetOutput, AiPicksGetOutput, AiPicksSetOutput, AiPresetsGetOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { CAP_ACCOUNT_SLOTS, CAP_CODEX, CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { executors } from "../../src/tasks/executor/index.ts";
import type { Instance } from "../../src/instance.ts";
import { testersFor } from "../../src/projects/ai_models.ts";
import { CAP_PROVIDER_MODELS } from "../../src/projects/models.ts";
import { database, instance, key, mcpClient, type TestDb } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

type Refused = { refused?: { code: string; message: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];

beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
});
beforeEach(async () => {
  clock.at = NOW;
  await Promise.all([one.beat(), two.beat()]);
});
afterAll(async () => {
  for (const node of nodes) node.close();
  await Promise.all(teams.map((t) => t.stop()));
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

/** A node that makes Add a model ID's call (`model_test`), answering as it is set to; `tested` what it was asked. */
class Machine {
  tested: { provider?: string; model?: string; personId?: string }[] = [];
  answer: { ok: boolean; error?: string } = { ok: true };
  /** What its key's models list says (`claude_models`), with `CAP_PROVIDER_MODELS` among `capabilities`. */
  listed: { id: string; chat?: true }[] = [];
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
    readonly capabilities = [CAP_MODEL_TEST],
  ) {}

  async link(n: number): Promise<this> {
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities: this.capabilities, enrollToken: await this.t.code(this.machineId) });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame & { call?: { op?: string; provider?: string; model?: string; personId?: string } };
      if (frame.t === "session_call" && frame.call?.op === "claude_models") {
        this.node.send({ t: "session_reply", id: frame.id, result: { ok: { kind: "claude_models", models: this.listed } } });
        return;
      }
      if (frame.t !== "session_call" || frame.call?.op !== "model_test") return;
      this.tested.push({ provider: frame.call.provider, model: frame.call.model, ...(frame.call.personId ? { personId: frame.call.personId } : {}) });
      this.node.send({ t: "session_reply", id: frame.id, result: { ok: { kind: "model_test", ...this.answer } } });
    });
    await until(async () => {
      const link = await this.t.link(this.machineId);
      return (await this.t.machine(this.machineId))?.status === "online" && link?.runner && link.connection_id !== null;
    }, `${this.machineId} online`);
    return this;
  }
}

/** A team with an owner's device on each instance and a member's on the first. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p-owner', 'Ada', 'owner', 0), (${t.id}, 'p-member', 'Bob', 'member', 0)`;
  const secret = await key(db, t.id, "owner", { role: "admin", human: true, person: "p-owner" });
  const owner = [await mcpClient([one.httpPort], name, secret), await mcpClient([two.httpPort], name, secret)] as const;
  const member = await mcpClient([one.httpPort], name, await key(db, t.id, "member", { role: "operate", human: true, person: "p-member" }));
  /** The team's Gemini key, kept as held by `machines` (the key itself is on the nodes). */
  const geminiKey = async (machines: string[]) => {
    const k = { sealedOn: machines.map((machineId) => ({ machineId, fingerprint: "ab12cd34" })), updatedAt: new Date(NOW).toISOString() };
    await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'gemini', ${k}::jsonb)
      on conflict (team_id, account) do update set data = excluded.data`;
  };
  return { t, owner, member, geminiKey };
}

const on = (got: AiModelsGetOutput, company: string) =>
  got.companies
    .find((c) => c.company === company)!
    .models.filter((m) => m.enabled)
    .map((m) => m.id + (m.fast ? "+fast" : ""));

test("model presets follow one person across instances and use the enabled chip catalogue", async () => {
  const { owner, member } = await a("presets");
  const preset = { name: "hard", model: "claude-opus-5-5", effort: "high", speed: "fast" } as const;
  const renamed = { ...preset, name: "thorough" };
  expect(await member.call("ai_chip_catalog")).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ model: preset.model, speeds: ["fast"] })]) });
  expect(await owner[0].call<AiPresetsGetOutput>("ai_preset_add", { ...preset, name: " hard " })).toEqual({ presets: [preset] });
  expect(await owner[1].call<AiPresetsGetOutput>("ai_presets_get")).toEqual({ presets: [preset] });
  expect(await owner[1].call("ai_preset_add", preset)).toHaveProperty("refused");
  expect(await owner[1].call("ai_preset_rename", { name: "hard", newName: "two\nlines" })).toHaveProperty("refused");
  expect(await member.call<AiPresetsGetOutput>("ai_presets_get")).toEqual({ presets: [] });
  expect(await member.call("ai_preset_delete", { name: "hard" })).toHaveProperty("refused");
  expect(await member.call("ai_preset_add", { name: "hard", model: "claude-sonnet-5-5" })).toHaveProperty("refused");
  expect(await member.call("ai_preset_add", { ...preset, speed: "ultrafast" })).toHaveProperty("refused");
  expect(await owner[1].call<AiPresetsGetOutput>("ai_preset_rename", { name: "hard", newName: renamed.name })).toEqual({ presets: [renamed] });
  expect(await owner[0].call<AiPresetsGetOutput>("ai_preset_delete", { name: renamed.name })).toEqual({ presets: [] });
  expect(await owner[1].call<AiPresetsGetOutput>("ai_presets_get")).toEqual({ presets: [] });
});

test("owners and admins switch models, members read", async () => {
  const x = await a("lists");
  const got = await x.member.call<AiModelsGetOutput>("ai_models_get", {});
  expect(got.canEdit).toBe(false);
  expect((await x.owner[0].call<AiModelsGetOutput>("ai_models_get", {})).canEdit).toBe(true);

  const refused = await x.member.call<Refused>("ai_model_set", { model: "claude-sonnet-5-5", enabled: true });
  expect(refused.refused?.code).toBe("forbidden");
  expect((await x.member.call<Refused>("ai_model_add", { company: "google", model: "gemini-9-test" })).refused?.code).toBe("forbidden");

  // An admin's switch, read on the other instance; a model no list has is refused.
  await x.owner[0].call("ai_model_set", { model: "claude-sonnet-5-5", enabled: true });
  expect(on(await x.owner[1].call<AiModelsGetOutput>("ai_models_get", {}), "claude")).toContain("claude-sonnet-5-5");
  expect((await x.owner[0].call<Refused>("ai_model_set", { model: "claude-nope-1", enabled: true })).refused?.code).toBe("invalid");
  const events = await db.admin<{ type: string }[]>`select type from events where team_id = ${x.t.id} and type = 'ai_models.changed'`;
  expect(events.length).toBe(1);
});

test("Helium needs a Google sign-in even when the Gemini key lists it as a chat model", async () => {
  const x = await a("helium");
  const m = await new Machine(x.t, "devbox", [CAP_MODEL_TEST, CAP_PROVIDER_MODELS]).link(0);
  const model = "gemini-helium";
  m.listed = [{ id: model, chat: true }];
  await x.geminiKey(["devbox"]);
  const owner = x.owner[0];
  expect((await owner.call<Refused>("ai_model_add", { company: "google", model })).refused?.message).toContain("Google sign-in");
  expect((await owner.call<Refused>("ai_model_set", { model, enabled: true })).refused?.code).toBe("invalid");
  expect((await owner.call<Refused>("ai_picks_set", { part: "leads", pick: { model, reasoning: "high" } })).refused?.code).toBe("invalid");
  expect((await owner.call<AiModelsGetOutput>("ai_models_get")).companies.find((c) => c.company === "google")?.models).toEqual([]);
  expect(m.tested).toEqual([]);

  // A member's sign-in cannot make Helium runnable on the owner's workspace key.
  const signin = { connectedAt: new Date(NOW).toISOString(), plan: "Google AI Pro", sealedOn: [{ machineId: "devbox", fingerprint: "ab12" }] };
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${x.t.id}, 'google', 'p-member', ${signin}::jsonb)`;
  expect((await owner.call<Refused>("ai_model_set", { model, enabled: true })).refused?.code).toBe("invalid");
  expect((await owner.call<Refused>("ai_model_add", { company: "google", model })).refused?.message).toContain("Google sign-in");
  await db.admin`delete from claude_accounts where team_id = ${x.t.id} and account = 'gemini'`;
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${x.t.id}, 'google', 'p-owner', ${signin}::jsonb)`;
  expect(on(await owner.call<AiModelsGetOutput>("ai_model_set", { model, enabled: true }), "google")).toContain(model);
});

test("Add a model ID: a chat model on the key's own models list is added with no paid call; any other ID is tested, and a test turned down for credit says so", async () => {
  const x = await a("listed");
  const m = await new Machine(x.t, "devbox", [CAP_MODEL_TEST, CAP_PROVIDER_MODELS]).link(0);
  // As a machine lists them: Google's list says which models answer a chat turn.
  m.listed = [{ id: "gemini-4-neon", chat: true }, { id: "gemini-4-sapphire", chat: true }, { id: "gemini-4-ruby-high", chat: true }, { id: "gemini-embedding-001" }];
  const k = { endpoint: "http://proxy.devbox.test:8317", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() };
  await db.admin`insert into claude_accounts (team_id, account, data) values (${x.t.id}, 'gemini', ${k}::jsonb)`;
  const added = await x.owner[0].call<AiModelsGetOutput & { next?: string }>("ai_model_add", { company: "google", model: "gemini-4-sapphire" });
  expect(added.next).toBe("Added Gemini 4 Sapphire from Google's models list: the pickers, the lead's Models list and Auto may use it.");
  expect(m.tested).toEqual([]);
  // Only the exact ID counts: a reasoning-level variant on the list is no sign the ID as typed is served.
  await x.owner[0].call("ai_model_add", { company: "google", model: "gemini-4-ruby" });
  // Listed, but not as a chat model: the test call decides, in the provider's words.
  m.answer = { ok: false, error: "Google refused it (HTTP 400): models/gemini-embedding-001 is not supported for generateContent." };
  const embedding = await x.owner[0].call<Refused>("ai_model_add", { company: "google", model: "gemini-embedding-001" });
  expect(embedding.refused?.message).toStartWith("Not added: Google refused it (HTTP 400)");
  // Off the list, the test call decides; turned down for the account's quota, not the ID.
  m.answer = { ok: false, error: "Google refused it (HTTP 429): You exceeded your current quota, please check your plan and billing details." };
  const broke = await x.owner[0].call<Refused>("ai_model_add", { company: "google", model: "gemini-9-test" });
  expect(broke.refused?.message).toStartWith("Not added: Google turned down the test call for credit or billing, not for the ID (Google refused it (HTTP 429)");
  expect(m.tested).toEqual([
    { provider: "google", model: "gemini-4-ruby" },
    { provider: "google", model: "gemini-embedding-001" },
    { provider: "google", model: "gemini-9-test" },
  ]);
});

test("OpenAI's speeds: Fast on a sign-in, Ultrafast only on the workspace's OpenAI key, an Ultrafast pin without one runs in Fast", async () => {
  const x = await a("speeds");
  // The owner's own ChatGPT sign-in connects OpenAI.
  const signin = { connectedAt: new Date(NOW).toISOString(), plan: "ChatGPT Pro", sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12" }] };
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${x.t.id}, 'openai', 'p-owner', ${signin}::jsonb)`;
  await x.owner[0].call("ai_model_set", { model: "gpt-6.2-sol", enabled: true });
  const sol = async () => (await x.owner[0].call<AiModelsGetOutput>("ai_models_get", {})).companies.flatMap((c) => c.models).find((m) => m.id === "gpt-6.2-sol")!;
  const speeds = async () => (await x.owner[0].call<AiPicksGetOutput>("ai_picks_get", {})).models.find((m) => m.id === "gpt-6.2-sol")?.speeds;
  expect(await speeds()).toEqual(["fast"]);
  const ultra = { model: "gpt-6.2-sol", ultrafast: true, reasoning: "high" } as const;
  expect((await x.owner[0].call<Refused>("ai_picks_set", { part: "agents", pick: ultra })).refused?.message).toBe(
    "GPT-6.2 Sol Ultrafast runs only on the workspace's OpenAI API key, which this workspace hasn't added.",
  );
  expect((await x.owner[0].call<Refused>("ai_picks_set", { part: "agents", pick: { ...ultra, fast: true } })).refused?.message).toBe("A pick is Fast or Ultrafast, not both.");
  const fast = { model: "gpt-6.2-sol", fast: true, reasoning: "high" } as const;
  expect((await x.owner[0].call<AiPicksSetOutput>("ai_picks_set", { part: "agents", pick: fast })).agents).toEqual(fast);

  // The workspace's OpenAI API key: Ultrafast too.
  const k = { endpoint: "https://api.openai.com/v1", sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() };
  await db.admin`insert into claude_accounts (team_id, account, data) values (${x.t.id}, 'openai', ${k}::jsonb)`;
  expect(await speeds()).toEqual(["fast", "ultrafast"]);
  expect((await x.owner[0].call<AiPicksSetOutput>("ai_picks_set", { part: "agents", pick: ultra })).agents).toEqual(ultra);
  expect((await sol()).ultrafastAsFast).toBeUndefined();

  // The key removed: the pin stays, Settings › AI says it runs in Fast, and a new level keeps it.
  await db.admin`delete from claude_accounts where team_id = ${x.t.id} and account = 'openai'`;
  expect((await x.owner[0].call<AiPicksGetOutput>("ai_picks_get", {})).agents).toEqual(ultra);
  expect([(await sol()).speeds, (await sol()).ultrafastAsFast]).toEqual([["fast"], true]);
  expect((await x.owner[0].call<AiPicksSetOutput>("ai_picks_set", { part: "agents", pick: { ...ultra, reasoning: "low" } })).agents).toEqual({ ...ultra, reasoning: "low" });
  expect((await x.owner[0].call<Refused>("ai_picks_set", { part: "leads", pick: ultra })).refused?.message).toMatch(/runs only on the workspace's OpenAI API key/);
});

test("one team's switches and model IDs are never another's", async () => {
  const x = await a("left");
  const y = await a("right");
  await x.owner[0].call("ai_model_set", { model: "claude-sonnet-5-5", enabled: true });
  await x.owner[0].call("ai_model_set", { model: "claude-opus-5-5", enabled: false });
  expect(on(await y.owner[0].call<AiModelsGetOutput>("ai_models_get", {}), "claude")).toEqual(["claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2"]);
  expect(on(await x.owner[1].call<AiModelsGetOutput>("ai_models_get", {}), "claude")).toEqual(["claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-5"]);
});

test("a Claude model ID is tested on fleetd's computers with a person's subscription when the workspace has no Claude key", async () => {
  const x = await a("subscription");
  await new Machine(x.t).link(0);
  // fleetd's computers, linked as the team's machine is (its link row is the devbox's, under their own name).
  await db.admin`insert into machine_links (team_id, machine_id, connection_id, link_id, capabilities, node_version, seen_ms, announced, runner, load, busy, paused, github_down, live_link, live_since_ms, caught_up)
    select team_id, ${RUNNER_ID}, connection_id, link_id, capabilities, node_version, seen_ms, announced, ${{ cause: "claude_login" }}::jsonb, load, busy, paused, github_down, live_link, live_since_ms, caught_up
    from machine_links where team_id = ${x.t.id} and machine_id = 'devbox'`;
  await db.admin`update machine_links set runner = ${{ cause: "claude_login" }}::jsonb where team_id = ${x.t.id} and machine_id = 'devbox'`;
  const tester = () =>
    db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${x.t.id}, true)`;
      return await testersFor(tx as never, "claude", "p-owner");
    });
  // No key and no machine whose own Claude login runs: nothing can test it.
  expect(await tester()).toMatchObject({ why: "Not added: no machine with a Claude login or the workspace's Claude key is online to test it." });
  const sub = { connectedAt: new Date(NOW).toISOString(), sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }] };
  await db.admin`insert into claude_accounts (team_id, account, data) values (${x.t.id}, 'p-member', ${sub}::jsonb)`;
  expect(await tester()).toMatchObject({ why: expect.any(String) });
  await db.admin`insert into claude_accounts (team_id, account, data) values (${x.t.id}, 'p-owner', ${sub}::jsonb)`;
  expect(await tester()).toEqual([{ machine: RUNNER_ID, personId: "p-owner" }]);
});

test("a model test names the caller's available ChatGPT slot and ignores a different person's room", async () => {
  const team = await a("personal-slot-probe");
  await new Machine(team.t, "devbox", [CAP_ACCOUNT_SLOTS, CAP_CODEX, CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN]).link(0);
  const person = "p_aaaaaaaa";
  const extra = `${person}.${"b".repeat(32)}`;
  const sub = { connectedAt: new Date(NOW).toISOString(), plan: "pro", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }] };
  for (const slot of [person, extra, "p_bbbbbbbb"]) {
    await db.admin`insert into model_accounts (team_id, provider, account, data) values (${team.t.id}, 'openai', ${slot}, ${sub}::jsonb)`;
  }
  const limits = [person, extra, "p_bbbbbbbb"].map((slot, index) => ({ account: `openai:${slot}`, status: "allowed", limitType: "week", utilization: [0.85, 0.6, 0][index] }));
  await db.admin`update machine_links set load = ${{ limits }}::jsonb where team_id = ${team.t.id}`;
  expect(await two.service.db.transaction(team.t.id, tx => testersFor(tx, "openai", person))).toEqual([{ machine: "devbox", personId: extra }]);
});

test("an admin adding a model cannot use another person's ChatGPT sign-in or the owner's machine login", async () => {
  const team = await a("personal-probes");
  const machine = await new Machine(team.t, "devbox", [CAP_CODEX, CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN]).link(0);
  const plan = { connectedAt: new Date(NOW).toISOString(), plan: "pro", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }] };
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${team.t.id}, 'openai', 'p-member', ${plan}::jsonb)`;
  const denied = await team.owner[0].call<Refused>("ai_model_add", { company: "openai", model: "gpt-9-test" });
  expect(denied.refused?.code).toBe("invalid");
  await db.admin`update people set role = 'admin' where team_id = ${team.t.id} and person_id = 'p-owner'`;
  const noLogin = await team.owner[0].call<Refused>("ai_model_add", { company: "claude", model: "claude-9-test" });
  expect(noLogin.refused?.code).toBe("machine_offline");
  expect(machine.tested).toEqual([]);
});

test("an OpenAI model ID is tested on a ChatGPT sign-in when the workspace has no OpenAI key it can use, and a wrong one is named with the one meant", async () => {
  const x = await a("chatgpt");
  // No OpenAI login at all: one line saying what to do.
  const none = await x.owner[0].call<Refused>("ai_model_add", { company: "openai", model: "gpt-9-test" });
  expect(none.refused).toMatchObject({ code: "invalid", message: "Not added: connect your ChatGPT sign-in or a workspace OpenAI key to test it." });

  // The owner's ChatGPT sign-in, held on a machine of theirs that tests on it.
  const m = await new Machine(x.t, "devbox", [CAP_CODEX, CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN]).link(0);
  const sub = { connectedAt: new Date(NOW).toISOString(), plan: "pro", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }] };
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${x.t.id}, 'openai', 'p-owner', ${sub}::jsonb)`;
  m.answer = { ok: false, error: "OpenAI refused it (HTTP 400): The 'gpt-astra-6.3' model is not supported when using Codex with a ChatGPT account." };
  const typo = await x.owner[0].call<Refused>("ai_model_add", { company: "openai", model: "gpt-astra-6.3" });
  expect(typo.refused).toMatchObject({ code: "invalid", message: "Not added: OpenAI has no model called gpt-astra-6.3." });
  expect(JSON.stringify(typo)).toContain("Did you mean gpt-6.3-astra?");
  m.answer = { ok: true };
  const added = await x.owner[0].call<AiModelsGetOutput & { next?: string }>("ai_model_add", { company: "openai", model: "gpt-9-test" });
  expect(added.next).toContain("GPT-9 Test worked and is on");
  expect(m.tested).toEqual([
    { provider: "openai", model: "gpt-astra-6.3", personId: "p-owner" },
    { provider: "openai", model: "gpt-9-test", personId: "p-owner" },
  ]);

  // A key at its spend limit is tried first, then the sign-in.
  const keyed = await new Machine(x.t, "keybox", [CAP_CODEX, CAP_MODEL_TEST]).link(1);
  const k = { sealedOn: [{ machineId: "keybox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() };
  await db.admin`insert into claude_accounts (team_id, account, data) values (${x.t.id}, 'openai', ${k}::jsonb)`;
  keyed.answer = { ok: false, error: "OpenAI refused it (HTTP 429): You exceeded your current quota, please check your plan and billing details." };
  await x.owner[0].call<AiModelsGetOutput & { next?: string }>("ai_model_add", { company: "openai", model: "gpt-9-other" });
  expect(keyed.tested).toEqual([{ provider: "openai", model: "gpt-9-other" }]);
  expect(m.tested.at(-1)).toEqual({ provider: "openai", model: "gpt-9-other", personId: "p-owner" });
});

test("an older linked machine cannot start or wake an OpenAI session or test the model with an old runner", async () => {
  const x = await a("pre-codex");
  const old = await new Machine(x.t, "devbox", [CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN]).link(0);
  const model = "gpt-6.3-astra";
  const sub = { connectedAt: new Date(NOW).toISOString(), plan: "pro", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }] };
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${x.t.id}, 'openai', 'p-owner', ${sub}::jsonb)`;
  const denied = await x.owner[1].call<Refused>("ai_model_add", { company: "openai", model: "gpt-9-test" });
  expect(denied.refused?.message).toContain("new enough");
  expect(old.tested).toEqual([]);
  await db.admin`insert into threads (team_id, machine_id, thread_id, project_id, last_progress_at, data)
    values (${x.t.id}, 'devbox', 'previous', 'p1', '', ${{ model, status: "idle" }}::jsonb)`;
  const ex = executors(two.service);
  await expect(ex.call(x.t.id, "devbox", "launch", { op: "launch", model, sessionId: "next", projectId: "p1", prompt: "hello", runId: "run", runtimeMode: "full-access", workspace: { type: "root" } }, 5000)).rejects.toThrow("fleetd update");
  await expect(ex.call(x.t.id, "devbox", "send", { op: "send", sessionId: "previous", runId: "follow", text: "continue" }, 5000)).rejects.toThrow("fleetd update");
});
