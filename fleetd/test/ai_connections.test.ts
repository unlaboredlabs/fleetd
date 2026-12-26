// Settings › AI & models' added endpoints on the hub, against stand-in endpoints and two machines that keep their keys
// as real ones do: adding, testing, changing and removing one, what a member may see, that its key is in no answer,
// event, log or error, that one model ID on two endpoints stays two models, and what a removal does to the picks on it.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { noteRun } from "../src/hub/connections/follow.ts";
import { connections, launchConnection, servedBy } from "../src/hub/connections/index.ts";
import { modelChecks } from "../src/hub/doctor/checks.ts";
import { run as runChat } from "../src/hub/chat/flow.ts";
import { doctor } from "../src/hub/doctor/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { launchCall } from "../src/hub/executor/launch_call.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { link } from "../src/hub/link/index.ts";
import { joinUses, usesClaude } from "../src/hub/link/join_uses.ts";
import { fakeNodePort } from "../src/hub/link/node_port.ts";
import { localUsageKey } from "../src/hub/model_accounts/index.ts";
import { leadModels, picks, runsOn } from "../src/hub/projects/picks.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { guides, read as readSteps } from "../src/hub/setup/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { registerLeadCalls } from "../src/hub/tasks/calls.ts";
import { tasks } from "../src/hub/tasks/index.ts";
import { spawnProfile } from "../src/hub/tasks/ports.ts";
import { death } from "../src/hub/tasks/recovery.ts";
import { time } from "../src/hub/time/index.ts";
import { applyConnectionKey, connectionKey, testConnection } from "../src/node/actions/connections.ts";
import { loadOrCreateBoxKey, type NodeBoxKey } from "../src/node/identity.ts";
import { connectionCompany } from "../src/shared/connections.ts";
import type { AiConnectionAddOutput, AiConnectionModelsGetOutput, AiConnectionSetOutput, AiConnectionsGetOutput, AiPicksGetOutput, DoctorCheck, HubEvent } from "../src/shared/contracts.ts";
import { newCallId } from "../src/shared/lead_once.ts";
import { CAP_CONNECTIONS, CAP_OPENCODE } from "../src/shared/node_link.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { turnFor } from "./lead-input.ts";
import { LISTED, standIn, type StandIn, type StandInSet } from "./stand_in_endpoint.ts";
import { GIB, launchNode } from "./tasks-kit.ts";
import { workstream } from "./work-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

const OWNER = caller("admin", true, { personId: "p-own", name: "Own" });
const MEMBER = caller("operate", true, { personId: "p-mem", name: "Mem" });
const KEY = "marked-key-0123456789abcdef";
const KIMI = "moonshotai/kimi-k3";
const GPT = "openai/gpt-7";
const MACHINES = ["lab-a", "lab-b"];

type Machine = { home: string; box: NodeBoxKey; up: boolean; runs: boolean };

/** What a machine does with an endpoint's key and its test. */
async function answer(m: Machine, call: Record<string, any>): Promise<Record<string, unknown>> {
  switch (call.op) {
    case "connection_key": {
      const fingerprint = await applyConnectionKey(m.home, call.connectionId, call.set, m.box);
      return { kind: "connection_key_saved", ...(fingerprint ? { fingerprint } : {}) };
    }
    case "connection_key_reseal": {
      const held = connectionKey(m.home, call.connectionId)?.value;
      return { kind: "secret_resealed", ...(held ? { sealed: Buffer.from(seal(Buffer.from(call.to, "base64"), Buffer.from(held))).toString("base64") } : {}) };
    }
    case "connection_probe": {
      const key = call.trial ? Buffer.from(m.box.open(Buffer.from(call.trial.sealed, "base64"))!).toString() : call.connectionId === undefined ? undefined : connectionKey(m.home, call.connectionId)?.value;
      return { kind: "connection_probed", ...(await testConnection(call.address, key, call.model)) };
    }
    default:
      throw new Error(`unexpected ${call.op}`);
  }
}

function rig() {
  const t = testHub();
  cleanups.push(t.done);
  t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-own', 'Own', 'owner', 0), ('p-mem', 'Mem', 'member', 0)");
  const machines = new Map<string, Machine>();
  for (const id of MACHINES) {
    const home = join(t.home, id);
    mkdirSync(home);
    const box = loadOrCreateBoxKey(home);
    machines.set(id, { home, box, up: true, runs: true });
    store(t.hub).machineUpsert({ machineId: id, name: id, nodeVersion: "1", status: "online", lastSeenAt: "2026-11-08T10:00:00.000Z", boxPubKey: box.publicKey() } as never);
  }
  const calls: Record<string, any>[] = [];
  t.hub.area("node_port", () =>
    fakeNodePort({
      linkId: (m) => (machines.get(m)?.up ? "L-1" : undefined),
      can: (m, cap) => cap === CAP_CONNECTIONS || (cap === CAP_OPENCODE && machines.get(m)?.runs === true),
      async request(m, frame) {
        const call = frame.call as Record<string, any>;
        calls.push({ machine: m, ...call });
        try {
          return { result: { ok: await answer(machines.get(m)!, call) } };
        } catch (e) {
          return { result: { err: { message: (e as Error).message } } };
        }
      },
    }),
  );
  const tools = new Registry();
  registerAll(tools);
  const said: unknown[] = [];
  const call = async <T>(tool: string, input: unknown, who = OWNER): Promise<T> => {
    const out = await tools.call(t.hub, who, tool, input);
    said.push(out);
    if ("output" in out) return out.output as T;
    throw out.error.kind === "tool" ? out.error.error : new Error(`${out.error.kind}: ${"message" in out.error ? out.error.message : tool}`);
  };
  const heard: HubEvent[] = [];
  events(t.hub).subscribe((e) => void heard.push(e));
  const sealed = (value: string, on = MACHINES) => on.map((machineId) => ({ machineId, sealed: Buffer.from(machines.get(machineId)!.box.seal(Buffer.from(value))).toString("base64") }));
  const add = (name: string, address: string, more: object = {}) => call<AiConnectionAddOutput>("ai_connection_add", { name, address, ...more });
  const get = (who = OWNER) => call<AiConnectionsGetOutput>("ai_connections_get", {}, who);
  const endpoint = (set: StandInSet): StandIn => {
    const s = standIn(set);
    cleanups.push(s.stop);
    return s;
  };
  return { ...t, machines, calls, said, heard, call, sealed, add, get, endpoint };
}

