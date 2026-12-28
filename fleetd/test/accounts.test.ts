// Ports crates/fleetd/src/hub/claude_accounts/tests.rs and onepassword/tests.rs against a fake node link.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { decodeInput } from "../src/hub/api/decode.ts";
import { type Caller, Registry } from "../src/hub/api/registry.ts";
import { ClaudeAccountStore, CONNECT_REFUSAL, Setup, type Whose, whoseForLead } from "../src/hub/claude_accounts/index.ts";
import { spread } from "../src/hub/claude_accounts/spread.ts";
import { setRoomReader } from "../src/hub/claude_accounts/room.ts";
import { forLaunch, ModelAccountStore, threadKey } from "../src/hub/model_accounts/index.ts";
import { providerFor } from "../src/hub/model_accounts/providers.ts";
import { renewSignins } from "../src/hub/model_accounts/renew.ts";
import { auditLog } from "../src/hub/audit/store.ts";
import { fakeNodePort, type Link, type NodePort } from "../src/hub/link/node_port.ts";
import { link as nodeLink } from "../src/hub/link/server.ts";
import { events } from "../src/hub/store/events.ts";
import { noteRun } from "../src/hub/usage/last_test.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { forTask as opForTask } from "../src/hub/onepassword/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { HubDb } from "../src/hub/store/db.ts";
import type { ClaudeRunsOn, ClaudeSubscription, HubRole, PersonClaude } from "../src/shared/contracts.ts";
import { CAP_ACCOUNT_SLOTS } from "../src/shared/node_link.ts";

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
  expect(refused(setup.runsOn(person("p_bbbbbbbb"), "lab"))).toBe(CONNECT_REFUSAL("the person who asked"));
  expect(setup.runsOn({ hub: true }, "lab")).toEqual(account("p_aaaaaaaa"));
  setup = team({ subscriptions: subs, hubApi: api(["lab"]) });
  expect(setup.runsOn(person("p_bbbbbbbb"), "lab")).toEqual(account("hub"));
  expect(setup.runsOn({ hub: true }, "lab")).toEqual(account("hub"));
  expect(setup.runsOn(person("p_cccccccc"), "lab")).toEqual(account("p_cccccccc"));
});

test("the members switch turns the workspace's API off for members only", () => {
  const setup = team({ hubApi: api(["lab"]), members: false, subscriptions: new Map([["p_cccccccc", sub(["lab"])]]) });
  const bob = setup.runsOn(person("p_bbbbbbbb"), "lab");
  expect(bob.kind === "refused" && bob.message).toBe(CONNECT_REFUSAL("the person who asked"));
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
  expect(refused(members.runsOn(person("p_aaaaaaaa"), "lab"))).toBe(CONNECT_REFUSAL("the person who asked"));
});

