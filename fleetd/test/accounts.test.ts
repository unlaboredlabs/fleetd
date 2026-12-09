// Ports crates/fleetd/src/hub/claude_accounts/tests.rs and onepassword/tests.rs against a fake node link.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { type Caller, Registry } from "../src/hub/api/registry.ts";
import { CONNECT_REFUSAL, forTask as claudeForTask, Setup, type Whose, whoseForLead } from "../src/hub/claude_accounts/index.ts";
import { forLaunch, threadKey } from "../src/hub/model_accounts/index.ts";
import { auditLog } from "../src/hub/audit/store.ts";
import { fakeNodePort, type Link } from "../src/hub/link/node_port.ts";
import { forTask as opForTask } from "../src/hub/onepassword/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { HubDb } from "../src/hub/store/db.ts";
import type { ClaudeRunsOn, ClaudeSubscription, HubRole } from "../src/shared/contracts.ts";

const sub = (machines: string[]): ClaudeSubscription => ({
  sealedOn: machines.map((machineId) => ({ machineId, fingerprint: "ab12cd34" })),
  connectedAt: "2026-11-08T10:00:00.000Z",
});
const api = (machines: string[]) => ({ ...sub(machines), updatedAt: "2026-11-08T10:00:00.000Z" });
const team = (over: Partial<Record<"hubApi" | "subscriptions" | "members", unknown>> = {}) =>
  new Setup(
    over.hubApi as never,
    { membersUseHubApi: (over.members as boolean | undefined) ?? true },
    (over.subscriptions as Map<string, ClaudeSubscription>) ?? new Map(),
    "p_aaaaaaaa",
    new Map<string, HubRole>([
      ["p_aaaaaaaa", "owner"],
      ["p_dddddddd", "admin"],
      ["p_bbbbbbbb", "member"],
      ["p_cccccccc", "member"],
    ]),
  );
const person = (id: string): Whose => ({ person: id });
const account = (who: string): ClaudeRunsOn =>
  who === "hub" ? { kind: "account", account: { kind: "hub" } } : { kind: "account", account: { kind: "person", personId: who } };
const refused = (r: ClaudeRunsOn) => (r.kind === "refused" ? r.message : `not refused: ${r.kind}`);

test("an order runs on its starter's account and never on anyone else's subscription", () => {
  const subs = new Map([
    ["p_aaaaaaaa", sub(["lab"])],
    ["p_cccccccc", sub(["lab"])],
  ]);
  let setup = team({ subscriptions: subs });
  expect(setup.runsOn(person("p_cccccccc"), "lab")).toEqual(account("p_cccccccc"));
  expect(refused(setup.runsOn(person("p_bbbbbbbb"), "lab"))).toBe(CONNECT_REFUSAL);
  expect(setup.runsOn({ hub: true }, "lab")).toEqual(account("p_aaaaaaaa"));
  setup = team({ subscriptions: subs, hubApi: api(["lab"]) });
  expect(setup.runsOn(person("p_bbbbbbbb"), "lab")).toEqual(account("hub"));
  expect(setup.runsOn({ hub: true }, "lab")).toEqual(account("hub"));
  expect(setup.runsOn(person("p_cccccccc"), "lab")).toEqual(account("p_cccccccc"));
});

test("a person's work runs on their own plan first, then the workspace's key; leads on the key, then the owner's plan", () => {
  const subs = new Map([
    ["p_aaaaaaaa", sub(["lab"])],
    ["p_cccccccc", sub(["lab"])],
  ]);
  // Plan and key both there: the plan, for its owner's own work only.
  const both = team({ subscriptions: subs, hubApi: api(["lab"]) });
  expect(both.runsOn(person("p_cccccccc"), "lab")).toEqual(account("p_cccccccc"));
  expect(both.runsOn(person("p_aaaaaaaa"), "lab")).toEqual(account("p_aaaaaaaa"));
  expect(both.runsOn(person("p_bbbbbbbb"), "lab")).toEqual(account("hub"));
  // Leads and automations: the key, else the owner's plan, as before.
  expect(both.runsOn({ hub: true }, "lab")).toEqual(account("hub"));
  expect(team({ subscriptions: subs }).runsOn({ hub: true }, "lab")).toEqual(account("p_aaaaaaaa"));
  // A plan gives the key to fall back on when the plan hits its limit, only while the key is theirs and on the machine.
  expect(both.keyFallback("p_cccccccc", "lab")).toBe(true);
  expect(both.keyFallback("p_cccccccc", "mac")).toBe(false);
  expect(team({ subscriptions: subs }).keyFallback("p_cccccccc", "lab")).toBe(false);
  const membersOff = team({ subscriptions: subs, hubApi: api(["lab"]), members: false });
  expect(membersOff.runsOn(person("p_cccccccc"), "lab")).toEqual(account("p_cccccccc"));
  expect(membersOff.keyFallback("p_cccccccc", "lab")).toBe(false);
  expect(membersOff.keyFallback("p_aaaaaaaa", "lab")).toBe(true);
});