/** An endpoint added with `models` switched on, and its id. */
async function added(k: ReturnType<typeof rig>, name: string, on: Record<string, number | undefined> = { [KIMI]: undefined }, set: Partial<StandInSet> = {}) {
  const s = k.endpoint({ key: KEY, kinds: ["chat"], models: LISTED, ...set });
  const out = await k.add(name, s.address, { sealed: k.sealed(KEY) });
  const id = out.connection!.id;
  for (const [model, context] of Object.entries(on)) await k.call("ai_connection_model_set", { connectionId: id, id: model, enabled: true, ...(context === undefined ? {} : { context }) });
  return { id, s, ref: (model: string) => `@${id}/${model}` };
}

test("a key under four characters is saved nowhere, at the Test or at the machine", async () => {
  const k = rig();
  const s = k.endpoint({ kinds: ["chat"], models: LISTED });
  expect((await k.add("Acme", s.address, { sealed: k.sealed("Q7!") })).failure).toEqual({ at: "key", text: "An endpoint's key has at least 4 characters" });
  expect((await k.get()).connections).toEqual([]);
  const { home, box } = k.machines.get("lab-a")!;
  const set = (value: string) => ({ sealed: k.sealed(value)[0]!.sealed, endpoint: s.address });
  await expect(applyConnectionKey(home, "abcd1234", set("Q7!"), box)).rejects.toThrow("An endpoint's key has at least 4 characters");
  expect(connectionKey(home, "abcd1234")).toBeUndefined();
  await applyConnectionKey(home, "abcd1234", set("Q7!z"), box);
  expect(connectionKey(home, "abcd1234")?.value).toBe("Q7!z");
});

test("a placeholder typed as the key is stored as none, and takes the place of a saved one", async () => {
  const k = rig();
  const keys = (id: string) => [...k.machines.values()].map((m) => connectionKey(m.home, id)?.value);
  const open = k.endpoint({ kinds: ["chat"], models: LISTED });
  const { connection } = await k.add("Mine", open.address, { sealed: k.sealed("ollama") });
  expect(connection).toMatchObject({ hasKey: false, listed: 2 });
  expect(connection!.missingOn).toBeUndefined();
  expect(keys(connection!.id)).toEqual(MACHINES.map(() => undefined));
  expect(open.asked.every((a) => a.key === undefined)).toBe(true);
  // One whose real key is such a word is refused with the reason, and nothing is saved.
  const locked = k.endpoint({ key: "test", kinds: ["chat"], models: LISTED });
  expect(await k.add("Locked", locked.address, { sealed: k.sealed("test") })).toEqual({
    failure: { at: "key", text: `${new URL(locked.address).host} asks for a key, and “test” is too common a word to be one here. Give the endpoint a longer key` },
    next: "Nothing was saved.",
  });
  expect((await k.get()).connections.map((c) => c.name)).toEqual(["Mine"]);
  // Any other word is a key: saved, and sent.
  const named = k.endpoint({ key: "Test", kinds: ["chat"], models: LISTED });
  const { connection: kept } = await k.add("Named", named.address, { sealed: k.sealed("Test") });
  expect(kept).toMatchObject({ hasKey: true });
  expect(keys(kept!.id)).toEqual(MACHINES.map(() => "Test"));
  named.set.key = undefined;
  const swapped = await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: kept!.id, sealed: k.sealed("none") });
  expect(swapped.failure).toBeUndefined();
  expect(swapped.connection).toMatchObject({ hasKey: false });
  expect(keys(kept!.id)).toEqual(MACHINES.map(() => undefined));
});

test.each([["chat"], ["responses"], ["messages"]] as const)("an endpoint that answers %s is added with its models, none of them on", async (kind) => {
  const k = rig();
  const s = k.endpoint({ key: KEY, kinds: [kind], models: LISTED });
  const out = await k.add(" Acme ", `${s.address}/`, { sealed: k.sealed(KEY) });
  expect(out.failure).toBeUndefined();
  expect(out.connection).toMatchObject({ name: "Acme", address: s.address, kinds: [kind], hasKey: true, listed: 2, models: [] });
  expect(out.connection!.missingOn).toBeUndefined();
  const { models } = await k.call<AiConnectionModelsGetOutput>("ai_connection_models_get", { connectionId: out.connection!.id });
  expect(models).toMatchObject([
    { id: KIMI, enabled: false, context: 262_144, images: true, tools: true, efforts: ["low", "high"], price: { input: 0.6, output: 2.5 } },
    { id: GPT, enabled: false, efforts: ["low", "medium", "high"] },
  ]);
  expect((await k.call<AiPicksGetOutput>("ai_picks_get", {})).models.some((m) => m.connection !== undefined)).toBe(false);
  for (const m of k.machines.values()) expect(connectionKey(m.home, out.connection!.id)).toEqual({ value: KEY, endpoint: s.address });
});