/** A node link that answers session calls the way a node does, and records them. */
class FakeLink implements Link {
  calls: [string, Record<string, unknown>][] = [];
  /** How long each call waited for its machine, in ms. */
  waits: number[] = [];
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
  const port = fakeNodePort(link);
  hub.area("node_port", () => ({ ...port, call: (m, operation, call, waitMs) => (link.waits.push(waitMs), port.call(m, operation, call, waitMs)) }) satisfies NodePort);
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

test("Add a model ID tests only the caller's ChatGPT sign-in, even when a teammate signed in first", async () => {
  const { link, call, ann, bob } = setup();
  link.online.delete("mac");
  link.caps.add("model_accounts").add("codex").add("model_test_signin").add(CAP_ACCOUNT_SLOTS);
  const answer = link.answer;
  link.answer = (machine, request) => request.op === "model_signin" ? { kind: "model_signin", signedIn: "Pro", fingerprint: "abcd" }
    : request.op === "model_test" ? { kind: "model_test", ok: true } : answer(machine, request);
  await call(bob, "model_signin", { provider: "openai" });
  const add = () => call(ann, "ai_model_add", { company: "openai", model: "gpt-7-nova" });
  await expect(add()).rejects.toThrow();
  const mine = (await call(ann, "model_signin", { provider: "openai" })).me as PersonClaude;
  await add();
  const account = mine.accounts![0]!.account;
  if (account.kind !== "person") throw new Error("expected a personal account");
  expect(link.calls.filter(([, request]) => request.op === "model_test").map(([, request]) => request.personId)).toEqual([account.accountId]);
});

for (const provider of ["claude", "openai"]) test(`${provider}: a limit and a completed turn count for the account on record for their thread, and for another one they name only where its row says their machine holds it`, async () => {
  const { hub } = setup();
  const meter = usage(hub);
  const claude = provider === "claude";
  const key = (person: string) => (claude ? person : `${provider}:${person}`);
  const at = "2026-11-08T09:59:00.000Z";
  const refused = { at, machineId: "mac", ok: false, error: "refused" };
  const put = (person: string, machines: string[]) => {
    const row = JSON.stringify({ ...sub(machines), lastTest: refused });
    if (claude) hub.db.conn.query("INSERT INTO claude_accounts VALUES (?, ?)").run(person, row);
    else hub.db.conn.query("INSERT INTO model_accounts VALUES (?, ?, ?)").run(provider, person, row);
  };
  const [own, elsewhere, both] = ["p_aaaaaaaa", "p_bbbbbbbb", "p_cccccccc"];
  put(own, ["lab"]);
  put(elsewhere, ["mac"]);
  put(both, ["lab", "mac"]);
  const accounts = new ClaudeAccountStore(hub.db);
  accounts.setThreadAccountKey("lab", "one", key(own));
  const lastTest = (person: string) => (claude ? accounts.subscription(person) : new ModelAccountStore(hub.db, providerFor(provider)!).subscription(person))?.lastTest;
  const said = async (type: "thread.usage_limited" | "thread.completed", named?: string, threadId = "one") => {
    const data = { ...(named === undefined ? {} : { usageAccount: named }), ...(type === "thread.completed" ? {} : { usageClass: "usage_limit", resumeAt: "2026-11-08T11:00:00.000Z" }) };
    noteRun(hub, events(hub).append({ machineId: "lab", threadId, at, type, summary: "", data }));
    await meter.drain();
  };

  // An account held on another machine alone: what lab says of it counts for no account.
  await said("thread.usage_limited", key(elsewhere));
  expect([elsewhere, own].map((person) => meter.limited(key(person)))).toEqual([undefined, undefined]);
  // Nor for lab's own login, from a second thread either.
  await said("thread.usage_limited", key(elsewhere), "two");
  expect(meter.gate("lab")).toBeUndefined();
  await said("thread.completed", key(elsewhere));
  expect(lastTest(elsewhere)).toEqual(refused);
  expect(lastTest(own)).toEqual(refused);

  // One lab holds too, as where a turn ends on the account it began on while its thread has moved.
  await said("thread.usage_limited", key(both));
  expect(meter.limited(key(both))).toBeDefined();
  expect(meter.limited(key(own))).toBeUndefined();
  await said("thread.completed", key(both));
  expect(lastTest(both)?.ok).toBe(true);

  // The thread's own, named or not.
  await said("thread.usage_limited");
  expect(meter.limited(key(own))).toBeDefined();
  await said("thread.completed", key(own));
  expect(lastTest(own)?.ok).toBe(true);
  expect(lastTest(elsewhere)).toEqual(refused);
});

for (const provider of ["claude", "google", "openai"]) {
  for (const slots of [false, true]) test(`${provider}: a ${slots ? "direct replacement" : "new login on a legacy node"} drops the old login's usage`, async () => {
    const { hub, link, call, bob } = setup();
    const meter = usage(hub);
    const claude = provider === "claude";
    const input = claude ? {} : { provider };
    const signin = claude ? "claude_signin" : "model_signin";
    const personId = "p_bbbbbbbb";
    const at = "2026-11-08T09:59:00.000Z";
    const old = JSON.stringify({ ...sub(["lab"]), connectedAt: at });
    if (claude) hub.db.conn.query("INSERT INTO claude_accounts VALUES (?, ?)").run(personId, old);
    else hub.db.conn.query("INSERT INTO model_accounts VALUES (?, ?, ?)").run(provider, personId, old);
    link.online.delete("mac");
    link.caps.add("claude_signin").add("model_accounts").add("codex");
    if (slots) link.caps.add(CAP_ACCOUNT_SLOTS);
    const answer = link.answer;
    link.answer = (machine, request) => request.op === signin
      ? request.code ? { kind: signin, signedIn: "Pro", fingerprint: "ef56ab78" } : { kind: signin, loginUrl: "https://example.test/" }
      : request.op === "model_signin_secret" ? { kind: "model_signin_saved" } : answer(machine, request);
    const key = claude ? personId : `${provider}:${personId}`;
    const resumeAt = "2026-11-08T11:00:00.000Z";
    nodeLink(hub).accountLimits = () => [{ account: key, observedAt: at, limitType: "five_hour", status: "rejected", resetsAt: resumeAt }];
    events(hub).append({ machineId: "lab", threadId: "one", at, type: "thread.usage_limited", summary: "hit limit", data: { usageAccount: key, usageClass: "usage_limit", resumeAt } });
    await meter.drain();
    expect(meter.limited(key)).toBeDefined();
    const read = async () => (await call(bob, claude ? "claude_accounts_get" : "model_accounts_get", input)).me as PersonClaude;
    expect((await read()).accounts![0]!.limited).toBe(true);
    if (!slots) await call(bob, claude ? "claude_subscription_remove" : "model_signin_remove", input);
    await call(bob, signin, input);
    const replacement = (await call(bob, signin, { ...input, code: "done" })).me as PersonClaude;
    expect(replacement.runsOn).toEqual(account(personId));
    expect(replacement.accounts![0]!.limited).toBeUndefined();
    expect(meter.limited(key)).toBeUndefined();
    nodeLink(hub).accountLimits = () => [{ account: key, observedAt: replacement.subscription!.connectedAt, limitType: "five_hour", status: "rejected", resetsAt: resumeAt }];
    expect((await read()).accounts![0]!.limited).toBe(true);
  });

  test(`${provider}: a single legacy row stays first, adding and removing a second touches only its own slot`, async () => {
    const { hub, link, call, bob, ann } = setup();
    const personId = "p_bbbbbbbb";
    const claude = provider === "claude";
    const original = sub(["lab"]);
    if (claude) hub.db.conn.query("INSERT INTO claude_accounts VALUES (?, ?)").run(personId, JSON.stringify(original));
    else hub.db.conn.query("INSERT INTO model_accounts VALUES (?, ?, ?)").run(provider, personId, JSON.stringify(original));
    const input = claude ? {} : { provider };
    const list = async () => (await call(bob, claude ? "claude_accounts_get" : "model_accounts_get", input)).me as PersonClaude;
    const first = { account: { kind: "person" as const, personId }, ...original };
    expect((await list()).accounts).toEqual([first]);
    const signin = claude ? "claude_signin" : "model_signin";
    const remove = claude ? "claude_subscription_remove" : "model_signin_remove";
    link.caps.add("claude_signin").add("model_accounts").add("codex").add(CAP_ACCOUNT_SLOTS);
    link.online.delete("mac");
    const answer = link.answer;
    link.answer = (machine, request) => request.op === signin
      ? request.code ? { kind: signin, signedIn: "Pro", fingerprint: "abcd" } : { kind: signin, loginUrl: "https://example.test/" }
      : answer(machine, request);
    await call(bob, signin, { ...input, add: true });
    await call(bob, signin, { ...input, code: "done" });
    const mine = await list();
    expect(mine.accounts).toHaveLength(2);
    expect(mine.accounts?.[0]).toEqual(first);
    const second = mine.accounts![1]!.account;
    if (second.kind !== "person") throw new Error("expected a personal account");
    const accountId = second.accountId;
    expect(accountId).toMatch(/^p_bbbbbbbb\.[0-9a-f]{32}$/);
    expect(link.calls.filter(([, request]) => request.op === signin).map(([, request]) => request.personId)).toEqual([accountId, accountId]);
    await expect(call(ann, remove, { ...input, accountId })).rejects.toMatchObject({ code: "invalid" });
    await call(bob, remove, input);
    await call(bob, remove, decodeInput(remove, { ...input, accountId: personId }));
    expect((await list()).accounts).toEqual([mine.accounts![1]!]);
    expect((await list()).runsOn).toEqual({ kind: "account", account: second });
    await call(bob, remove, { ...input, accountId });
    expect((await list()).accounts).toEqual([]);
    const old = claude ? personId : `${provider}:${personId}`;
    setRoomReader(hub.db, (key) => key === old ? { limited: true, room: 0 } : undefined);
    await call(bob, signin, input);
    await call(bob, signin, { ...input, code: "replacement" });
    const replacement = await list();
    expect(replacement.runsOn).toEqual({ kind: "account", account: replacement.accounts![0]!.account });
    expect(replacement.accounts![0]!.account).toMatchObject({ personId, accountId: expect.stringMatching(/^p_bbbbbbbb\.[0-9a-f]{32}$/) });
    expect(replacement.accounts![0]!.limited).toBeUndefined();
    await call(bob, remove, input);
    expect((await list()).accounts).toEqual([]);
  });
}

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
  expect(runs("W5")).toMatchObject({ message: "Waiting for Ann's Google sign-ins: none is connected." });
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
  expect(runs("W3")).toMatchObject({ message: "Waiting for Bob's Google sign-ins: none is connected.", fix: expect.stringContaining("Members may not use the workspace's API") });
});