test("the members switch turns the workspace's API off for members only", () => {
  const setup = team({ hubApi: api(["lab"]), members: false, subscriptions: new Map([["p_cccccccc", sub(["lab"])]]) });
  const bob = setup.runsOn(person("p_bbbbbbbb"), "lab");
  expect(bob.kind === "refused" && bob.message).toBe(CONNECT_REFUSAL);
  expect(bob.kind === "refused" && bob.fix).toContain("Members may not use the workspace's API");
  expect(setup.runsOn(person("p_cccccccc"), "lab")).toEqual(account("p_cccccccc"));
  expect(setup.runsOn(person("p_dddddddd"), "lab")).toEqual(account("hub"));
  expect(setup.runsOn(person("p_aaaaaaaa"), "lab")).toEqual(account("hub"));
  expect(setup.runsOn({ hub: true }, "lab")).toEqual(account("hub"));
  expect([setup.mayUseHubApi("p_bbbbbbbb"), setup.mayUseHubApi("p_dddddddd")]).toEqual([false, true]);
});

test("a way missing from the machine gives way to one there, or refuses the work there", () => {
  const subs = new Map([
    ["p_cccccccc", sub(["mac"])],
    ["p_aaaaaaaa", sub(["lab"])],
  ]);
  let setup = team({ hubApi: api(["lab"]), subscriptions: subs });
  expect(setup.runsOn(person("p_cccccccc"), "lab")).toEqual(account("hub"));
  expect(setup.runsOn(person("p_cccccccc"))).toEqual(account("p_cccccccc"));
  setup = team({ hubApi: api(["mac"]), subscriptions: subs });
  expect(refused(setup.runsOn(person("p_cccccccc"), "lab"))).toContain("isn't on lab");
  expect(setup.runsOn({ hub: true }, "lab")).toEqual(account("p_aaaaaaaa"));
  subs.delete("p_aaaaaaaa");
  expect(refused(setup.runsOn({ hub: true }, "lab"))).toContain("workspace's API key isn't on lab");
  // Only members' subscriptions: leads keep the machines' own login.
  const members = team({ subscriptions: new Map([["p_cccccccc", sub(["lab"])]]) });
  expect(members.runsOn({ hub: true }, "lab")).toEqual({ kind: "machine_login" });
  expect(refused(members.runsOn(person("p_aaaaaaaa"), "lab"))).toBe(CONNECT_REFUSAL);
});

/** A node link that answers session calls the way a node does, and records them. */
class FakeLink implements Link {
  calls: [string, Record<string, unknown>][] = [];
  online = new Set<string>(["lab", "mac"]);
  caps = new Set(["claude_accounts", "onepassword", "onepassword_cards"]);
  answer: (m: string, call: Record<string, unknown>) => Record<string, unknown> = (_m, call) => {
    switch (call.op) {
      case "claude_account_secret":
      case "gemini_key":
      case "onepassword_token":
        return call.set || call.sealed ? { kind: "saved", fingerprint: "ab12cd34" } : { kind: "saved" };
      case "claude_account_test":
        return { kind: "claude_account_tested", ok: true };
      case "onepassword_test":
        return { kind: "onepassword_tested", vaults: ["Private"] };
      case "onepassword_cards":
        return { kind: "onepassword_carded", cards: [{ ref: "op://Private/Visa", title: "Visa", vault: "Private" }] };
      default:
        throw new Error(`unexpected ${String(call.op)}`);
    }
  };
  async request(m: string, frame: Record<string, unknown>) {
    const call = frame.call as Record<string, unknown>;
    this.calls.push([m, call]);
    return { id: "1", result: { ok: this.answer(m, call) } };
  }
  can = (_m: string, cap: string) => this.caps.has(cap);
  linkId = (m: string) => (this.online.has(m) ? `L-${m}` : undefined);
}