test("an address that lists no models asks for one, and the typed one is on once it worked", async () => {
  const k = rig();
  const s = k.endpoint({ kinds: ["chat"], unlisted: ["house-model"] });
  expect(await k.add("House", s.address)).toMatchObject({ needsModel: true });
  expect((await k.get()).connections).toEqual([]);
  expect((await k.add("House", s.address, { model: { id: "house-model", context: 8_000 } })).failure).toMatchObject({ at: "context", text: expect.stringContaining("at least 32,000") });
  expect((await k.add("House", s.address, { model: { id: "other", context: 64_000 } })).failure).toMatchObject({ at: "model" });
  const out = await k.add("House", s.address, { model: { id: "house-model", context: 64_000 } });
  expect(out.connection).toMatchObject({ hasKey: false, listed: 0, models: [{ id: "house-model", enabled: true, typed: true, context: 64_000 }] });
  // Its next test needs no model typed again.
  expect((await k.call<AiConnectionSetOutput>("ai_connection_test", { connectionId: out.connection!.id })).connection).toMatchObject({ models: [{ id: "house-model", enabled: true }] });
});

test("a failed test says so in one plain sentence and saves nothing; the key is in no answer, event, log or error", async () => {
  const k = rig();
  const logged: string[] = [];
  const spies = (["log", "warn", "error", "info"] as const).map((level) => spyOn(console, level).mockImplementation((...a: unknown[]) => void logged.push(a.map((x) => (x instanceof Error ? `${x.stack}` : Bun.inspect(x))).join(" "))));
  try {
    const bad = "marked-key-that-is-refused-0123";
    const s = k.endpoint({ key: KEY, kinds: ["chat"], models: LISTED });
    const failed = async (address: string, key = KEY) => (await k.add("Acme", address, { sealed: k.sealed(key) })).failure;
    expect(await failed(s.address, bad)).toMatchObject({ at: "key", text: expect.stringMatching(/refuse/u) });
    expect(await failed("https://nothing.invalid/v1")).toMatchObject({ at: "address", text: expect.stringMatching(/reach/u) });
    s.set.refuses = { status: 402, body: { error: { message: `Insufficient credits on ${KEY}` } } };
    expect(await failed(s.address)).toMatchObject({ at: "key", text: expect.stringMatching(/credit/u) });
    delete s.set.refuses;
    const other = k.endpoint({ kinds: ["chat"], models: LISTED });
    s.set.redirect = other.address.replace("/v1", "");
    expect(await failed(s.address)).toMatchObject({ at: "address" });
    expect(other.asked).toEqual([]);
    delete s.set.redirect;
    // http is for one's own network only; neither of these is ever called.
    for (const address of ["http://models.example.com/v1", "ftp://models.example.com", "https://me:pw@models.example.com/v1"]) {
      const before = k.calls.length;
      expect(await failed(address)).toMatchObject({ at: "address" });
      expect(k.calls.length).toBe(before);
    }
    expect((await k.get()).connections).toEqual([]);
    expect(k.heard.filter((e) => e.type === "ai_connections.changed")).toEqual([]);

    // One that is added, changed to a key that is refused, tested, removed.
    const id = (await k.add("Acme", s.address, { sealed: k.sealed(KEY) })).connection!.id;
    const set = await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, sealed: k.sealed(bad) });
    expect(set).toMatchObject({ failure: { at: "key" }, connection: { hasKey: true, address: s.address } });
    expect(connectionKey(k.machines.get("lab-a")!.home, id)?.value).toBe(KEY);
    k.machines.get("lab-b")!.up = false;
    await k.call("ai_connection_set", { connectionId: id, sealed: k.sealed(KEY) });
    await k.call("ai_connection_test", { connectionId: id });
    await k.call("ai_connection_remove", { connectionId: id });
    await k.call("ai_connection_test", { connectionId: id }).catch((e) => k.said.push(`${e.message} ${e.fix} ${e.stack}`));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  const rows = k.hub.db.conn.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%'").all().map(({ name }) => k.hub.db.conn.query(`SELECT * FROM "${name}"`).all());
  for (const where of [k.said, k.heard, logged, rows]) expect(JSON.stringify(where)).not.toContain("marked-key");
  expect(k.heard.some((e) => e.type === "ai_connections.changed")).toBe(true);
});