test("an OpenAI, Claude or Gemini endpoint is plain http only on the person's own network, https anywhere", async () => {
  const { link, call, ann } = setup();
  link.caps.add("openai_key").add("gemini_key");
  const answer = link.answer;
  link.answer = (m, c) => (c.op === "openai_key" ? { kind: "openai_key_saved", fingerprint: "cd56" } : answer(m, c));
  const sealed = [{ machineId: "lab", sealed: SEALED }];
  // A proxy on the tailnet that speaks plain http (2026-12-11: refused for anything but localhost since #2508).
  for (const endpoint of ["http://devbox.tail1234.ts.net:8317/v1", "http://100.101.102.103:8317/v1", "http://10.0.0.5/v1", "http://gpu.lan/v1", "https://llm.example/v1"]) {
    await call(ann, "openai_key_set", { sealed, endpoint });
    await call(ann, "claude_hub_api_set", { sealed, endpoint });
    await call(ann, "gemini_key_set", { sealed, endpoint });
  }
  // A key never crosses the internet in the clear.
  for (const tool of ["openai_key_set", "claude_hub_api_set", "gemini_key_set"]) {
    await expect(call(ann, tool, { sealed, endpoint: "http://example.com" })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("must start with https://") });
  }
});

test("Grok waits for approval, discards cancelled attempts and uses only the starter's subscription", async () => {
  const { hub, link, call, ann, bob } = setup();
  const provider = "xai";
  const loginUrl = "https://cursor.com/api/auth/login?redirect_uri=sample";
  const signin = (code?: string, attemptId = "desktop") => call(bob, "model_signin", { provider, code, attemptId });
  const launch = (payer: Whose) => forLaunch(hub.db, "grok-4.7", undefined, "lab", () => "runs", payer);
  link.online.delete("mac");
  link.caps.add("model_accounts").add("xai_key");
  await expect(signin()).rejects.toMatchObject({ code: "invalid" });
  link.caps.add("grok_signin");
  let approved = false;
  const answer = link.answer;
  link.answer = (machine, input) => {
    if (input.op === "xai_key") return { kind: "xai_key_saved", fingerprint: "abc123" };
    if (input.op !== "model_signin") return answer(machine, input);
    return approved ? { kind: "model_signin", signedIn: "Grok Build", fingerprint: "abcd" } : { kind: "model_signin", loginUrl };
  };
  expect(await signin()).toMatchObject({ loginUrl });
  expect(await signin("finish")).toMatchObject({ loginUrl });
  await signin("cancel");
  expect(link.calls.at(-1)?.[1]).toMatchObject({ op: "model_signin", code: "cancel" });
  await expect(signin("finish")).rejects.toMatchObject({ code: "invalid" });
  expect(launch(person("p_bbbbbbbb"))).toHaveProperty("fix");
  await signin();
  await signin(undefined, "web");
  const before = link.calls.length;
  await signin("cancel");
  await expect(signin("finish")).rejects.toMatchObject({ code: "invalid" });
  expect(link.calls).toHaveLength(before);
  approved = true;
  expect(await signin("finish", "web")).toMatchObject({ signedIn: "Grok Build" });
  expect(launch({ hub: true })).toHaveProperty("fix");
  await call(ann, "xai_key_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  expect(launch(person("p_bbbbbbbb"))).toEqual({ provider, account: { kind: "person", personId: "p_bbbbbbbb" } });
  expect(launch({ hub: true })).toEqual({ provider, account: { kind: "hub" } });
});

test("Grok rotates a single grant and reseals the new fingerprint to current and future holders", async () => {
  const { hub, link } = setup();
  const models = new ModelAccountStore(hub.db, providerFor("xai")!);
  const personId = "p_bbbbbbbb";
  const now = hub.clock.now();
  link.caps.add("model_accounts").add("grok_signin");
  for (const machineId of ["lab", "mac", "new"]) {
    store(hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: new Date(now).toISOString(), boxPubKey: `box-${machineId}` } as never);
  }
  models.putSubscription(personId, { ...sub(["lab", "mac"]), plan: "Grok Build" });
  const copies = new Map([["lab", "ab12cd34"], ["mac", "ab12cd34"]]);
  link.answer = (machine, input) => {
    if (input.op === "model_signin_renew") {
      if (input.renew) copies.set(machine, "rotated");
      const fingerprint = copies.get(machine);
      return { kind: "model_signin_renewed", fingerprint, expiresAtMs: now + (fingerprint === "rotated" ? 3600_000 : 60_000) };
    }
    if (input.op === "model_signin_reseal") return { kind: "secret_resealed", sealed: copies.get(machine) };
    if (input.op !== "model_signin_secret") throw new Error("unexpected call");
    const fingerprint = (input.set as { sealed: string }).sealed;
    copies.set(machine, fingerprint);
    return { kind: "model_signin_saved", fingerprint };
  };
  await Promise.all([renewSignins(hub), renewSignins(hub)]);
  await renewSignins(hub);
  expect(link.calls.filter(([, input]) => input.renew)).toHaveLength(1);
  link.online.add("new");
  await spread(hub);
  expect(models.subscription(personId)?.sealedOn).toEqual(["lab", "mac", "new"].map((machineId) => ({ machineId, fingerprint: "rotated" })));
});

