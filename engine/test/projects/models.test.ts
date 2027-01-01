// The models a profile may pick, from the team's own Claude API key, with two instances on one database: asked of a
// node that holds the key (`claude_models`), linked to the other instance, at most once per ten minutes per instance,
// again at once when the key changes, fleetd's own list while no linked machine can list or the API refused, and
// another team's key never anyone else's.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AiPicksGetOutput, ProfilesListOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_MODELS, CAP_GROK_MODELS, CAP_XAI_KEY } from "fleetd/shared/node_link";
import type { Instance } from "../../src/instance.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { CAP_PROVIDER_MODELS, grokBetaAllowed, invalidateServed, MODELS_FRESH_MS, MODELS_RETRY_MS, SERVED_GONE_MS, servedModels, unservedReason } from "../../src/projects/models.ts";
import { spawn } from "../../src/tasks/spawn.ts";
import { reviewModels } from "../../src/train/picked.ts";
import { database, instance, key, mcpClient, project, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
const warned: string[] = [];
const warn = console.warn;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  console.warn = (...said: unknown[]) => void warned.push(said.join(" "));
});
beforeEach(() => resetBeat(one, two));
afterAll(async () => {
  console.warn = warn;
  for (const node of nodes) node.close();
  await stopTeamsCluster(teams, db, one, two);
});

/** A node that holds the team's API key: answers `claude_models` as node/actions does, with what it is set to say. */
class Machine {
  asked = 0;
  answer: { models: { id: string; displayName?: string }[]; error?: string } = { models: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5" }, { id: "claude-test-1" }] };
  byProvider: Partial<Record<string, { grokBeta?: { access: boolean; expiresAtMs: number }; models: { id: string; displayName?: string }[]; error?: string }>> = {};
  /** Its answers wait for this, when set: a key's Models API that is slow to answer. */
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
    readonly capabilities = [CAP_CLAUDE_MODELS],
  ) {}

  async link(n: number): Promise<this> {
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities: this.capabilities, enrollToken: await this.t.code(this.machineId) });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame & { call?: { op?: string; provider?: string } };
      if (frame.t !== "session_call") return;
      // A spawn's policy file is refused at once, so a spawn past its model checks ends there.
      if (frame.call?.op === "read_file") {
        this.node.send({ t: "session_reply", id: frame.id, result: { err: { message: `${frame.call?.op} answered by no one here` } } } as never);
        return;
      }
      if (frame.call?.op !== "claude_models") return;
      this.asked++;
      const reply = (frame.call.provider ? this.byProvider[frame.call.provider] : undefined) ?? this.answer;
      this.node.send({ t: "session_reply", id: frame.id, result: { ok: { kind: "claude_models", ...reply } } });
    });
    await until(async () => {
      const link = await this.t.link(this.machineId);
      return (await this.t.machine(this.machineId))?.status === "online" && link?.runner && link.connection_id !== null;
    }, `${this.machineId} online`);
    return this;
  }
}