test("a member reads endpoints and changes none", async () => {
  const k = rig();
  const { id } = await added(k, "Acme");
  const before = await k.get();
  expect(await k.get(MEMBER)).toEqual({ ...before, canEdit: false });
  const changes: [string, object][] = [
    ["ai_connection_add", { name: "Mine", address: "https://models.example.com/v1" }],
    ["ai_connection_set", { connectionId: id, name: "Mine" }],
    ["ai_connection_test", { connectionId: id }],
    ["ai_connection_model_add", { connectionId: id, id: "x", context: 64_000 }],
    ["ai_connection_model_set", { connectionId: id, id: KIMI, enabled: false }],
    ["ai_connection_model_remove", { connectionId: id, id: KIMI }],
    ["ai_connection_remove", { connectionId: id }],
  ];
  const asked = k.calls.length;
  for (const [tool, input] of changes) {
    await expect(k.call(tool, input, MEMBER)).rejects.toThrow("lacks the admin role");
    await expect(k.call(tool, input, { ...MEMBER, grants: OWNER.grants })).rejects.toThrow("Only the workspace's owners and admins");
  }
  expect(k.calls.length).toBe(asked);
  expect(await k.get()).toEqual(before);
});

test("a model without tools, or without a context an agent can work in, can't be switched on", async () => {
  const k = rig();
  const { id } = await added(k, "Acme", {}, { models: [...LISTED, { id: "a/no-tools", context_length: 128_000, supported_parameters: ["max_tokens"] }, { id: "a/small", context_length: 8_192 }] });
  const on = (model: string, more: object = {}) => k.call("ai_connection_model_set", { connectionId: id, id: model, enabled: true, ...more });
  await expect(on("a/no-tools")).rejects.toThrow("can't call tools");
  await expect(on("a/small")).rejects.toThrow("at least 32,000 tokens");
  await expect(on(GPT)).rejects.toThrow("set its context size first");
  await expect(on(GPT, { context: 31_999 })).rejects.toThrow("at least 32,000 tokens");
  await on(GPT, { context: 32_000, efforts: ["high", "low"] });
  expect((await k.get()).connections[0]!.models).toMatchObject([{ id: GPT, enabled: true, context: 32_000, contextSet: true, efforts: ["low", "high"], effortsSet: true }]);
  // What a person set outlives the next test.
  await k.call("ai_connection_test", { connectionId: id });
  expect((await k.get()).connections[0]!.models).toMatchObject([{ id: GPT, enabled: true, context: 32_000, efforts: ["low", "high"] }]);
});

test("one model ID on two endpoints stays two models, and neither is its maker's", async () => {
  const k = rig();
  const acme = await added(k, "Acme", { [GPT]: 200_000 });
  const bolt = await added(k, "Bolt", { [GPT]: 100_000 });
  const { models } = await k.call<AiPicksGetOutput>("ai_picks_get", {});
  const both = models.filter((m) => m.connection?.model === GPT);
  expect(both.map((m) => [m.id, m.company, m.connection!.name])).toEqual([
    [acme.ref(GPT), connectionCompany(acme.id), "Acme"],
    [bolt.ref(GPT), connectionCompany(bolt.id), "Bolt"],
  ]);
  const profiles = [acme, bolt].map((e) => spawnProfile(k.hub, PROJECT, { kind: "write", model: e.ref(GPT), reasoning: "high" }));
  expect(new Set(profiles).size).toBe(2);
  for (const [e, name, context] of [[acme, "Acme", 200_000], [bolt, "Bolt", 100_000]] as const) {
    expect(launchConnection(k.hub, e.ref(GPT), "lab-a")).toMatchObject({ id: e.id, name, address: e.s.address, hasKey: true, model: { id: GPT, context } });
    expect(localUsageKey(e.ref(GPT))).toBe(`@${e.id}:local`);
  }
  // Switched off on one, it is still the other's; the bare ID is nobody's.
  await k.call("ai_connection_model_set", { connectionId: acme.id, id: GPT, enabled: false });
  expect(() => spawnProfile(k.hub, PROJECT, { kind: "write", model: acme.ref(GPT) })).toThrow("isn't switched on");
  expect(spawnProfile(k.hub, PROJECT, { kind: "write", model: bolt.ref(GPT), reasoning: "high" })).toBe(profiles[1]!);
  expect(() => spawnProfile(k.hub, PROJECT, { kind: "write", model: GPT })).toThrow();
});

test("removing an endpoint a bot is pinned to: the pick goes to Auto and says which model it was, never another endpoint's", async () => {
  const k = rig();
  const acme = await added(k, "Acme");
  const bolt = await added(k, "Bolt");
  await k.call("ai_picks_set", { ...PROJECT, part: "agents", pick: { model: acme.ref(KIMI), reasoning: "high" } });
  await k.call("ai_picks_set", { ...PROJECT, part: "leads", pick: { model: bolt.ref(KIMI), reasoning: "high" } });
  expect(runsOn(k.hub, PROJECT, "agents").model).toBe(acme.ref(KIMI));
  expect(launchConnection(k.hub, acme.ref(KIMI), "lab-a")).toMatchObject({ name: "Acme" });
  const out = await k.call<AiConnectionsGetOutput>("ai_connection_remove", { connectionId: acme.id });
  expect(out.connections.map((c) => c.name)).toEqual(["Bolt"]);
  expect(out.next).toContain("Acme is removed. Now on Auto, as they ran on it: ");
  const view = await k.call<AiPicksGetOutput>("ai_picks_get", PROJECT);
  expect(view.bot).toMatchObject({ leads: { model: bolt.ref(KIMI) } });
  expect(view.lost).toEqual([{ bot: true, part: "agents", was: "Kimi K3 on Acme" }]);
  expect(runsOn(k.hub, PROJECT, "agents").model).not.toBe(bolt.ref(KIMI));
  // Work that was to start on it is refused in plain words, and every machine forgot the key.
  expect(launchConnection(k.hub, acme.ref(KIMI), "lab-a")).toMatchObject({ message: `The endpoint ${KIMI} ran on was removed.` });
  for (const m of k.machines.values()) {
    expect(connectionKey(m.home, acme.id)).toBeUndefined();
    expect(connectionKey(m.home, bolt.id)?.value).toBe(KEY);
  }
  // The next pick clears the line.
  await k.call("ai_picks_set", { ...PROJECT, part: "agents", pick: { auto: true } });
  expect((await k.call<AiPicksGetOutput>("ai_picks_get", PROJECT)).lost).toBeUndefined();
});