function setup() {
  const hub = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, HubDb.memory(), { now: () => Date.parse("2026-11-08T10:00:00Z") });
  const link = new FakeLink();
  hub.area("node_port", () => fakeNodePort(link));
  const at = "2026-11-08T10:00:00.000Z";
  for (const m of ["lab", "mac"]) {
    store(hub).machineUpsert({ machineId: m, name: m, nodeVersion: "1", status: "online", lastSeenAt: at } as never);
  }
  const people: [string, string, string][] = [
    ["p_aaaaaaaa", "Ann", "owner"],
    ["p_bbbbbbbb", "Bob", "member"],
  ];
  for (const [id, name, role] of people) {
    hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, 0)").run(id, name, role);
  }
  const tools = new Registry();
  registerAll(tools);
  const device = (personId: string, role: "admin" | "operate"): Caller => ({
    keyId: `k_${personId}`,
    name: `${personId}-desk`,
    prefix: "fld_x",
    grants: [{ role, machines: "*" }],
    createdAt: at,
    kind: "human",
    person: { personId, name: personId },
  });
  const call = async (caller: Caller, tool: string, input: unknown) => {
    const r = await tools.call(hub, caller, tool, input);
    if ("error" in r) throw r.error.kind === "tool" ? r.error.error : new Error(r.error.kind);
    return r.output as Record<string, unknown>;
  };
  return { hub, link, call, ann: device("p_aaaaaaaa", "admin"), bob: device("p_bbbbbbbb", "operate") };
}

const SEALED = Buffer.alloc(60, 1).toString("base64");

test("only admins set the workspace's API, and its key reaches the nodes sealed, never the workspace", async () => {
  const { hub, link, call, ann, bob } = setup();
  await expect(call(bob, "claude_hub_api_set", { sealed: [{ machineId: "lab", sealed: SEALED }] })).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(call(ann, "claude_hub_api_set", {})).rejects.toMatchObject({ message: "The workspace has no API key to keep." });
  const out = await call(ann, "claude_hub_api_set", {
    sealed: [
      { machineId: "lab", sealed: SEALED },
      { machineId: "gone", sealed: SEALED },
    ],
    endpoint: "https://llm.example/v1",
  });
  expect((out.hubApi as { sealedOn: unknown }).sealedOn).toEqual([{ machineId: "lab", fingerprint: "ab12cd34" }]);
  expect(out.missingOn).toEqual(["mac"]);
  expect(out.next).toContain("Machine gone is offline.");
  expect(link.calls).toEqual([["lab", { op: "claude_account_secret", account: { kind: "hub" }, set: { sealed: SEALED, endpoint: "https://llm.example/v1" } }]]);
  const rows = JSON.stringify(hub.db.all("SELECT * FROM claude_accounts"));
  expect(rows).not.toContain(SEALED);
  // An endpoint change alone keeps the key each machine holds.
  await call(ann, "claude_hub_api_set", { endpoint: "https://llm.example/v2" });
  expect(link.calls.at(-1)).toEqual(["lab", { op: "claude_account_secret", account: { kind: "hub" }, set: { endpoint: "https://llm.example/v2" } }]);
  const tested = await call(ann, "claude_account_test", { account: "hub_api" });
  expect(tested.test).toEqual({ at: "2026-11-08T10:00:00.000Z", machineId: "lab", ok: true });
  const got = await call(bob, "claude_accounts_get", {});
  expect([got.leadsRunOn, got.people, (got.me as { mayUseHubApi: boolean }).mayUseHubApi]).toEqual([account("hub"), [], true]);
  expect(((await call(ann, "claude_accounts_get", {})).people as unknown[]).length).toBe(2);
  await call(ann, "claude_hub_api_remove", {});
  expect(link.calls.at(-1)).toEqual(["lab", { op: "claude_account_secret", account: { kind: "hub" } }]);
  expect(hub.db.all("SELECT * FROM claude_accounts")).toEqual([]);
});