test("Grok Build accepts a sealed workspace key, never another provider or machine login", async () => {
  const { hub, link, call, ann, bob } = setup();
  link.caps.add("model_accounts").add("xai_key").add("xai_key_test");
  const answer = link.answer;
  link.answer = (machine, input) => input.op === "xai_key" ? { kind: "xai_key_saved", fingerprint: "abc123" }
    : input.op === "xai_key_test" ? { kind: "claude_account_tested", ok: true } : answer(machine, input);
  const launch = () => forLaunch(hub.db, "grok-4.7", undefined, "lab", () => "runs");
  expect(launch()).toMatchObject({ fix: expect.stringContaining("Grok Build") });
  const sealed = [{ machineId: "lab", sealed: SEALED }];
  await expect(call(bob, "xai_key_set", { sealed })).rejects.toMatchObject({ code: "forbidden" });
  await call(ann, "xai_key_set", { sealed });
  expect(launch()).toEqual({ provider: "xai", account: { kind: "hub" } });
  expect(forLaunch(hub.db, "gpt-6-luna", undefined, "lab", () => "runs")).toBeUndefined();
  await call(ann, "xai_key_test", {});
  expect(await call(ann, "xai_status", {})).toMatchObject({ teamKey: { lastTest: { ok: true }, sealedOn: [{ machineId: "lab", fingerprint: "abc123" }] } });
  await call(ann, "xai_key_remove", {});
  expect(launch()).toMatchObject({ fix: expect.stringContaining("Grok Build") });
});