test("a saved endpoint that lists no models now takes a typed one with its address and key as they are", async () => {
  const k = rig();
  const { id, s } = await added(k, "Acme", {});
  s.set = { key: KEY, kinds: ["chat"], unlisted: ["house-model"] };
  expect(await k.call<AiConnectionSetOutput>("ai_connection_test", { connectionId: id })).toMatchObject({ needsModel: true });
  const set = (model: string) => k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, name: "Acme", address: s.address, model: { id: model, context: 64_000 } });
  expect((await set("other")).failure).toMatchObject({ at: "model" });
  expect((await set("house-model")).connection).toMatchObject({ hasKey: true, models: [{ id: "house-model", enabled: true, context: 64_000 }] });
  expect(connectionKey(k.machines.get("lab-a")!.home, id)).toEqual({ value: KEY, endpoint: s.address });
});

test("re-enable a model entered in Test again after a second recovery", async () => {
  const k = rig();
  const { id, s, ref } = await added(k, "Acme", { [GPT]: 64_000 });
  const limit = () => noteRun(k.hub, { seq: 1, at: "2026-11-08T11:00:00.000Z", type: "thread.usage_limited", summary: "", data: { model: ref(GPT), error: { class: "rate_limit", message: "429" } } } as unknown as HubEvent);
  const switched = (enabled: boolean) => k.call<AiConnectionSetOutput>("ai_connection_model_set", { connectionId: id, id: GPT, enabled });
  const again = () => k.call<AiConnectionSetOutput>("ai_connection_test", { connectionId: id });
  limit();
  await switched(false);
  s.set = { key: KEY, kinds: ["chat"], unlisted: [GPT] };
  expect(await again()).toMatchObject({ needsModel: true });
  const typed = (await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, name: "Acme", address: s.address, model: { id: GPT, context: 64_000 } })).connection!;
  expect(typed).toMatchObject({ listed: 0, models: [{ id: GPT, enabled: true, typed: true }] });
  limit();
  expect((await k.get()).connections[0]!.problem).toMatchObject({ kind: "limit" });
  expect((await again()).connection!.models[0]!.gone).toBeUndefined();
  await switched(false);
  expect((await switched(true)).connection!.models[0]).toMatchObject({ id: GPT, enabled: true });
});

test("Test and save checks the saved key when the address stays the same", async () => {
  const k = rig();
  const { id, s } = await added(k, "Acme");
  // As the form sends it: the address as it is, no key typed.
  const save = (name = "Acme") => k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, name, address: s.address });
  // It passes: what the endpoint lists now is read, and a machine that is offline keeps its key.
  s.set.models = [...LISTED, { ...LISTED[0]!, id: "acme/new" }];
  k.machines.get("lab-b")!.up = false;
  const saved = (await save("Acme EU")).connection!;
  expect(saved).toMatchObject({ name: "Acme EU", hasKey: true, models: [{ id: KIMI, enabled: true }] });
  expect(saved.missingOn).toBeUndefined();
  expect((await k.call<AiConnectionModelsGetOutput>("ai_connection_models_get", { connectionId: id })).models.map((m) => m.id)).toContain("acme/new");
  k.machines.get("lab-b")!.up = true;
  // The provider revokes the key: nothing is saved, and the endpoint's own row says so.
  s.set.key = "rotated-key";
  const refused = await save("Acme");
  expect(refused.failure).toMatchObject({ at: "key" });
  expect(refused.connection).toMatchObject({ name: "Acme EU", problem: { kind: "key", text: "Acme EU refuses the key" } });
  expect((await k.get()).connections[0]).toMatchObject({ name: "Acme EU", problem: { kind: "key" } });
  // A name alone asks for no test.
  const asked = s.asked.length;
  expect((await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, name: "Acme" })).connection!.name).toBe("Acme");
  expect(s.asked.length).toBe(asked);
  s.set.key = KEY;
  expect((await save()).connection!.problem).toBeUndefined();
  // One model the key may not use says nothing of the key.
  s.set.refuses = { status: 403, body: { error: { message: "Not allowed" } } };
  expect((await k.call<AiConnectionSetOutput>("ai_connection_model_add", { connectionId: id, id: "acme/tuned", context: 64_000 })).failure).toBeDefined();
  expect((await k.get()).connections[0]!.problem).toBeUndefined();
});

test("a key typed anew and refused leaves the saved one's row as it was", async () => {
  const k = rig();
  const { id, s } = await added(k, "Acme");
  const out = await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, name: "Acme", address: s.address, sealed: k.sealed("a-wrong-key") });
  expect(out.failure).toMatchObject({ at: "key" });
  expect(out.connection!.problem).toBeUndefined();
});

