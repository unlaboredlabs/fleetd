// The Claude accounts and the team's Gemini key, with two instances on one database: a key sealed to each machine relayed by the instance
// that doesn't hold its link, a Test, a person's own subscription and choice, whose work a launch is, a lead's and
// a task's launch on their account, a removed person, and two teams whose machines and people share their names. No
// key or token is in a row, an event or a log line: the nodes here are stand-ins that open what they are handed with
// a key of their own.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ClaudeAccount, ProjectRef } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { KEY_REFUSED, KEY_REFUSED_FIX } from "fleetd/hub/claude_accounts/refusal";
import { accountKey, CAP_CLAUDE_ACCOUNTS, CONNECT_REFUSAL } from "fleetd/hub/claude_accounts/setup";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_KEY_TRIAL, CAP_CLAUDE_LOGIN, CAP_CLAUDE_SIGNIN } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { SessionLaunch } from "fleetd/shared/sessions";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { createEnrollToken } from "../../src/link/enrol.ts";
import { FORGET_JOB, forTask, setThreadAccount, subscriptions, threadAccount } from "../../src/vault/claude_accounts.ts";
import { database, instance, key, mcpClient, project, type TestDb } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { AT, project as checkout, running } from "../tasks/machine.ts";

const OWNER = "p_owneraaa";
const MEMBER = "p_memberaa";
const HUB: ClaudeAccount = { kind: "hub" };
const at = new Date(NOW).toISOString();

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
/** What the service warned of, where a key must never be. */
const warned: string[] = [];
const warn = console.warn;

beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  console.warn = (...said: unknown[]) => void warned.push(said.join(" "));
});
beforeEach(async () => {
  clock.at = NOW;
  await Promise.all([one.beat(), two.beat()]);
});
afterAll(async () => {
  console.warn = warn;
  for (const node of nodes) node.close();
  await Promise.all(teams.map((t) => t.stop()));
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

type SecretCall =
  | { op: "claude_account_secret"; account: ClaudeAccount; set?: { sealed?: string; endpoint?: string } }
  | { op: "gemini_key"; set?: { sealed?: string; endpoint?: string } };

/** A machine's node: keeps each account's secret as a node does, opened with its own key, and answers a Test. */
class Machine {
  /** What it holds, by the account's key. */
  readonly holds = new Map<string, { value: string; endpoint?: string }>();
  /** Set, a forget waits for it before the node answers. */
  slowForget?: () => Promise<void>;
  /** What happens before it answers a sign-in's page: Claude Code's download takes its time. */
  beforePage?: () => void;
  /** The accounts it was asked to try. */
  readonly tested: ClaudeAccount[] = [];
  /** The keys it tried before they were saved, and those its endpoint refuses. */
  readonly trials: string[] = [];
  readonly refuses = new Set<string>();
  /** What its one tiny claude call says. */
  claude: { ok: boolean; error?: string } = { ok: true };
  /** The credentials its own claude settings set. */
  overrides: string[] = [];
  /** Set before it links, it has sessions as a node does: the launches it was asked for, each started. */
  launches?: SessionLaunch[];
  /** The plan its agy is signed in on, and how often it was asked. */
  agy?: string;
  agyAsked = 0;
  /** The people whose Sign in with Claude waits here for its code. */
  readonly signins = new Set<string>();
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
  ) {}

  get boxKey(): Uint8Array {
    return publicKeyOf(this.secret);
  }

  /** Links to the n-th instance. */
  async link(n: number, capabilities = [CAP_CLAUDE_ACCOUNTS]): Promise<this> {
    // Its runner's info is this stand-in's to answer: it says what the machine's own claude settings set.
    // fleetd's computers enroll with the service's own runner code, never a person's.
    const enrollToken =
      this.machineId === RUNNER_ID ? (await one.service.db.transaction(this.t.id, (tx) => createEnrollToken(tx, clock, RUNNER_ID, true))).token : await this.t.code(this.machineId);
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities, enrollToken, runner: false });
    nodes.push(this.node);
    // Its hello gives its own box key, which the workspace seals what it hands it to.
    const send = this.node.ws.send.bind(this.node.ws);
    this.node.ws.send = (data: string | ArrayBufferLike | ArrayBufferView) =>
      send(typeof data === "string" && data.startsWith('{"t":"hello"') ? JSON.stringify({ ...JSON.parse(data), boxPubKey: Buffer.from(this.boxKey).toString("base64") }) : (data as never));
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame;
      if (frame.t === "session_call") void this.call(frame as never);
      if (frame.t === "node_action" && (frame.action === "claude_login" || frame.action === "claude_login_code")) void this.hostedLogin(frame as never);
      if (frame.t === "node_action" && frame.action === "antigravity_status") {
        this.agyAsked++;
        this.node.send({ t: "node_action_result", id: frame.id, ok: true, message: "", ...(this.agy ? { signed_in: this.agy } : {}) } as never);
      }
    });
    await until(async () => (await this.t.machine(this.machineId))?.status === "online" && (await this.t.link(this.machineId))?.runner, `${this.machineId} online`);
    return this;
  }

  /** Sign in with Claude as fleetd's computers make it: claude.ai's page, then for the
   * code it shows the token `claude setup-token` printed, sealed to each machine's box key the workspace names. */
  private hostedLogin(f: { id: string; action: string; person: string; code?: string; boxes?: { machineId: string; boxPubKey: string }[] }): void {
    const answer = (out: Record<string, unknown>) => this.node.send({ t: "node_action_result", id: f.id, message: "", ...out } as never);
    if (f.action === "claude_login") return answer({ ok: true, login_url: "https://claude.ai/oauth/authorize?code=true" });
    if (f.code !== "right-code") return answer({ ok: false, message: "Claude refused that code" });
    const token = `tok-signed-in-${f.person}`;
    answer({
      ok: true,
      seals: (f.boxes ?? []).map((b) => ({ machineId: b.machineId, sealed: Buffer.from(sealBox(new Uint8Array(Buffer.from(b.boxPubKey, "base64")), new Uint8Array(Buffer.from(token)))).toString("base64") })),
    });
  }

  /** `value` as the app seals it to this machine. */
  seal(value: string) {
    return { machineId: this.machineId, sealed: Buffer.from(sealBox(this.boxKey, new Uint8Array(Buffer.from(value)))).toString("base64") };
  }

  private async call(f: { id: string; call: SecretCall | { op: "claude_signin"; personId: string; code?: string } | { op: "claude_account_test"; account: ClaudeAccount } | { op: "runner_info" | "subscribe" | "default_branch" | "read_file" } | ({ op: "launch" } & SessionLaunch) }): Promise<void> {
    const ok = (out: Record<string, unknown>) => this.node.send({ t: "session_reply", id: f.id, result: { ok: out } } as never);
    const call = f.call;
    if (call.op === "runner_info") return ok({ kind: "runner_info", runner: "claude", supported: "*", versionOk: true, login: "logged_in", accountOverrides: this.overrides });
    if (call.op === "subscribe" || call.op === "default_branch" || call.op === "read_file" || call.op === "launch") {
      if (!this.launches) return;
      if (call.op === "default_branch") return ok({ kind: "default_branch", branch: "main" });
      // Its checkout has no policy file.
      if (call.op === "read_file") return ok({ kind: "file" });
      if (call.op === "launch") {
        this.launches.push(call);
        return ok({ kind: "launched", summary: running(call.sessionId, call.runId) });
      }
      // Its first words on a subscription: its project, no session, and that it has said it all.
      for (const event of [{ type: "snapshot", projects: [checkout], sessions: [] }, { type: "caught_up" }]) this.node.send({ t: "machine_event", seq: 1, at: AT, event } as never);
      return ok({ kind: "done" });
    }
    if (call.op === "claude_signin") {
      // Sign in with Claude as fleetd's node makes it (`claude setup-token`): the page first, then the code it shows;
      // a wrong code leaves it waiting for the right one.
      const { personId, code } = call;
      if (code === undefined) return void (this.beforePage?.(), this.signins.add(personId), ok({ kind: "claude_signin", loginUrl: "https://claude.ai/oauth/authorize?code=true" }));
      if (!this.signins.has(personId)) return this.node.send({ t: "session_reply", id: f.id, result: { err: { message: "no Claude sign-in is waiting here" } } } as never);
      if (code !== "right-code") return this.node.send({ t: "session_reply", id: f.id, result: { err: { message: "Claude refused that code" } } } as never);
      this.signins.delete(personId);
      const token = `tok-signed-in-${personId}`;
      this.holds.set(personId, { value: token });
      return ok({ kind: "claude_signin", fingerprint: fingerprintOf(token) });
    }
    if (call.op === "claude_account_test") {
      const trial = (call as { trial?: { sealed?: string } }).trial;
      if (trial?.sealed !== undefined) {
        // A key tried before it is saved, kept nowhere: the endpoint refuses those in `refuses`.
        const value = Buffer.from(openSealed(this.secret, new Uint8Array(Buffer.from(trial.sealed, "base64"))) ?? []).toString("utf8");
        this.trials.push(value);
        return ok({ kind: "claude_account_tested", ok: !this.refuses.has(value), ...(this.refuses.has(value) ? { error: "HTTP 401", refused: true } : {}) });
      }
      this.tested.push(call.account);
      return ok({ kind: "claude_account_tested", ...this.claude });
    }
    if (call.op !== "claude_account_secret" && call.op !== "gemini_key") return;
    const k = call.op === "gemini_key" ? "gemini" : accountKey(call.account);
    const saved = call.op === "gemini_key" ? "gemini_key_saved" : "claude_account_saved";
    if (!call.set) {
      await this.slowForget?.();
      this.holds.delete(k);
      return ok({ kind: saved });
    }
    const before = this.holds.get(k);
    let value = before?.value;
    if (call.set.sealed !== undefined) {
      const opened = openSealed(this.secret, new Uint8Array(Buffer.from(call.set.sealed, "base64")));
      if (!opened) return this.node.send({ t: "session_reply", id: f.id, result: { err: { message: "the box doesn't open with this machine's key" } } } as never);
      value = Buffer.from(opened).toString("utf8");
    }
    if (value === undefined) return ok({ kind: saved });
    this.holds.set(k, { value, ...(call.set.endpoint !== undefined ? { endpoint: call.set.endpoint } : {}) });
    ok({ kind: saved, fingerprint: fingerprintOf(value) });
  }
}