test("OpenAI: its own key and sign-ins route OpenAI profiles alone, apart from Google's and Claude's", async () => {
  const { hub, link, call, ann, bob } = setup();
  link.caps.add("model_accounts").add("gemini_key").add("openai_key").add("codex");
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

test("a lost rotation reply pins the original ChatGPT holder across a hub restart", async () => {
  const { hub, link } = setup();
  const personId = "p_bbbbbbbb";
  const accounts = new ModelAccountStore(hub.db, providerFor("openai")!);
  accounts.putSubscription(personId, { ...sub(["lab", "mac"]), plan: "ChatGPT Plus" });
  link.caps.add("model_accounts").add("codex");
  const attempts: string[] = [];
  link.answer = (machine, c) => {
    if (c.renew) {
      attempts.push(machine);
      link.online.delete(machine);
      throw new Error("connection dropped after rotation");
    }
    const rotated = machine === "lab" && attempts.length > 0;
    return { kind: "model_signin_renewed", fingerprint: rotated ? "next" : "ab12cd34", expiresAtMs: hub.clock.now() + (rotated ? 10 * 86_400_000 : 3_600_000) };
  };
  await renewSignins(hub);
  expect(attempts).toEqual(["lab"]);
  const restarted = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, hub.db, hub.clock);
  restarted.area("node_port", () => fakeNodePort(link));
  await renewSignins(restarted);
  expect(attempts).toEqual(["lab"]);
  link.online.add("lab");
  await renewSignins(restarted);
  expect(attempts).toEqual(["lab"]);
  expect(accounts.subscription(personId)?.sealedOn).toEqual([{ machineId: "lab", fingerprint: "next" }]);
});

test("OpenAI: one ChatGPT sign-in for every machine, renewed by the workspace through one machine a day ahead", async () => {
  const { hub, link, call, bob } = setup();
  link.caps.add("model_accounts").add("model_signin_renew");
  await expect(call(bob, "model_signin", { provider: "openai" })).rejects.toMatchObject({ code: "invalid" });
  link.caps.add("codex");
  const at = "2026-11-08T10:00:00.000Z";
  const now = Date.parse(at);
  for (const m of ["lab", "mac"]) store(hub).machineUpsert({ machineId: m, name: m, nodeVersion: "1", status: "online", lastSeenAt: at, boxPubKey: `box-${m}` } as never);
  // Each node's copy of Bob's sign-in, as the node keeps it: never trading a newer copy for an older one.
  const copies = new Map<string, { fp: string; exp: number }>();
  let made = 0;
  const answer = link.answer;
  link.answer = (m, c) => {
    switch (c.op) {
      case "model_signin": {
        if (c.code === undefined) return { kind: "model_signin", loginUrl: "https://auth.openai.com/oauth/authorize?x" };
        copies.set(m, { fp: `s${++made}`, exp: now + 10 * 86_400_000 });
        return { kind: "model_signin", signedIn: "ChatGPT Plus", fingerprint: copies.get(m)!.fp };
      }
      case "model_signin_reseal":
        return copies.has(m) ? { kind: "secret_resealed", sealed: JSON.stringify(copies.get(m)) } : { kind: "secret_resealed" };
      case "model_signin_secret": {
        const set = c.set as { sealed: string } | undefined;
        if (!set) return void copies.delete(m), { kind: "model_signin_saved" };
        const brought = JSON.parse(set.sealed) as { fp: string; exp: number };
        const held = copies.get(m);
        if (!held || held.exp <= brought.exp) copies.set(m, brought);
        return { kind: "model_signin_saved", fingerprint: copies.get(m)!.fp };
      }
      case "model_signin_renew": {
        const held = copies.get(m);
        if (held && c.renew) copies.set(m, { fp: `${held.fp}'`, exp: now + 10 * 86_400_000 });
        const out = copies.get(m);
        return { kind: "model_signin_renewed", ...(out ? { fingerprint: out.fp, expiresAtMs: out.exp, ...(c.renew ? { renewed: true } : {}) } : {}) };
      }
      default:
        return answer(m, c);
    }
  };
  hub.db.conn.run(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (3, 'lab', 'p2', 'open', '{"startedBy":{"personId":"p_bbbbbbbb","name":"Bob"}}')`);
  const gpt = (m: string) => forLaunch(hub.db, "gpt-6-luna", "W3", m, () => "runs");
  const bobs = { provider: "openai", account: { kind: "person", personId: "p_bbbbbbbb" } } as const;
  const sealedOn = () => new ModelAccountStore(hub.db, providerFor("openai")!).subscription("p_bbbbbbbb")?.sealedOn.map((x) => `${x.machineId}=${x.fingerprint}`);
  const renewing = () => link.calls.filter(([, c]) => c.op === "model_signin_renew" && c.renew).map(([m]) => m);
  const callback = "http://localhost:1455/auth/callback?code=c&state=s";

  // One sign-in, brought to the other machine: Bob's work runs on it on either.
  await call(bob, "model_signin", { provider: "openai" });
  await call(bob, "model_signin", { provider: "openai", code: callback });
  await spread(hub);
  expect(sealedOn()).toEqual(["lab=s1", "mac=s1"]);
  expect(gpt("lab")).toEqual(bobs);
  expect(gpt("mac")).toEqual(bobs);

  // Not due: nothing is renewed.
  await renewSignins(hub);
  expect(renewing()).toEqual([]);
  expect(sealedOn()).toEqual(["lab=s1", "mac=s1"]);

  // Due within the day while mac is away: renewed once, on lab; mac holds it no more, so nothing runs on its spent copy.
  for (const [m, c] of copies) copies.set(m, { ...c, exp: now + 3_600_000 });
  link.online.delete("mac");
  await Promise.all([renewSignins(hub), renewSignins(hub)]);
  expect(renewing()).toEqual(["lab"]);
  expect(sealedOn()).toEqual(["lab=s1'"]);
  expect(gpt("mac")).toMatchObject({ message: "The ChatGPT sign-in this runs on isn't on mac." });
  // Back, mac is brought the renewed one rather than renew its own.
  link.online.add("mac");
  await spread(hub);
  expect(copies.get("mac")?.fp).toBe("s1'");
  expect(sealedOn()).toEqual(["lab=s1'", "mac=s1'"]);
  expect(renewing()).toEqual(["lab"]);

  // An earlier node renewed its copy on mac and it is the newest: the next sweep brings it to lab, renewing nothing.
  copies.set("mac", { fp: "s1''", exp: now + 20 * 86_400_000 });
  await renewSignins(hub);
  expect(copies.get("lab")?.fp).toBe("s1''");
  expect(sealedOn()).toEqual(["lab=s1''", "mac=s1''"]);
  expect(renewing()).toEqual(["lab"]);

  // A pre-Codex node never rotates or receives a grant and a spent copy is not counted as current.
  link.can = (m, cap) => link.caps.has(cap) && !(m === "mac" && cap === "codex");
  copies.set("lab", { fp: "s1''", exp: now + 3_600_000 });
  await renewSignins(hub);
  expect(sealedOn()).toEqual(["lab=s1'''"]);
  expect(copies.get("mac")?.fp).toBe("s1''");
  await call(bob, "model_signin", { provider: "openai" });
  await call(bob, "model_signin", { provider: "openai", code: callback });
  await spread(hub);
  // Signing in anew replaces it everywhere it can be.
  expect(sealedOn()).toEqual(["lab=s2"]);
  expect(sealedOn()).not.toContain("mac=s1''");
  link.can = (_m, cap) => link.caps.has(cap);
  // A former holder returning with a longer-lived sign-in must not replace the new account.
  copies.set("mac", { fp: "previous", exp: now + 30 * 86_400_000 });
  await renewSignins(hub);
  expect(copies.get("lab")?.fp).toBe("s2");
  expect(sealedOn()).toEqual(["lab=s2"]);
  copies.delete("mac");
  await spread(hub);
  expect(sealedOn()).toEqual(["lab=s2", "mac=s2"]);
  // Removing the account invalidates an outstanding callback, even when it was started anew.
  await call(bob, "model_signin", { provider: "openai" });
  await call(bob, "model_signin_remove", { provider: "openai" });
  await expect(call(bob, "model_signin", { provider: "openai", code: callback })).rejects.toMatchObject({ code: "invalid" });
  expect(sealedOn()).toBeUndefined();
  expect(copies.size).toBe(0);
  await expect(call(bob, "model_signin", { provider: "openai", machineId: "nowhere" })).rejects.toMatchObject({ code: "invalid" });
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
  // The machine may install Claude Code before it has a page.
  expect(link.waits.at(-1)).toBe(600_000);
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

test("claude_subscription_set tries a pasted token before saving and refuses a rejected one in plain words", async () => {
  const { hub, link, call, bob } = setup();
  link.caps.add("claude_token_trial");
  let rejectTrial = true;
  const answer = link.answer;
  link.answer = (m, c) => {
    if (c.op === "claude_account_test" && c.trial !== undefined) {
      return rejectTrial
        ? { kind: "claude_account_tested", ok: false, error: "https://api.anthropic.com refused it (HTTP 401): authentication_error", refused: true }
        : { kind: "claude_account_tested", ok: true };
    }
    if (c.op === "claude_account_test") {
      return { kind: "claude_account_tested", ok: false, error: "https://api.anthropic.com refused it (HTTP 401): invalid bearer token" };
    }
    return answer(m, c);
  };
  // A refused token is never saved and never relayed to any machine.
  await expect(call(bob, "claude_subscription_set", { sealed: [{ machineId: "lab", sealed: SEALED }] })).rejects.toMatchObject({
    code: "invalid",
    message: "Claude refused this token.",
    fix: "Sign in with Claude again, or paste a new token.",
  });
  expect(link.calls.filter(([, c]) => c.op === "claude_account_secret")).toEqual([]);
  expect(hub.db.all("SELECT * FROM claude_accounts")).toEqual([]);

  // A valid token passes trial and is saved; if a later Test is refused, plainRefusal says so without command names.
  rejectTrial = false;
  await call(bob, "claude_subscription_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  const tested = await call(bob, "claude_account_test", { account: "mine" });
  expect(tested.test).toMatchObject({ ok: false, error: "Claude refused this token. Sign in with Claude again, or paste a new token." });
});

test("spread coalesces concurrent calls and catches a secret added mid-flight", async () => {
  const { hub, link, call, ann, bob } = setup();
  const at = "2026-11-08T10:00:00.000Z";
  const boxPubKey = Buffer.alloc(32, 7).toString("base64");
  for (const m of ["lab", "mac"]) {
    store(hub).machineUpsert({ machineId: m, name: m, nodeVersion: "1", status: "online", lastSeenAt: at, boxPubKey } as never);
  }
  // Ann connects on lab only; mac needs it via spread once reseal is available.
  await call(ann, "claude_subscription_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>((r) => (firstStarted = r));
  const gate = new Promise<void>((r) => (releaseFirst = r));
  let reseals = 0;
  const baseRequest = link.request.bind(link);
  link.request = async (m, frame) => {
    const c = frame.call as Record<string, unknown>;
    if (c.op === "claude_account_reseal") {
      reseals++;
      if (reseals === 1) {
        firstStarted();
        await gate;
      }
      return { id: "1", result: { ok: { kind: "resealed", sealed: SEALED } } };
    }
    return baseRequest(m, frame);
  };
  link.caps.add("claude_reseal");
  // Launch three concurrent spreads while the first reseal is in flight; Bob saves a secret mid-flight.
  const p1 = spread(hub);
  await started;
  await call(bob, "claude_subscription_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  const p2 = spread(hub);
  const p3 = spread(hub);
  releaseFirst();
  await Promise.all([p1, p2, p3]);
  // Both Ann's and Bob's subscriptions reached mac, each resealed exactly once.
  expect(reseals).toBe(2);
  const subs = new ClaudeAccountStore(hub.db).subscriptions();
  for (const who of ["p_aaaaaaaa", "p_bbbbbbbb"]) {
    expect(subs.get(who)?.sealedOn.map((x) => x.machineId).sort()).toEqual(["lab", "mac"]);
  }
});

test("onepassword.forTask resolves active starter token directly and ignores removed people or absent orders", async () => {
  const { hub, call, bob } = setup();
  await call(bob, "onepassword_set", { sealed: [{ machineId: "lab", sealed: SEALED }] });
  hub.db.conn
    .query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (?, ?, ?, ?, ?)")
    .run(1, "lab", "p1", "open", JSON.stringify({ workstreamId: "W1", startedBy: { personId: "p_bbbbbbbb" } }));
  expect(opForTask(hub.db, undefined, "lab")).toBeUndefined();
  expect(opForTask(hub.db, "W1", "lab")).toBe("p_bbbbbbbb");
  expect(opForTask(hub.db, "W1", "mac")).toBeUndefined();
  // Once Bob is removed, his token is no longer handed out for his order.
  hub.db.conn.query("UPDATE people SET removed_ms = 1000 WHERE person_id = ?").run("p_bbbbbbbb");
  expect(opForTask(hub.db, "W1", "lab")).toBeUndefined();
});