test("another key or address is tested before it is saved; a machine that joins later gets the key", async () => {
  const k = rig();
  const { id, s } = await added(k, "Acme");
  const renamed = await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, name: "Acme two" });
  expect(renamed.connection!.name).toBe("Acme two");
  const asked = s.asked.length;
  const moved = k.endpoint({ key: KEY, kinds: ["messages"], models: LISTED });
  // The saved key goes to no other host: it is typed again for one.
  const kept = await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, address: moved.address });
  expect(kept).toMatchObject({ connection: { address: s.address }, failure: { at: "key", text: `Type the key for ${new URL(moved.address).host}: the saved one goes only to ${new URL(s.address).host}` } });
  expect(moved.asked).toEqual([]);
  expect(connectionKey(k.machines.get("lab-a")!.home, id)).toEqual({ value: KEY, endpoint: s.address });
  const at = await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, address: moved.address, sealed: k.sealed(KEY) });
  expect(at.connection).toMatchObject({ address: moved.address, kinds: ["messages"], hasKey: true, models: [{ id: KIMI, enabled: true }] });
  expect(s.asked.length).toBe(asked);
  expect(connectionKey(k.machines.get("lab-b")!.home, id)).toEqual({ value: KEY, endpoint: moved.address });
  moved.set.key = "another-key";
  k.machines.get("lab-b")!.up = false;
  const swapped = await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, sealed: k.sealed("another-key") });
  expect(swapped.connection!.missingOn).toEqual(["lab-b"]);
  expect(launchConnection(k.hub, `@${id}/${KIMI}`, "lab-b")).toMatchObject({ message: "lab-b doesn't have the key of Acme two yet." });
  k.machines.get("lab-b")!.up = true;
  await k.call("ai_connection_test", { connectionId: id });
  for (let n = 0; n < 100 && (await k.get()).connections[0]!.missingOn !== undefined; n++) await Bun.sleep(10);
  expect((await k.get()).connections[0]!.missingOn).toBeUndefined();
  expect(connectionKey(k.machines.get("lab-b")!.home, id)?.value).toBe("another-key");
  const none = k.endpoint({ kinds: ["chat"], models: LISTED });
  expect((await k.call<AiConnectionSetOutput>("ai_connection_set", { connectionId: id, address: none.address, noKey: true })).connection).toMatchObject({ hasKey: false });
  expect(connectionKey(k.machines.get("lab-a")!.home, id)).toBeUndefined();
});

test("a typed ID beside a list: tried, switched on, removed again; a listed one is only switched off", async () => {
  const k = rig();
  const { id, ref } = await added(k, "Acme", {}, { unlisted: ["acme/preview"] });
  const gone = await k.call<AiConnectionAddOutput>("ai_connection_model_add", { connectionId: id, id: "acme/none", context: 64_000 });
  expect(gone.failure).toMatchObject({ at: "model" });
  await k.call("ai_connection_model_add", { connectionId: id, id: "acme/preview", context: 64_000 });
  await k.call("ai_picks_set", { part: "agents", pick: { model: ref("acme/preview"), reasoning: "low" } });
  await expect(k.call("ai_connection_model_remove", { connectionId: id, id: KIMI })).rejects.toThrow("Acme lists Kimi K3 itself");
  await k.call("ai_connection_model_remove", { connectionId: id, id: "acme/preview" });
  expect(picks(k.hub).lost(undefined)).toEqual([{ part: "agents", was: "acme/preview on Acme" }]);
  expect(() => spawnProfile(k.hub, PROJECT, { kind: "write", model: ref("acme/preview") })).toThrow("was removed");
});

test("Auto takes an added model only once it is switched on, and the lead's list names its endpoint", async () => {
  const k = rig();
  const { id, ref } = await added(k, "Acme", {});
  expect(runsOn(k.hub, PROJECT, "agents").model.startsWith("@")).toBe(false);
  await k.call("ai_connection_model_set", { connectionId: id, id: KIMI, enabled: true });
  const text = JSON.stringify(leadModels(k.hub, PROJECT));
  expect(text).toContain(ref(KIMI));
  expect(text).toContain("Acme");
});

test("an added model is offered only where a machine online can run it", async () => {
  const k = rig();
  for (const m of k.machines.values()) m.runs = false;
  const { id, ref } = await added(k, "Acme", {});
  const on = await k.call<{ next?: string }>("ai_connection_model_set", { connectionId: id, id: KIMI, enabled: true });
  expect(on.next).toContain("once fleetd on a machine can run it");
  const offers = async () => (await k.call<AiPicksGetOutput>("ai_picks_get", {})).models.some((m) => m.id === ref(KIMI));
  const pick = () => k.call("ai_picks_set", { part: "agents", pick: { model: ref(KIMI), reasoning: "high" } });
  expect(await offers()).toBe(false);
  expect(JSON.stringify(leadModels(k.hub, PROJECT))).not.toContain(ref(KIMI));
  await expect(pick()).rejects.toThrow("no machine online can run it yet");
  expect(() => spawnProfile(k.hub, PROJECT, { kind: "write", model: ref(KIMI) })).toThrow("no machine online can run it yet");
  // Nor while none is online: what one could run isn't known then.
  for (const m of k.machines.values()) m.up = false;
  expect(await offers()).toBe(false);
  await expect(pick()).rejects.toThrow("no machine online can run it yet");
  for (const m of k.machines.values()) m.up = true;
  k.machines.get("lab-b")!.runs = true;
  expect(await offers()).toBe(true);
  await pick();
});