/** A team with an owner's device on each instance alone. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p-owner', 'Ada', 'owner', 0)`;
  const secret = await key(db, t.id, "owner", { role: "admin", human: true, person: "p-owner" });
  const on = [await mcpClient([one.httpPort], name, secret), await mcpClient([two.httpPort], name, secret)] as const;
  /** The team's API key, kept as held by `machines` (the claude accounts' row; the key itself is on the nodes). */
  const apiKey = async (machines: string[], endpoint?: string) => {
    const api = { sealedOn: machines.map((machineId) => ({ machineId, fingerprint: "ab12cd34" })), updatedAt: new Date(NOW).toISOString(), ...(endpoint ? { endpoint } : {}) };
    await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'hub', ${api}::jsonb)
      on conflict (team_id, account) do update set data = excluded.data`;
  };
  const list = (n: 0 | 1) => on[n].call<ProfilesListOutput>("profiles_list", {});
  return { t, on, apiKey, list };
}

test("one team's key lists nothing for another whose machine shares its name", async () => {
  const x = await a("left");
  const y = await a("right");
  const mx = await new Machine(x.t).link(0);
  const my = await new Machine(y.t).link(1);
  await x.apiKey(["devbox"]);
  mx.answer = { models: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5" }, { id: "claude-opus-4-6" }, { id: "claude-haiku-4-5-20251001" }] };
  const listed = await x.list(1);
  expect(listed.modelsFrom).toBe("api");
  // Each model the key lists with the levels Claude Code takes on it (fleetd/shared/efforts): Opus 4.6 has no Extra
  // high, Haiku 4.5 no effort at all.
  expect(Object.fromEntries(listed.models.filter((m) => m.id.startsWith("claude-")).map((m) => [m.id, m.efforts]))).toEqual({
    "claude-opus-5-5": ["low", "medium", "high", "xhigh", "max"],
    "claude-opus-4-6": ["low", "medium", "high", "max"],
    "claude-haiku-4-5-20251001": [],
  });
  expect((await y.list(0)).modelsFrom).toBe("builtin");
  expect([mx.asked, my.asked]).toEqual([1, 0]);
});

test("Grok 5 Beta needs the xAI key's current list, including when a spawn checks it again", async () => {
  const x = await a("grok-beta");
  const mx = await new Machine(x.t, "devbox", [CAP_XAI_KEY]).link(0);
  const model = "grok-5-beta";
  const ref = { machineId: "devbox", projectId: "p1" };
  await project(db, x.t.id, ref.machineId, ref.projectId);
  await db.admin`insert into claude_accounts (team_id, account, data) values (
    ${x.t.id}, 'xai', ${{ sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() }}::jsonb
  )`;
  await db.admin`insert into workstreams (team_id, n, machine_id, project_id, state, data) values (
    ${x.t.id}, 99, 'devbox', 'p1', 'open', ${{ workstreamId: "W99", projectRef: ref, title: "Test", state: "open" }}::jsonb
  )`;
  const start = () => spawn(one.service, x.t.id, ref, { workstreamId: "W99", kind: "read", title: "Try Grok", prompt: "hi", model, reasoning: "max" });
  mx.byProvider.xai = { models: [{ id: "grok-4.7" }, { id: model }] };
  expect((await x.list(0)).models.find(m => m.id === model)).toMatchObject({ efforts: ["low", "medium", "high", "max"] });
  await expect(start()).rejects.toThrow("read_file answered by no one here");
  mx.byProvider.xai = { models: [{ id: "grok-4.7" }] };
  clock.at += MODELS_FRESH_MS + 1;
  await expect(start()).rejects.toThrow("Grok 5 Beta is not served");
});

test("a Grok sign-in lists the beta per team and instance and loses it immediately on replacement", async () => {
  const x = await a("grok-signin");
  const mx = await new Machine(x.t, "devbox", [CAP_GROK_MODELS, CAP_XAI_KEY]).link(0);
  const connect = async (fingerprint: string) => {
    const data = { connectedAt: new Date(clock.now()).toISOString(), plan: "Grok Build", sealedOn: [{ machineId: "devbox", fingerprint }] };
    await db.admin`insert into model_accounts (team_id, provider, account, data) values (${x.t.id}, 'xai', 'p-owner', ${data}::jsonb)
      on conflict (team_id, provider, account) do update set data = excluded.data`;
  };
  await connect("first");
  const model = "grok-5-beta";
  const list = async (n: 0 | 1) => (await x.list(n)).models.map(m => m.id);
  const launch = () => grokBetaAllowed(one.service, x.t.id, { kind: "person", personId: "p-owner" });
  // An old node's key response cannot confirm access for a sign-in.
  mx.byProvider.xai = { models: [{ id: model }] };
  expect(await list(0)).not.toContain(model);
  clock.at += MODELS_RETRY_MS;
  const expiresAtMs = clock.now() + 500;
  mx.byProvider.xai = { models: [], grokBeta: { access: true, expiresAtMs } };
  expect(await list(0)).toContain(model);
  expect(await launch()).toBe(true);
  expect(await list(1)).toContain(model);
  expect(mx.asked).toBe(3);
  await db.admin`insert into claude_accounts (team_id, account, data) values (
    ${x.t.id}, 'xai', ${{ sealedOn: [{ machineId: "devbox", fingerprint: "key" }], updatedAt: new Date(clock.now()).toISOString() }}::jsonb
  )`;
  mx.byProvider.xai.models = [{ id: "grok-4.7" }];
  expect(await list(0)).toContain(model);
  expect(await grokBetaAllowed(one.service, x.t.id, { kind: "hub" })).toBe(false);
  clock.at = expiresAtMs;
  expect(await launch()).toBe(false);
  await connect("next");
  mx.byProvider.xai = { models: [], grokBeta: { access: false, expiresAtMs: clock.now() + MODELS_FRESH_MS } };
  expect(await list(1)).not.toContain(model);
  expect(await list(0)).toContain("grok-4.7");
  expect(await launch()).toBe(false);
});

test("one answer from a proxy cooling its only Codex account, or a failed ask, never refuses Astra; a model really gone drops after its grace", async () => {
  const x = await a("cooling");
  const mx = await new Machine(x.t, "devbox", [CAP_PROVIDER_MODELS]).link(0);
  mx.byProvider.openai = { models: [{ id: "gpt-6.3-astra" }, { id: "gpt-6.2-sol" }] };
  await db.admin`insert into claude_accounts (team_id, account, data) values (
    ${x.t.id}, 'openai', ${{ endpoint: "http://proxy.devbox.test:8317/v1", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() }}::jsonb
  )`;
  // As a train review asks: `checked`, waiting for the key's answer.
  const served = async () => (await servedModels(one.service, x.t.id, { providers: ["openai"], checked: true })).openai;
  const ids = async () => [...((await served()) ?? [])].sort();
  expect(await ids()).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"]);

  // A proxy may leave every model of an account it is cooling down out of its list: the list goes stale while
  // Codex cools down, and the answer lacks both, yet Astra is still served.
  mx.byProvider.openai = { models: [{ id: "claude-opus-5-5" }] };
  clock.at += MODELS_FRESH_MS + 1;
  expect(await ids()).toEqual(["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra"]);
  expect(unservedReason("gpt-6.3-astra", { openai: await served() })).toBeUndefined();

  // A failed ask keeps the last list, and is asked again a minute later rather than ten.
  mx.byProvider.openai = { models: [], error: "no healthy upstream" };
  clock.at += MODELS_RETRY_MS;
  expect(await ids()).toEqual(["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra"]);
  const before = mx.asked;
  clock.at += MODELS_RETRY_MS;
  await ids();
  expect(mx.asked).toBe(before + 1);

  // Astra comes back; Sol stays missing past its grace and is no longer served.
  mx.byProvider.openai = { models: [{ id: "claude-opus-5-5" }, { id: "gpt-6.3-astra" }] };
  clock.at += MODELS_RETRY_MS;
  expect(await ids()).toEqual(["claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra"]);
  clock.at += SERVED_GONE_MS;
  expect(await ids()).toEqual(["claude-opus-5-5", "gpt-6.3-astra"]);
  expect(unservedReason("gpt-6.2-sol", { openai: await served() })).toBe("GPT-6.2 Sol is not served by this workspace's OpenAI endpoint");
});

test("a model the Gemini proxy stops serving is omitted from pickers and lead prompts and refused up front by spawn", async () => {
  const x = await a("served");
  const mx = await new Machine(x.t, "devbox", [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_MODELS, CAP_PROVIDER_MODELS]).link(0);
  mx.byProvider.google = {
    models: [
      { id: "gemini-4-neon-high" },
      { id: "gemini-4-hydrogen-high" },
      { id: "gemini-pro-orchestrator-argon" },
    ],
  };
  await db.admin`insert into claude_accounts (team_id, account, data) values (
    ${x.t.id},
    'gemini',
    ${{ endpoint: "http://proxy.devbox.test:8317", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() }}::jsonb
  )`;
  await project(db, x.t.id, "devbox", "p1");
  await db.admin`update projects set data = ${{ machineId: "devbox", projectId: "p1", title: "Bot p1", workspaceRoot: "/work/p1", kind: "project", repos: [] }}::jsonb
    where team_id = ${x.t.id} and project_id = 'p1'`;

  // Hydrogen starts off (Settings › AI's models): an admin switches it on.
  await x.on[0].call("ai_model_set", { model: "gemini-4-hydrogen", enabled: true });
  // Pickers (ai_picks_get) drop unserved gemini-4-argon and gemini-3.8-flash, keeping served Gemini models.
  const got = await x.on[0].call<AiPicksGetOutput>("ai_picks_get", { machineId: "devbox", projectId: "p1" });
  expect(got.models.filter((m) => m.company === "google").map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-4-hydrogen"]);

  // Pinning an unserved model via ai_picks_set is refused.
  const pinRefused = await x.on[0].call<{ refused?: { code: string; message: string } }>("ai_picks_set", {
    machineId: "devbox",
    projectId: "p1",
    part: "agents",
    pick: { model: "gemini-4-argon", reasoning: "high" },
  });
  expect(pinRefused.refused?.code).toBe("invalid");
  expect(pinRefused.refused?.message).toContain("Gemini 4 Argon is not served by this workspace's Gemini endpoint");

  // Lead prompt omits gemini-4-argon and offers gemini-4-neon and gemini-4-hydrogen.
  const launched: string[] = [];
  const prevStarts = ports(one.service).starts;
  ports(one.service).starts = {
    ...STARTS,
    launch: async (_service, _team, _machineId, input) => {
      launched.push(input.systemPrompt ?? "");
      return "th-served-1";
    },
  };
  try {
    await x.on[0].call("lead_start", { machineId: "devbox", projectId: "p1" });
  } finally {
    ports(one.service).starts = prevStarts;
  }
  expect(launched[0]).toContain("`gemini-4-neon`");
  expect(launched[0]).toContain("`gemini-4-hydrogen`");
  expect(launched[0]).not.toContain("gemini-4-argon");

  // spawn refuses an unserved model up front (write/read and review on a pinned unserved model) without creating a task.
  await db.admin`insert into workstreams (team_id, n, machine_id, project_id, state, data) values (
    ${x.t.id}, 99, 'devbox', 'p1', 'open',
    ${{ workstreamId: "W99", projectRef: { machineId: "devbox", projectId: "p1" }, title: "Fix routing", state: "open", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }}::jsonb
  )`;
  await expect(
    spawn(one.service, x.t.id, { machineId: "devbox", projectId: "p1" }, {
      workstreamId: "W99",
      kind: "read",
      title: "Try argon",
      prompt: "hi",
      model: "gemini-4-argon",
    }),
  ).rejects.toThrow(/Not spawned: Gemini 4 Argon is not served by this workspace's Gemini endpoint/);
  expect(await db.admin`select n from tasks where team_id = ${x.t.id}`).toEqual([]);

  // A pinned unserved Agents pick is also refused on review spawns.
  await db.admin`insert into ai_picks (team_id, machine_id, project_id, part, model, fast, effort) values (${x.t.id}, 'devbox', 'p1', 'agents', 'gemini-4-argon', 0, 'high')`;
  await expect(
    spawn(one.service, x.t.id, { machineId: "devbox", projectId: "p1" }, {
      workstreamId: "W99",
      kind: "review",
      title: "Review on pinned argon",
      prompt: "hi",
    }),
  ).rejects.toThrow(/Not spawned: Gemini 4 Argon is not served by this workspace's Gemini endpoint/);
  expect(await db.admin`select n from tasks where team_id = ${x.t.id}`).toEqual([]);

  // Once the endpoint serves argon again and cache invalidates, argon is offered again.
  mx.byProvider.google = { models: [...mx.byProvider.google.models, { id: "gemini-4-argon-high" }] };
  invalidateServed(one.service, x.t.id, "google");
  const refreshed = await x.on[0].call<AiPicksGetOutput>("ai_picks_get", { machineId: "devbox", projectId: "p1" });
  expect(refreshed.models.filter((m) => m.company === "google").map((m) => m.id)).toContain("gemini-4-argon");

  // A model ID the workspace added runs as typed though the endpoint's list doesn't name it: pinned, named, or a review.
  await db.admin`insert into ai_models (team_id, model, fast, company, enabled, custom) values (${x.t.id}, 'antigravity/gemini-5-preview', 0, 'google', 1, 1)`;
  await db.admin`update ai_picks set model = 'antigravity/gemini-5-preview' where team_id = ${x.t.id} and part = 'agents'`;
  const ran = async (input: { kind: "read" | "review"; model?: string }): Promise<string> => {
    try {
      await spawn(one.service, x.t.id, { machineId: "devbox", projectId: "p1" }, { workstreamId: "W99", title: "On the added ID", prompt: "hi", ...input });
      return "spawned past its policy file";
    } catch (error) {
      return (error as Error).message;
    }
  };
  for (const input of [{ kind: "review" as const }, { kind: "read" as const }, { kind: "read" as const, model: "antigravity/gemini-5-preview" }]) {
    expect(await ran(input)).toContain("read_file answered by no one here");
  }
  expect(await ran({ kind: "read", model: "antigravity/gemini-5-other" })).toContain("not served");
});

test("Auto Leads skipping an unserved top model does not stick on leadRestart, and review panel skips unserved models", async () => {
  const x = await a("served-lead-and-panel");
  const mx = await new Machine(x.t, "devbox", [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_MODELS, CAP_PROVIDER_MODELS]).link(0);
  // Claude endpoint serves only Sonnet 5.5 (not Opus 5.6/5.5); Gemini endpoint serves only Hydrogen (not Neon).
  mx.answer = { models: [{ id: "claude-sonnet-5-5" }] };
  mx.byProvider.google = { models: [{ id: "gemini-4-hydrogen-high" }] };
  await x.apiKey(["devbox"]);
  await db.admin`insert into claude_accounts (team_id, account, data) values (
    ${x.t.id},
    'gemini',
    ${{ endpoint: "http://proxy.devbox.test:8317", sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() }}::jsonb
  )`;
  await project(db, x.t.id, "devbox", "p1");
  await db.admin`update projects set data = ${{
    machineId: "devbox",
    projectId: "p1",
    title: "Bot p1",
    workspaceRoot: "/work/p1",
    kind: "project",
    repos: [{ name: "web", path: "/work/p1/web", remote: "https://github.com/acme/web.git" }],
  }}::jsonb
    where team_id = ${x.t.id} and project_id = 'p1'`;

  // The endpoints serve none of the models on by default: an admin switches on what they serve.
  for (const model of ["claude-sonnet-5-5", "gemini-4-hydrogen"]) await x.on[0].call("ai_model_set", { model, enabled: true });
  const launchedProfiles: string[] = [];
  const prevStarts = ports(one.service).starts;
  ports(one.service).starts = {
    ...STARTS,
    launch: async (_service, _team, _machineId, input) => {
      launchedProfiles.push(input.profile);
      return "th-auto-sonnet";
    },
  };
  let started: { refused?: { code: string; message: string } };
  try {
    started = await x.on[0].call<{ refused?: { code: string; message: string } }>("lead_start", { machineId: "devbox", projectId: "p1" });
  } finally {
    ports(one.service).starts = prevStarts;
  }
  expect(started.refused).toBeUndefined();
  expect(launchedProfiles).toEqual(["claude-sonnet-5-5-high"]);

  // Immediately after launching on Auto's served fallback (Sonnet 5.5), ai_picks_get must not show leadRestart.
  const view = await x.on[0].call<AiPicksGetOutput>("ai_picks_get", { machineId: "devbox", projectId: "p1" });
  expect(view.autoLead).toEqual({ model: "claude-sonnet-5-5" });
  expect(view.leadRestart).toBeUndefined();

  const of = { projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1" };
  const choices = async () => {
    const served = await servedModels(one.service, x.t.id);
    const models = await one.service.db.transaction(x.t.id, (tx) => reviewModels(tx, of, served));
    return models.map((m) => m.id);
  };
  const models = await choices();
  expect(models).toContain("claude-sonnet-5-5");
  expect(models).toContain("gemini-4-hydrogen");
  expect(models).not.toContain("claude-opus-5-6");
  expect(models).not.toContain("claude-opus-5-5");
  expect(models).not.toContain("gemini-4-neon");
  mx.byProvider.google = { models: [{ id: "gemini-pro-orchestrator-argon" }] };
  invalidateServed(one.service, x.t.id, "google");
  expect(await choices()).not.toContain("gemini-4-hydrogen");
});