/** A team with an owner's and a member's device, each a client of one instance alone, and a project `p1` on `devbox`. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${OWNER}, 'Ada', 'owner', 0), (${t.id}, ${MEMBER}, 'Grace', 'member', 1)`;
  const device = async (port: number, who: string, role: "admin" | "operate") => mcpClient([port], name, await key(db, t.id, who, { role, human: true, person: who }));
  const { projectRef, workstreamId } = await project(db, t.id, "devbox", "p1");
  // The order has its brief: a draft's lead is started when its machine links (src/leads/follow.ts), by a job that
  // isn't these tests' to run.
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${brief}::jsonb) where team_id = ${t.id}`;
  return {
    t,
    /** The owner's device, on instance two. */
    owner: await device(two.httpPort, OWNER, "admin"),
    /** The member's, on instance one. */
    member: await device(one.httpPort, MEMBER, "operate"),
    agent: await mcpClient([one.httpPort], name, await key(db, t.id, "agent", { role: "admin" })),
    r: projectRef as ProjectRef,
    order: workstreamId,
    /** The order is `person`'s: they started it. */
    startedBy: (person: string, order = workstreamId) =>
      db.admin`update workstreams set data = data || ${{ startedBy: { personId: person, name: "x" } }}::jsonb where team_id = ${t.id} and n = ${Number(order.slice(1))}`,
    on: <T>(i: Instance, work: (tx: Tx) => Promise<T>) => i.service.db.transaction(t.id, work),
  };
}

const rows = async (teamId: string) => [...(await db.admin<{ account: string; data: Record<string, unknown> }[]>`select account, data from claude_accounts where team_id = ${teamId} order by account`)];
const queued = async (teamId: string, kind: string) => (await db.admin<{ data: Record<string, unknown> }[]>`select data from jobs where team_id = ${teamId} and kind = ${kind} order by due_at`).map((x) => x.data);

/** Runs what is due on `i` until nothing is. */
async function work(i: Instance): Promise<void> {
  while ((await i.jobs()) > 0);
}

/** Everything the database holds of a team's Claude accounts, its jobs and events, and every line warned of, as text. */
async function kept(teamId: string): Promise<string> {
  const tables = [];
  for (const table of ["claude_accounts", "claude_choices", "claude_settings", "thread_accounts", "jobs", "events"]) {
    tables.push(await db.admin.unsafe(`select to_jsonb(x)::text as row from ${table} x where team_id = $1`, [teamId]));
  }
  return JSON.stringify([tables, warned]);
}