test("setup's model step is done with an added endpoint alone, once a machine online can run a model of it that is on", async () => {
  const k = rig();
  const read = (checks: DoctorCheck[]) => readSteps(guides("http://devbox:4790"), checks).find((s) => s.id === "claude")!;
  const step = () => read(doctor(k.hub).setupChecks());
  const { id } = await added(k, "Acme", {});
  expect(step().status).not.toBe("done");
  await k.call("ai_connection_model_set", { connectionId: id, id: KIMI, enabled: true });
  expect(step()).toMatchObject({ status: "done", way: "an added endpoint", said: "Acme has a model switched on that a machine here can run." });
  for (const m of k.machines.values()) m.runs = false;
  expect(step().status).not.toBe("done");
  // A provider alone does it as before.
  const key = { updatedAt: "x", sealedOn: MACHINES.map((machineId) => ({ machineId, fingerprint: "ab" })), lastTest: { at: "x", machineId: "lab-a", ok: true } };
  expect(read(modelChecks({ configured: true, machines: MACHINES, hubApi: key }))).toMatchObject({ status: "done", way: "the workspace's API key" });
});

test("the built-in providers' switch refuses an endpoint's model", async () => {
  const k = rig();
  const { ref } = await added(k, "Acme");
  await expect(k.call("ai_model_set", { model: ref(KIMI), enabled: false })).rejects.toThrow("switched on its endpoint");
  expect(k.hub.db.conn.query("SELECT count(*) AS n FROM ai_models").get()).toEqual({ n: 0 });
});

test("a model the endpoint no longer lists can be removed, whatever a person set on it", async () => {
  const k = rig();
  const { id, s } = await added(k, "Acme", { [GPT]: 64_000 });
  s.set.models = LISTED.slice(0, 1);
  await k.call("ai_connection_test", { connectionId: id });
  expect((await k.get()).connections[0]!.models).toMatchObject([{ id: GPT, gone: true }]);
  await k.call("ai_connection_model_remove", { connectionId: id, id: GPT });
  await k.call("ai_connection_test", { connectionId: id });
  expect((await k.get()).connections[0]!.models).toEqual([]);
});

test("a run's end is kept on its endpoint's own row, and the next good one clears it", async () => {
  const k = rig();
  const acme = await added(k, "Acme");
  const bolt = await added(k, "Bolt");
  const run = (type: string, model: string, error?: { class: string; message: string }, more: object = {}) =>
    noteRun(k.hub, { seq: 1, at: "2026-11-08T11:00:00.000Z", type, summary: "", data: { model, ...(error ? { error } : {}), ...more } } as unknown as HubEvent);
  const problems = async () => (await k.get()).connections.map((c) => c.problem?.text);
  run("thread.failed", acme.ref(KIMI), { class: "auth", message: "401" });
  expect(await problems()).toEqual(["Acme refuses the key", undefined]);
  run("thread.usage_limited", bolt.ref(KIMI), { class: "rate_limit", message: "429" }, { resumeAt: "2026-11-08T12:00:00.000Z" });
  expect(await problems()).toEqual(["Acme refuses the key", "Bolt is at its limit"]);
  run("thread.completed", acme.ref(KIMI));
  expect(await problems()).toEqual([undefined, "Bolt is at its limit"]);
  run("thread.completed", "claude-opus-5-6");
  await k.call("ai_connection_test", { connectionId: bolt.id });
  expect(await problems()).toEqual([undefined, undefined]);
  run("thread.failed", acme.ref(KIMI), { class: "invalid_request", message: `Acme doesn't know the model ${KIMI}: The model does not exist` });
  const [a, b] = (await k.get()).connections;
  expect(a!.models).toMatchObject([{ id: KIMI, enabled: true, gone: true }]);
  expect(b!.models[0]!.gone).toBeUndefined();
  expect((await k.call<AiPicksGetOutput>("ai_picks_get", {})).models.find((m) => m.id === acme.ref(KIMI))).toMatchObject({ refused: "Acme no longer lists it" });
});

test("an agent that died on an endpoint waits for that endpoint, by its name", async () => {
  const k = rig();
  const acme = await added(k, "Acme");
  const bolt = await added(k, "Bolt");
  const died = (model: string, error: object) => death("thread.failed", { endCause: "failed", error, model }, "lab-a", undefined, (m) => servedBy(k.hub, m));
  const [a, b] = [acme, bolt].map((e) => died(e.ref(KIMI), { class: "overloaded", message: "503" }));
  expect(a!.text).toBe("Acme was overloaded");
  expect(b!.text).toBe("Bolt was overloaded");
  expect(a!.signature).not.toBe(b!.signature);
  expect(died(acme.ref(GPT), { class: "network", message: "ECONNREFUSED" }).text).toBe("Acme couldn't be reached");
});

test("a workspace whose only provider is an endpoint needs no Claude on its machines", async () => {
  const k = rig();
  expect(joinUses(k.hub.db)).toMatchObject({ models: ["claude"], claudeLogin: true });
  const { id } = await added(k, "Acme");
  expect(usesClaude(k.hub.db)).toBe(false);
  expect(joinUses(k.hub.db)).toEqual({ models: [], gh: false });
  await k.call("ai_connection_remove", { connectionId: id });
  expect(usesClaude(k.hub.db)).toBe(true);
});