test("1Password: a person's token is kept as fingerprints, tested, listed and forgotten", async () => {
  const { hub, link, call, bob } = setup();
  const saved = await call(bob, "onepassword_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(saved.token).toEqual({ sealedOn: [{ machineId: "lab", fingerprint: "ab12cd34" }], savedAt: "2026-11-08T10:00:00.000Z" });
  expect(saved.missingOn).toEqual(["mac"]);
  expect(link.calls[0]).toEqual(["lab", { op: "onepassword_token", personId: "p_bbbbbbbb", sealed: SEALED }]);
  const tested = await call(bob, "onepassword_test", {});
  expect(tested.test).toEqual({ at: "2026-11-08T10:00:00.000Z", machineId: "lab", ok: true, vaults: ["Private"] });
  expect(((await call(bob, "onepassword_get", {})).token as { lastTest: unknown }).lastTest).toEqual(tested.test);
  const cards = await call(bob, "onepassword_cards", {});
  expect(cards).toEqual({ machineId: "lab", cards: [{ ref: "op://Private/Visa", title: "Visa", vault: "Private" }] });
  await expect(call(bob, "onepassword_test", { machineId: "mac" })).rejects.toMatchObject({ message: "mac doesn't hold it." });
  // A shared project pays only with a token of its own.
  store(hub).projectsUpsertMany("lab", [
    { machineId: "lab", projectId: "p1", title: "P1", workspaceRoot: "/w", lastActivityAt: "2026-11-08T10:00:00.000Z", threads: { running: 0, total: 0 } } as never,
  ]);
  await expect(call(bob, "onepassword_cards", { project: { machineId: "lab", projectId: "p1" } })).rejects.toMatchObject({
    code: "invalid",
  });
  // No project's lead falls back on a person's token (D491), a former Only me one's neither; a task of nobody's order
  // doesn't, and one of Bob's order does.
  hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, only_me, owner_person) VALUES ('lab', 'p1', 1, 'p_bbbbbbbb')");
  expect(whoseForLead()).toEqual({ hub: true });
  expect(opForTask(hub.db, undefined, "lab")).toBeUndefined();
  hub.db.conn.run(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (5, 'lab', 'p1', 'open', '{"startedBy":{"personId":"p_bbbbbbbb","name":"Bob"}}')`);
  expect(opForTask(hub.db, "W5", "lab")).toBe("p_bbbbbbbb");
  await expect(call(bob, "onepassword_cards", { project: { machineId: "lab", projectId: "p1" } })).rejects.toMatchObject({ code: "invalid" });
  await call(bob, "onepassword_remove", {});
  expect(link.calls.at(-1)).toEqual(["lab", { op: "onepassword_token", personId: "p_bbbbbbbb" }]);
  expect(await call(bob, "onepassword_get", {})).toEqual({});
});

test("Google: an order runs on its starter's own sign-in or the Gemini key by their pick, never on someone else's or a Claude account", async () => {
  const { hub, link, call, ann, bob } = setup();
  link.caps.add("model_accounts").add("gemini_key");
  const answer = link.answer;
  link.answer = (m, c) => {
    if (c.op === "model_signin") return c.code === undefined ? { kind: "model_signin", loginUrl: "https://accounts.google.com/o/oauth2/auth?x" } : { kind: "model_signin", signedIn: "Google AI Pro", fingerprint: "fe12" };
    if (c.op === "model_signin_secret") return c.set ? { kind: "model_signin_saved", fingerprint: "fe12" } : { kind: "model_signin_saved" };
    if (c.op === "model_signin_reseal") return { kind: "secret_resealed", sealed: SEALED };
    return answer(m, c);
  };
  hub.db.conn.run(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (3, 'lab', 'p2', 'open', '{"startedBy":{"personId":"p_bbbbbbbb","name":"Bob"}}')`);
  hub.db.conn.run(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (5, 'lab', 'p2', 'open', '{"startedBy":{"personId":"p_aaaaaaaa","name":"Ann"}}')`);
  const runs = (order: string | undefined) => forLaunch(hub.db, "gemini-3-pro", order, "lab", () => "runs");
  // Ann's Claude subscription is no Google account.
  await call(ann, "claude_subscription_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(runs("W5")).toBeUndefined();

  expect(await call(bob, "model_signin", { provider: "google" })).toMatchObject({ loginUrl: expect.any(String) });
  const signed = await call(bob, "model_signin", { provider: "google", code: "4/abc" });
  expect(signed.me).toMatchObject({ subscription: { plan: "Google AI Pro" }, runsOn: account("p_bbbbbbbb") });
  // The code went to the machine whose sign-in waited for it.
  expect(link.calls.filter(([, c]) => c.op === "model_signin").map(([m]) => m)).toEqual(["lab", "lab"]);
  expect(runs("W3")).toEqual({ provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } });
  // Bob's sign-in never runs Ann's order, nor the leads: Ann has none and there is no Gemini key.
  expect(runs("W5")).toMatchObject({ message: "Connect your Google Antigravity to start this order." });
  expect(runs(undefined)).toBeUndefined();

  await call(ann, "gemini_key_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(runs(undefined)).toEqual({ provider: "google", account: { kind: "hub" } });
  expect(runs("W5")).toEqual({ provider: "google", account: { kind: "hub" } });
  // Bob's own sign-in still comes first; without it his order runs on the key, refused once members may not use it.
  expect(runs("W3")).toEqual({ provider: "google", account: { kind: "person", personId: "p_bbbbbbbb" } });
  await call(bob, "model_signin_remove", { provider: "google" });
  expect(link.calls.at(-1)).toEqual(["lab", { op: "model_signin_secret", provider: "google", personId: "p_bbbbbbbb" }]);
  expect(runs("W3")).toEqual({ provider: "google", account: { kind: "hub" } });
  await call(ann, "claude_settings_set", { membersUseHubApi: false });
  expect(runs("W3")).toMatchObject({ message: "Connect your Google Antigravity to start this order.", fix: expect.stringContaining("Members may not use the workspace's API") });
});

test("OpenAI: its own key and sign-ins route OpenAI profiles alone, apart from Google's and Claude's", async () => {
  const { hub, link, call, ann, bob } = setup();
  link.caps.add("model_accounts").add("gemini_key").add("openai_key");
  const answer = link.answer;
  link.answer = (m, c) => {
    if (c.op === "model_signin") return c.code === undefined ? { kind: "model_signin", loginUrl: "https://auth.openai.com/oauth/authorize?x" } : { kind: "model_signin", signedIn: "ChatGPT Plus", fingerprint: "ab34" };
    if (c.op === "openai_key") return { kind: "openai_key_saved", fingerprint: "cd56" };
    if (c.op === "model_signin_secret") return { kind: "model_signin_saved" };
    return answer(m, c);
  };
  hub.db.conn.run(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (3, 'lab', 'p2', 'open', '{"startedBy":{"personId":"p_bbbbbbbb","name":"Bob"}}')`);
  const gpt = (order: string | undefined) => forLaunch(hub.db, "gpt-6-luna", order, "lab", () => "runs");
  // The Gemini key runs no OpenAI profile.
  await call(ann, "gemini_key_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(gpt(undefined)).toBeUndefined();
  await call(ann, "openai_key_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(gpt(undefined)).toEqual({ provider: "openai", account: { kind: "hub" } });
  expect(forLaunch(hub.db, "gemini-3-pro", undefined, "lab", () => "runs")).toEqual({ provider: "google", account: { kind: "hub" } });
  // Bob's ChatGPT sign-in runs his order, and only on OpenAI: his Google pick is untouched.
  await call(bob, "model_signin", { provider: "openai" });
  const signed = await call(bob, "model_signin", { provider: "openai", code: "http://localhost:1455/auth/callback?code=c&state=s" });
  expect(signed.me).toMatchObject({ subscription: { plan: "ChatGPT Plus" }, runsOn: account("p_bbbbbbbb") });
  expect(gpt("W3")).toEqual({ provider: "openai", account: { kind: "person", personId: "p_bbbbbbbb" } });
  expect(forLaunch(hub.db, "gemini-3-pro", "W3", "lab", () => "runs")).toEqual({ provider: "google", account: { kind: "hub" } });
  expect(threadKey({ provider: "openai", account: { kind: "person", personId: "p_bbbbbbbb" } })).toBe("openai:p_bbbbbbbb");
  // The audit log has the key and the sign-in, as Claude's: a sign-in only started (its first call) is no row.
  await call(bob, "model_signin_remove", { provider: "openai" });
  await call(ann, "openai_key_remove", {});
  const rows = auditLog(hub).list({}).events.reverse().filter((e) => e.kind.startsWith("connection."));
  expect(rows.map((e) => [e.actor.name, e.summary])).toEqual([
    ["Ann", "Connected the workspace's Gemini key"],
    ["Ann", "Connected the workspace's OpenAI key"],
    ["Bob", "Connected their OpenAI subscription"],
    ["Bob", "Disconnected their OpenAI subscription"],
    ["Ann", "Disconnected the workspace's OpenAI key"],
  ]);
});

test("OpenAI: each machine gets the person's ChatGPT sign-in by its own sign-in there, and a machine without one says how", async () => {
  const { hub, link, call, bob } = setup();
  link.caps.add("model_accounts");
  const answer = link.answer;
  const signedInOn: string[] = [];
  link.answer = (m, c) => {
    if (c.op !== "model_signin") return answer(m, c);
    signedInOn.push(m);
    return c.code === undefined ? { kind: "model_signin", loginUrl: "https://auth.openai.com/oauth/authorize?x" } : { kind: "model_signin", signedIn: "ChatGPT Plus", fingerprint: "ab34" };
  };
  hub.db.conn.run(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (3, 'lab', 'p2', 'open', '{"startedBy":{"personId":"p_bbbbbbbb","name":"Bob"}}')`);
  const gpt = (m: string) => forLaunch(hub.db, "gpt-6-luna", "W3", m, () => "runs");
  const callback = "http://localhost:1455/auth/callback?code=c&state=s";
  await call(bob, "model_signin", { provider: "openai" });
  await call(bob, "model_signin", { provider: "openai", code: callback });
  const first = signedInOn[0]!;
  const other = first === "lab" ? "mac" : "lab";
  const bobs = { provider: "openai", account: { kind: "person", personId: "p_bbbbbbbb" } } as const;
  expect(gpt(first)).toEqual(bobs);
  // The sign-in isn't copied to the other machine: work there is refused with the step that mends it.
  expect(gpt(other)).toMatchObject({ message: `The ChatGPT sign-in this runs on isn't on ${other}.`, fix: expect.stringContaining(`pick Sign in on ${other}`) });
  // That step signs in on that machine, and both keep theirs.
  await call(bob, "model_signin", { provider: "openai", machineId: other });
  const both = (await call(bob, "model_signin", { provider: "openai", code: callback })) as { me: { subscription: { sealedOn: { machineId: string }[] } } };
  expect(signedInOn).toEqual([first, first, other, other]);
  expect(both.me.subscription.sealedOn.map((x) => x.machineId)).toEqual(["lab", "mac"]);
  expect(gpt(other)).toEqual(bobs);
  expect(gpt(first)).toEqual(bobs);
  // A refused sign-in on the second machine is made again there, never on the first one "Sign in again" picks.
  await call(bob, "model_signin", { provider: "openai", machineId: other });
  await call(bob, "model_signin", { provider: "openai", code: callback });
  expect(signedInOn.slice(4)).toEqual([other, other]);
  await expect(call(bob, "model_signin", { provider: "openai", machineId: "nowhere" })).rejects.toMatchObject({ code: "invalid" });
});

test("each provider runs a person's work on their own plan first, then the workspace's key: Claude's, Google's and OpenAI's apart", async () => {
  const { hub, link, call, ann } = setup();
  link.caps.add("model_accounts").add("gemini_key").add("openai_key");
  const answer = link.answer;
  link.answer = (m, c) => {
    if (c.op === "model_signin") return c.code === undefined ? { kind: "model_signin", loginUrl: "https://example.test/sign-in" } : { kind: "model_signin", signedIn: "Pro", fingerprint: "ab34" };
    if (c.op === "openai_key") return { kind: "openai_key_saved", fingerprint: "cd56" };
    return answer(m, c);
  };
  hub.db.conn.run(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (5, 'lab', 'p2', 'open', '{"startedBy":{"personId":"p_aaaaaaaa","name":"Ann"}}')`);
  const hubKey = { kind: "hub" } as const;
  const anns = { kind: "person", personId: "p_aaaaaaaa" } as const;
  const runs = () => ({
    claude: claudeForTask(hub.db, () => "runs", { machineId: "lab", projectId: "p2" }, "W5", "lab"),
    google: forLaunch(hub.db, "gemini-3-pro", "W5", "lab", () => "runs"),
    openai: forLaunch(hub.db, "gpt-6-luna", "W5", "lab", () => "runs"),
  });
  // Ann's own plan on each provider, and the workspace's Claude and Gemini keys; no OpenAI key yet.
  await call(ann, "claude_subscription_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  for (const provider of ["google", "openai"]) {
    await call(ann, "model_signin", { provider, machineId: "lab" });
    await call(ann, "model_signin", { provider, code: "c" });
  }
  await call(ann, "claude_hub_api_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  await call(ann, "gemini_key_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(runs()).toEqual({ claude: anns, google: { provider: "google", account: anns }, openai: { provider: "openai", account: anns } });

  // Each plan removed moves its own provider alone: to its key, or with nothing set up for OpenAI, to the machine's own
  // fx as before.
  await call(ann, "claude_subscription_remove", {});
  await call(ann, "model_signin_remove", { provider: "openai" });
  expect(runs()).toEqual({ claude: hubKey, google: { provider: "google", account: anns }, openai: undefined });
  await call(ann, "openai_key_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(runs().openai).toEqual({ provider: "openai", account: hubKey });
});

test("Sign in with Claude makes a person's subscription on a machine, which their work then runs on; a pasted token stays the fallback", async () => {
  const { hub, link, call, ann, bob } = setup();
  const answer = link.answer;
  link.answer = (m, c) => {
    if (c.op === "claude_signin") return c.code === undefined ? { kind: "claude_signin", loginUrl: "https://claude.ai/oauth/authorize?x" } : { kind: "claude_signin", fingerprint: "c1a0de00" };
    return answer(m, c);
  };
  // A node too old to sign in is named, and the token is offered instead.
  await expect(call(bob, "claude_signin", {})).rejects.toMatchObject({ message: "fleetd on lab is too old to sign in with Claude." });
  link.caps.add("claude_signin");
  // Only a person signs themselves in, and a code needs a sign-in waiting for it.
  await expect(call(bob, "claude_signin", { code: "abc" })).rejects.toMatchObject({ message: "No Claude sign-in is waiting for a code." });
  expect(await call(bob, "claude_signin", { machineId: "mac" })).toMatchObject({ loginUrl: "https://claude.ai/oauth/authorize?x" });
  const signed = await call(bob, "claude_signin", { code: " abc " });
  // The code went to the machine whose sign-in waited for it, trimmed.
  expect(link.calls.filter(([, c]) => c.op === "claude_signin")).toEqual([
    ["mac", { op: "claude_signin", personId: "p_bbbbbbbb" }],
    ["mac", { op: "claude_signin", personId: "p_bbbbbbbb", code: "abc" }],
  ]);
  expect(signed).toMatchObject({ signedIn: true, missingOn: ["lab"], me: { subscription: { signedIn: true, sealedOn: [{ machineId: "mac", fingerprint: "c1a0de00" }] }, runsOn: account("p_bbbbbbbb") } });
  expect(JSON.stringify(hub.db.all("SELECT * FROM claude_accounts"))).not.toContain("sk-ant");
  // The pasted token replaces it, and says it was pasted.
  const pasted = await call(bob, "claude_subscription_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect((pasted.me as { subscription: Record<string, unknown> }).subscription).not.toHaveProperty("signedIn");
  // Signing in again replaces the pasted token everywhere: lab forgets it, then gets the new one from mac.
  await call(bob, "claude_signin", { machineId: "mac" });
  await call(bob, "claude_signin", { code: "def" });
  expect(link.calls).toContainEqual(["lab", { op: "claude_account_secret", account: { kind: "person", personId: "p_bbbbbbbb" } }]);
  // Nobody signs someone else in: Ann's sign-in is her own.
  await call(ann, "claude_signin", {});
  expect(link.calls.at(-1)).toEqual(["lab", { op: "claude_signin", personId: "p_aaaaaaaa" }]);
});