test("the workspace's API key reaches each machine through the instance that doesn't hold its link, and only its fingerprint is kept", async () => {
  const { t, owner, member, agent } = await a("relayed");
  const m = await new Machine(t).link(0);
  const far = new Machine(t, "buildbox");
  expect(await t.holder("devbox")).toBe("one");

  // Nothing set up: every machine runs on its own login.
  expect(await owner.call("claude_accounts_get")).toMatchObject({ leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, people: [{ person: { personId: OWNER } }, { person: { personId: MEMBER } }] });

  // The owner's device talks to instance two; devbox's socket is on instance one. buildbox never linked.
  const set = await owner.call<{ hubApi: Record<string, unknown>; missingOn: string[]; next: string }>("claude_hub_api_set", { sealed: [m.seal("sk-hub-key-1"), far.seal("sk-hub-key-1")], endpoint: "https://api.example/v1" });
  const print = fingerprintOf("sk-hub-key-1");
  expect(set.hubApi).toEqual({ endpoint: "https://api.example/v1", sealedOn: [{ machineId: "devbox", fingerprint: print }], updatedAt: at, updatedBy: { name: "Ada", personId: OWNER } });
  expect(set.missingOn).toEqual([]);
  expect(set.next).toContain("Machine buildbox is offline.");
  expect(m.holds.get("hub")).toEqual({ value: "sk-hub-key-1", endpoint: "https://api.example/v1" });
  expect(await rows(t.id)).toEqual([{ account: "hub", data: set.hubApi }]);

  // With no new seal the machines keep the key; the endpoint as it is now goes to each.
  const kept2 = await owner.call<{ hubApi: Record<string, unknown> }>("claude_hub_api_set", {});
  expect(kept2.hubApi).toEqual({ sealedOn: [{ machineId: "devbox", fingerprint: print }], updatedAt: at, updatedBy: { name: "Ada", personId: OWNER } });
  expect(m.holds.get("hub")).toEqual({ value: "sk-hub-key-1" });

  // Everyone reads it; a member sees themself and nobody else.
  const seen = await member.call<Record<string, unknown>>("claude_accounts_get");
  expect(seen).toMatchObject({ leadsRunOn: { kind: "account", account: HUB }, hubApi: kept2.hubApi, me: { person: { personId: MEMBER }, mayUseHubApi: true, runsOn: { kind: "account", account: HUB } }, people: [] });
  expect(await agent.call<Record<string, unknown>>("claude_accounts_get")).not.toHaveProperty("me");

  // Only an owner's or admin's own device sets it up.
  for (const who of [member, agent]) {
    expect(await who.call("claude_hub_api_set", { sealed: [m.seal("sk-other")] })).toMatchObject({ refused: { code: "forbidden" } });
    expect(await who.call("claude_settings_set", { membersUseHubApi: false })).toMatchObject({ refused: { code: "forbidden" } });
    expect(await who.call("claude_hub_api_remove")).toMatchObject({ refused: { code: "forbidden" } });
  }
  expect(await owner.call("claude_hub_api_set", { sealed: [m.seal("x"), m.seal("y")] })).toMatchObject({ refused: { code: "invalid", message: "devbox is sealed to twice." } });
  expect(await owner.call("claude_hub_api_set", { sealed: [far.seal("sk-hub-key-2")] })).toMatchObject({ refused: { code: "failed", message: "No machine took it. Machine buildbox is offline." } });

  // Members barred from it: they need their own.
  expect(await owner.call("claude_settings_set", { membersUseHubApi: false })).toMatchObject({ settings: { membersUseHubApi: false } });
  expect(await member.call("claude_accounts_get")).toMatchObject({ me: { mayUseHubApi: false, runsOn: { kind: "refused", message: CONNECT_REFUSAL("Grace") } } });

  // Removed: the row goes and the node forgets the key.
  expect(await owner.call("claude_hub_api_remove")).toMatchObject({ ok: true });
  expect(m.holds.size).toBe(0);
  expect(await rows(t.id)).toEqual([]);
  expect(await owner.call("claude_hub_api_set", {})).toMatchObject({ refused: { code: "invalid", message: "The workspace has no API key to keep." } });

  const all = await kept(t.id);
  for (const secret of ["sk-hub-key-1", "sk-hub-key-2", "sk-other"]) expect(all).not.toContain(secret);
});

test("a key Claude refuses is never saved: it is refused in plain words, and the key before it stays", async () => {
  // Saved anyway, an invalid key would fail the first message with Claude Code's raw "Fix external API key".
  const { t, owner } = await a("refusedkey");
  const m = await new Machine(t).link(1, [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_KEY_TRIAL]);
  m.refuses.add("sk-bad-key");
  const good = await owner.call<{ hubApi: { sealedOn: unknown[] } }>("claude_hub_api_set", { sealed: [m.seal("sk-good-key")] });
  expect(good.hubApi.sealedOn).toEqual([{ machineId: "devbox", fingerprint: fingerprintOf("sk-good-key") }]);
  expect(await owner.call("claude_hub_api_set", { sealed: [m.seal("sk-bad-key")] })).toMatchObject({
    refused: { code: "invalid", message: KEY_REFUSED, fix: KEY_REFUSED_FIX },
  });
  expect(m.trials).toEqual(["sk-good-key", "sk-bad-key"]);
  expect(m.holds.get("hub")?.value).toBe("sk-good-key");
  expect((await rows(t.id)).find((r) => r.account === "hub")?.data).toMatchObject({ sealedOn: [{ machineId: "devbox", fingerprint: fingerprintOf("sk-good-key") }] });
  // A Test that Claude Code refused says so in plain words, not its own "Fix external API key".
  m.claude = { ok: false, error: "Invalid API key · Fix external API key" };
  expect(await owner.call<{ test: { error?: string } }>("claude_account_test", { account: "hub_api" })).toMatchObject({ test: { ok: false, error: KEY_REFUSED } });
  expect(await kept(t.id)).not.toContain("sk-bad-key");
});