test("the audit log says who changed which endpoint", async () => {
  const k = rig();
  const { id } = await added(k, "Acme");
  await k.call("ai_connection_set", { connectionId: id, name: "Bolt", sealed: k.sealed(KEY) });
  await k.call("ai_connection_remove", { connectionId: id });
  const rows = k.hub.db.conn.query<{ actor_name: string; summary: string }, []>("SELECT actor_name, summary FROM audit_log ORDER BY n").all();
  expect(new Set(rows.map((r) => r.actor_name))).toEqual(new Set(["Own"]));
  expect(rows.map((r) => r.summary)).toMatchInlineSnapshot(`
    [
      "Connected the model endpoint Acme",
      "Switched moonshotai/kimi-k3 on the model endpoint Acme on",
      "Changed the model endpoint Acme's key and name to Bolt",
      "Disconnected the model endpoint Bolt",
    ]
  `);
});

test("a lead starts an agent on exactly the chosen endpoint and cannot name an unavailable model", async () => {
  const k = rig();
  const { hub } = k;
  const raw = "openai/gpt-oss-20b";
  const set = { models: [{ ...LISTED[0], id: raw }] };
  await added(k, "First", { [raw]: undefined }, set);
  const { ref } = await added(k, "Second", { [raw]: undefined }, set);
  const { workstreamId } = workstream(hub, PROJECT, "Report");
  turnFor(hub, PROJECT);
  slots(hub).observeMachine(PROJECT.machineId, "devbox", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
  cleanups.push(() => time(hub).flush());
  const launches = launchNode(hub, PROJECT.machineId);
  link(hub).can = (_, cap) => cap === CAP_OPENCODE;
  tasks(hub).ports.isConnected = () => true;
  hub.area("policy", () => ({ get: async () => ({}) }));
  registerLeadCalls(hub);
  const spawn = (model: string, title: string) => leadCalls(hub).answer(PROJECT.machineId, {
    id: crypto.randomUUID(), callId: newCallId(1, crypto.randomUUID()), cwd: "/srv/shop", threadId: "th-lead",
    call: callOf("lead", "spawn_agent", { kind: "read", workstreamId, title, prompt: title, model, reasoning: "high" }) as LeadCall,
  });
  expect(await spawn(ref(raw), "Check the report")).toMatchObject({ result: { task: { state: "running" } } });
  expect(launches).toMatchObject([{ model: ref(raw), effort: "high", connection: { name: "Second", model: { id: raw } } }]);
  expect(await spawn(ref("missing"), "Check the figures")).toMatchObject({ error: { code: "invalid", message: expect.stringContaining("isn't switched on") } });
  expect(launches).toHaveLength(1);
});

test("a launch carries its endpoint without a key, and its effort is one the model takes now", async () => {
  const k = rig();
  const { ref } = await added(k, "Acme");
  const connection = launchConnection(k.hub, ref(KIMI), "lab-a");
  const input = { projectId: "p1", prompt: "Do it.", profile: "high", runtimeMode: "full-access", clientRequestId: "r1" } as const;
  const got = { title: "Do it", runner: "opencode", rules: { allow: [], deny: [] }, skills: [], prompt: "Do it.", connection } as never;
  const call = launchCall("lab-a", input, { model: [ref(KIMI), "medium"] }, got);
  expect(call).toMatchObject({ model: ref(KIMI), effort: "low", connection: { name: "Acme", kind: "chat", model: { id: KIMI, images: true, price: { input: 0.6 } } } });
  expect(JSON.stringify(call)).not.toContain(KEY);
  expect(connections(k.hub).all()).toHaveLength(1);
});

test("with an endpoint and no model on, Status and the held message say so and where; the message goes once one is on", async () => {
  const k = rig();
  // The first computer's Claude is logged out, the second has none.
  Object.assign(executors(k.hub), { cachedRunner: (m: string) => ({ login: m === "lab-a" ? "logged_out" : "unknown" }) });
  const { id } = await added(k, "Acme", {});
  const row = async () => (await k.call<{ rows: any[] }>("status_get", {})).rows.find((r) => r.projectRef.projectId === PROJECT.projectId);
  const where = "No model is switched on. Switch one on in Settings › AI & models";
  expect(await row()).toMatchObject({ state: "blocked", blockedReason: expect.stringContaining(where), blockedFix: "switch_on_model" });
  const sent = await k.call<{ message: { messageId: string }; leadWaiting?: string }>("chat_send", { projectRef: PROJECT, text: "Fix the count", clientRequestId: "ask-1" });
  expect(sent.leadWaiting).toStartWith(where);
  expect(sent.leadWaiting).toContain("goes in by itself");

  start(k.hub, { sleep: () => new Promise(() => {}) });
  void runChat(k.hub);
  const launched: string[] = [];
  Object.assign(leadWiring(k.hub).ports, { isOnline: () => true, launch: async (_m: string, input: { prompt: string }) => (launched.push(input.prompt), "lead-1") });
  await k.call("ai_connection_model_set", { connectionId: id, id: KIMI, enabled: true });
  const until = Date.now() + 3_000;
  while (launched.length === 0 && Date.now() < until) await Bun.sleep(10);
  expect(launched[0]).toContain("Fix the count");
  expect((await row()).state).not.toBe("blocked");
});