test("a removed person's subscription is gone with them, and a job has the nodes forget it", async () => {
  const { t, owner, member, r, order, startedBy, on } = await a("left");
  const m = await new Machine(t).link(0);
  await owner.call("claude_hub_api_set", { sealed: [m.seal("sk-hub-key-5")] });
  await member.call("claude_subscription_set", { sealed: [m.seal("tok-of-grace-2")] });
  await member.call("claude_choice_set", { choice: "subscription" });
  await startedBy(MEMBER);
  expect(await on(one, (tx) => forTask(tx, r, order, "devbox"))).toEqual({ kind: "person", personId: MEMBER });

  expect(await owner.call("person_remove", { personId: MEMBER })).not.toHaveProperty("refused");
  expect((await rows(t.id)).map((x) => x.account)).toEqual(["hub"]);
  expect(await db.admin`select 1 from claude_choices where team_id = ${t.id}`).toHaveLength(0);
  expect(await on(one, (tx) => forTask(tx, r, order, "devbox"))).toMatchObject({ message: "This order's starter is no longer on this workspace." });
  expect(await queued(t.id, FORGET_JOB)).toEqual([{ account: { kind: "person", personId: MEMBER }, machines: ["devbox"] }]);
  expect(m.holds.has(MEMBER)).toBe(true);

  // Instance two runs the job; devbox's socket is on instance one. The node is slow to answer: meanwhile no
  // connection of the service's stays in a transaction (the team's run beside the job ends its own short ones).
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  m.slowForget = () => (asked.resolve(), answer.promise);
  const ran = work(two);
  await asked.promise;
  const open = () => db.admin<{ n: string }[]>`
    select count(*) as n from pg_stat_activity where datname = current_database() and usename = 'fleetd_service' and state like 'idle in transaction%'`;
  await until(async () => Number((await open())[0]?.n) === 0, "the service's connections out of their transactions");
  expect(m.holds.has(MEMBER)).toBe(true);
  answer.resolve();
  await ran;
  await until(async () => (await queued(t.id, FORGET_JOB)).length === 0, "the job's end");
  expect(m.holds.has(MEMBER)).toBe(false);
  expect(m.holds.has("hub")).toBe(true);
  expect(await queued(t.id, FORGET_JOB)).toEqual([]);
  expect(await kept(t.id)).not.toContain("tok-of-grace-2");
});

test("removing a member forgets all their slots and no one else's", async () => {
  const { t, owner } = await a("removed-slots");
  const extra = `${MEMBER}.${"f".repeat(32)}`;
  for (const slot of [MEMBER, extra, OWNER]) {
    await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, ${slot}, '{"sealedOn":[]}')`;
    for (const provider of ["google", "openai"]) {
      await db.admin`insert into model_accounts (team_id, provider, account, data) values (${t.id}, ${provider}, ${slot}, '{"sealedOn":[]}')`;
      await db.admin`insert into hosted_model_signins (team_id, provider, person_id, sealed, fingerprint, set_ms) values (${t.id}, ${provider}, ${slot}, ${new Uint8Array([1])}, 'fake', 0)`;
    }
  }
  expect(await owner.call("person_remove", { personId: MEMBER })).not.toHaveProperty("refused");
  expect((await rows(t.id)).map(row => row.account)).toEqual([OWNER]);
  expect((await db.admin<{ account: string }[]>`select account from model_accounts where team_id = ${t.id}`).map(row => row.account)).toEqual([OWNER, OWNER]);
  expect((await db.admin<{ person_id: string }[]>`select person_id from hosted_model_signins where team_id = ${t.id}`).map(row => row.person_id)).toEqual([OWNER, OWNER]);
});

test("a person's extra sign-in survives removing their legacy account, even on a repeated removal", async () => {
  const { t, member, owner, on, r, order, startedBy } = await a("extra-signin");
  const machine = await new Machine(t).link(0, [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_SIGNIN, CAP_ACCOUNT_SLOTS]);
  await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, ${MEMBER}, ${ { sealedOn: [{ machineId: "devbox", fingerprint: "abcd" }], connectedAt: AT } }::jsonb)`;
  const list = async () => (await member.call<{ me: { accounts: { account: ClaudeAccount }[] } }>("claude_accounts_get")).me.accounts.map(row => accountKey(row.account));
  expect(await list()).toEqual([MEMBER]);
  expect(await member.call("claude_signin", { add: true, machineId: "devbox" })).toHaveProperty("loginUrl");
  const slot = [...machine.signins][0]!;
  expect(slot).toMatch(new RegExp(`^${MEMBER}\\.[a-f0-9]{32}$`));
  const elsewhere = await mcpClient([two.httpPort], "extra-signin", await key(db, t.id, MEMBER, { role: "operate", human: true, person: MEMBER }));
  expect(await elsewhere.call("claude_signin", { code: "right-code" })).toHaveProperty("signedIn", true);
  expect(await list()).toEqual([MEMBER, slot]);
  await startedBy(MEMBER);
  const limits = [MEMBER, slot, OWNER].map((account, index) => ({ account, limitType: "weekly", status: "allowed", utilization: [0.92, 0.41, 0][index], observedAt: at }));
  await db.admin`update machine_links set load = ${{ limits }}::jsonb where team_id = ${t.id} and machine_id = 'devbox'`;
  expect(await on(two, tx => forTask(tx, r, order, "devbox"))).toEqual({ kind: "person", personId: MEMBER, accountId: slot });
  expect(await member.call("claude_accounts_get")).toMatchObject({ me: { accounts: [{ room: 8 }, { room: 59 }] } });
  expect(await owner.call("claude_subscription_remove", { accountId: slot })).toHaveProperty("refused");
  await member.call("claude_subscription_remove", { accountId: MEMBER });
  await member.call("claude_subscription_remove", { accountId: MEMBER });
  expect(await list()).toEqual([slot]);
  expect(machine.holds.has(slot)).toBe(true);
  await member.call("claude_subscription_remove", {});
  expect(await list()).toEqual([]);
  expect(machine.holds.has(slot)).toBe(false);
});

test("a machine's reported room counts for a sign-in its row says that machine holds; one held by several machines takes its room from each", async () => {
  const { t, member, startedBy, r, order, on } = await a("room-holders");
  await new Machine(t).link(0, [CAP_CLAUDE_ACCOUNTS, CAP_ACCOUNT_SLOTS]);
  await new Machine(t, "other").link(1, [CAP_CLAUDE_ACCOUNTS, CAP_ACCOUNT_SLOTS]);
  const heldOn = (...machines: string[]) => ({ sealedOn: machines.map((machineId) => ({ machineId, fingerprint: "abcd" })), connectedAt: AT });
  await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, ${MEMBER}, ${heldOn("devbox")}::jsonb)`;
  // What a machine reports of the sign-in: the share used, as it saw it `seconds` after the sign-in was connected.
  const reports = (machineId: string, seconds: number, utilization: number, status = "allowed") =>
    db.admin`update machine_links set load = ${{ limits: [{ account: MEMBER, limitType: "weekly", status, utilization, observedAt: new Date(NOW + seconds * 1000).toISOString(), resetsAt: new Date(NOW + 3_600_000).toISOString() }] }}::jsonb
      where team_id = ${t.id} and machine_id = ${machineId}`;
  const mine = async () => (await member.call<{ me: { accounts: Record<string, unknown>[] } }>("claude_accounts_get")).me.accounts[0]!;
  await startedBy(MEMBER);

  // The machine that holds the sign-in says how much is left of it; one that doesn't hold it is not read for it.
  await reports("devbox", 1, 0.4);
  await reports("other", 2, 1, "rejected");
  expect(await mine()).toMatchObject({ room: 60 });
  expect(await mine()).not.toHaveProperty("limited");
  expect(await on(two, (tx) => forTask(tx, r, order, "devbox"))).toEqual({ kind: "person", personId: MEMBER });

  // Held by both, each one's reading counts, the newest first: the other machine's, then this one's again.
  await db.admin`update claude_accounts set data = ${heldOn("devbox", "other")}::jsonb where team_id = ${t.id} and account = ${MEMBER}`;
  expect(await mine()).toMatchObject({ room: 0, limited: true });
  await reports("other", 3, 0.7);
  expect(await mine()).toMatchObject({ room: 30 });
  expect(await mine()).not.toHaveProperty("limited");
  await reports("devbox", 4, 0.9);
  expect(await mine()).toMatchObject({ room: 10 });
});

test("a limit a turn hit on a sign-in counts from a machine its row says holds it", async () => {
  const { t, member, startedBy, r, order, on } = await a("room-limit-holders");
  await new Machine(t).link(0, [CAP_CLAUDE_ACCOUNTS, CAP_ACCOUNT_SLOTS]);
  await new Machine(t, "other").link(1, [CAP_CLAUDE_ACCOUNTS, CAP_ACCOUNT_SLOTS]);
  const heldOn = (...machines: string[]) => ({ sealedOn: machines.map((machineId) => ({ machineId, fingerprint: "abcd" })), connectedAt: AT });
  await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, ${MEMBER}, ${heldOn("devbox")}::jsonb)`;
  await startedBy(MEMBER);
  // The usage layer's state: a turn on `other` hit the sign-in's limit, which resets in an hour.
  const until = NOW + 3_600_000;
  const login = { exhausted: [["weekly", { clearAfterSuccessFrom: 0, until }]], recent: [], lastEvents: [], streaks: [], started: [], resumedBy: [] };
  await db.admin`insert into usage_state (team_id, state) values (${t.id}, ${{ parked: [], logins: [[`other@${MEMBER}`, login]] }}::jsonb)`;
  const mine = async () => (await member.call<{ me: { accounts: Record<string, unknown>[] } }>("claude_accounts_get")).me.accounts[0]!;

  // `other` doesn't hold the sign-in: the machine that does goes on with it.
  expect(await mine()).not.toHaveProperty("limited");
  expect(await on(two, (tx) => forTask(tx, r, order, "devbox"))).toEqual({ kind: "person", personId: MEMBER });

  // Held by both, the limit hit on `other` is the sign-in's.
  await db.admin`update claude_accounts set data = ${heldOn("devbox", "other")}::jsonb where team_id = ${t.id} and account = ${MEMBER}`;
  expect(await mine()).toMatchObject({ limited: true, limitedUntil: new Date(until).toISOString() });
});

test("new subscriptions get distinct ids and a node without slots cannot overwrite one", async () => {
  const { t, member } = await a("new-slots");
  const machine = await new Machine(t).link(0, [CAP_CLAUDE_ACCOUNTS, CAP_ACCOUNT_SLOTS]);
  const old = await new Machine(t, "old").link(1);
  for (const token of ["first", "second"]) {
    expect(await member.call("claude_subscription_set", { sealed: [machine.seal(token)], ...(token === "second" ? { add: true } : {}) })).not.toHaveProperty("refused");
  }
  expect(machine.holds.size).toBe(2);
  expect(machine.holds.has(MEMBER)).toBe(false);
  expect(await member.call("claude_subscription_set", { add: true, sealed: [old.seal("third")] })).toHaveProperty("refused");
  expect(old.holds.size).toBe(0);
  expect(await rows(t.id)).toHaveLength(2);
});

test("Sign in with Claude on a computer of the team's: its page through one instance, its code through the other, and the token replaces the one pasted before", async () => {
  const { t, member, startedBy, r, order, on } = await a("plan-own");
  const devbox = await new Machine(t).link(0, [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_SIGNIN]);
  const old = await new Machine(t, "old").link(1);
  await member.call("claude_subscription_set", { sealed: [devbox.seal("tok-pasted-3"), old.seal("tok-pasted-3")] });
  const elsewhere = mcpClient([two.httpPort], "plan-own", await key(db, t.id, MEMBER, { role: "operate", human: true, person: MEMBER }));
  type Refused = { refused: { code: string; message: string; fix?: string } };

  // A computer too old to sign in says so, and offers the pasted token instead.
  expect(await member.call<Refused>("claude_signin", { machineId: "old" })).toMatchObject({
    refused: { code: "invalid", message: "fleetd on old is too old to sign in with Claude.", fix: expect.stringContaining("paste a token instead") },
  });
  // A code with no sign-in waiting is refused in the words the app waits on.
  expect(await member.call<Refused>("claude_signin", { code: "right-code" })).toMatchObject({ refused: { code: "invalid", message: "No Claude sign-in is waiting for a code." } });

  const timers = spyOn(globalThis, "setTimeout");
  devbox.beforePage = () => (clock.at += 590_000);
  expect(await member.call("claude_signin", { machineId: "devbox" })).toMatchObject({ loginUrl: "https://claude.ai/oauth/authorize?code=true" });
  // The machine may install Claude Code before it has a page.
  expect(timers.mock.calls.map(([, ms]) => ms)).toContain(600_000);
  timers.mockRestore();
  expect(devbox.signins.has(MEMBER)).toBe(true);
  // The code has its ten minutes from the page on, however long that took.
  clock.at += 20_000;
  await Promise.all([one.beat(), two.beat()]);
  // A wrong code leaves it waiting there for the right one, which goes to devbox through the instance that doesn't
  // hold its link.
  expect(await (await elsewhere).call<Refused>("claude_signin", { code: "wrong-code" })).toMatchObject({ refused: { message: expect.stringContaining("Claude refused that code") } });
  const done = await (await elsewhere).call<{ signedIn: boolean; me: { subscription?: unknown } }>("claude_signin", { code: "right-code" });
  expect(done).toMatchObject({ signedIn: true, me: { subscription: { signedIn: true } } });
  expect(devbox.holds.get(MEMBER)?.value).toBe(`tok-signed-in-${MEMBER}`);
  const [row] = (await rows(t.id)).filter((x) => x.account === MEMBER);
  expect(row!.data).toMatchObject({ sealedOn: [{ machineId: "devbox", fingerprint: fingerprintOf(`tok-signed-in-${MEMBER}`) }], signedIn: true });
  // The other computer forgot the pasted token; the code works once.
  expect(old.holds.has(MEMBER)).toBe(false);
  expect(await member.call<Refused>("claude_signin", { code: "right-code" })).toMatchObject({ refused: { message: "No Claude sign-in is waiting for a code." } });
  expect(await db.admin`select 1 from model_signin_on where team_id = ${t.id}`).toHaveLength(0);

  // Her work runs on it.
  await member.call("claude_choice_set", { choice: "subscription" });
  await startedBy(MEMBER);
  expect(await on(one, (tx) => forTask(tx, r, order, "devbox"))).toEqual({ kind: "person", personId: MEMBER });
  // The audit log has the sign-in once: its start connected nothing.
  const audit = await db.admin<{ summary: string }[]>`select summary from audit_log where team_id = ${t.id} and kind = 'connection.added' order by at_ms`;
  expect(audit.map((x) => x.summary)).toEqual(["Connected their Claude subscription", "Connected their Claude subscription"]);
  expect(await kept(t.id)).not.toContain("tok-signed-in-");
});

test("Sign in with Claude with no machine named runs on fleetd's computers, its token sealed to each machine and kept as signed in", async () => {
  const { t, member } = await a("plan-hosted");
  type Refused = { refused: { code: string; message: string } };
  expect(await member.call<Refused>("claude_signin", {})).toMatchObject({ refused: { code: "machine_offline", message: "fleetd's computers aren't connected right now." } });
  // The start that failed leaves nothing waiting.
  expect(await member.call<Refused>("claude_signin", { code: "right-code" })).toMatchObject({ refused: { message: "No Claude sign-in is waiting for a code." } });

  const hosted = await new Machine(t, RUNNER_ID).link(1, [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_LOGIN]);
  expect(await member.call("claude_signin", {})).toMatchObject({ loginUrl: "https://claude.ai/oauth/authorize?code=true" });
  // A wrong code ends it there: the next finds none waiting, and the app offers Try again.
  expect(await member.call<Refused>("claude_signin", { code: "wrong-code" })).toMatchObject({ refused: { message: "Claude refused that code" } });
  expect(await member.call<Refused>("claude_signin", { code: "right-code" })).toMatchObject({ refused: { message: "No Claude sign-in is waiting for a code." } });

  expect(await member.call("claude_signin", {})).toMatchObject({ loginUrl: expect.any(String) });
  expect(await member.call("claude_signin", { code: "right-code" })).toMatchObject({ signedIn: true, me: { subscription: { signedIn: true } } });
  expect(hosted.holds.get(MEMBER)?.value).toBe(`tok-signed-in-${MEMBER}`);
  const [row] = (await rows(t.id)).filter((x) => x.account === MEMBER);
  expect(row!.data).toMatchObject({ sealedOn: [{ machineId: RUNNER_ID, fingerprint: fingerprintOf(`tok-signed-in-${MEMBER}`) }], signedIn: true });
  expect(await db.admin`select 1 from model_signin_on where team_id = ${t.id}`).toHaveLength(0);
  expect(await kept(t.id)).not.toContain("tok-signed-in-");
});

test("two teams with the same people and machines keep their accounts apart", async () => {
  const x = await a("apart-x");
  const y = await a("apart-y");
  const mx = await new Machine(x.t).link(0);
  const my = await new Machine(y.t).link(1);

  await x.owner.call("claude_hub_api_set", { sealed: [mx.seal("sk-of-team-x")] });
  await x.member.call("claude_subscription_set", { sealed: [mx.seal("tok-of-team-x")] });
  await x.member.call("claude_choice_set", { choice: "subscription" });
  await x.owner.call("claude_settings_set", { membersUseHubApi: false });
  await x.on(one, (tx) => setThreadAccount(tx, "devbox", "th1", HUB));

  // Team y has none of it: nothing set up, nothing on its devbox, nothing to test or remove.
  expect(await y.owner.call("claude_accounts_get")).toMatchObject({ leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true } });
  expect(await y.member.call("claude_accounts_get")).toMatchObject({ me: { runsOn: { kind: "refused", message: CONNECT_REFUSAL("Grace") } } });
  expect((await y.member.call<{ me: Record<string, unknown> }>("claude_accounts_get")).me).not.toHaveProperty("subscription");
  expect(my.holds.size).toBe(0);
  expect(await y.owner.call("claude_account_test", { account: "hub_api" })).toMatchObject({ refused: { code: "not_found" } });
  expect(await y.on(one, (tx) => forTask(tx, y.r, y.order, "devbox"))).toBeUndefined();
  expect(await y.on(two, (tx) => threadAccount(tx, "devbox", "th1"))).toBeUndefined();

  // A box sealed to team x's devbox means nothing to team y's.
  expect(await y.owner.call("claude_hub_api_set", { sealed: [mx.seal("sk-of-team-x")] })).toMatchObject({ refused: { code: "failed", message: expect.stringContaining("the box doesn't open with this machine's key") } });
  expect(await y.owner.call("claude_hub_api_remove")).toMatchObject({ ok: true });
  await y.member.call("claude_subscription_remove");

  // Team x's is as it was.
  expect(mx.holds).toEqual(
    new Map([
      ["hub", { value: "sk-of-team-x" }],
      [MEMBER, { value: "tok-of-team-x" }],
    ]),
  );
  expect((await rows(x.t.id)).map((r) => r.account)).toEqual(["hub", MEMBER]);
  expect(await rows(y.t.id)).toEqual([]);
});

test("the workspace's OpenAI key, kept beside the Claude accounts, is nobody's Claude subscription", async () => {
  const { t, on } = await a("openai-row");
  const key = { sealedOn: [{ machineId: "devbox", fingerprint: fingerprintOf("sk-openai-1") }], updatedAt: at, updatedBy: { kind: "person", personId: OWNER } };
  await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'openai', ${key}::jsonb)`;
  expect((await on(one, subscriptions)).size).toBe(0);
});

test("a model endpoint is plain http only on the person's own network: a tailnet proxy is kept, an internet host refused", async () => {
  const { t, owner } = await a("endpoints");
  const m = await new Machine(t).link(0);
  // A proxy on the person's own network that speaks plain http is taken, the same for each company's key.
  for (const endpoint of ["http://devbox.tail1234.ts.net:8317/v1", "http://192.168.1.20:8317/v1", "https://api.example/v1"]) {
    const set = await owner.call<{ hubApi: { endpoint: string } }>("claude_hub_api_set", { sealed: [m.seal("sk-hub-key-1")], endpoint });
    expect(set.hubApi.endpoint).toBe(endpoint);
  }
  // A key never crosses the internet in the clear, whichever company's it is.
  for (const tool of ["claude_hub_api_set", "openai_key_set", "gemini_key_set", "xai_key_set"]) {
    const refused = await owner.call<{ refused: { code: string; message: string } }>(tool, { sealed: [m.seal("sk-key-1")], endpoint: "http://example.com/v1" });
    expect(refused.refused).toMatchObject({ code: "invalid", message: expect.stringContaining("must start with https://: http:// is only for your own network") });
  }
});
