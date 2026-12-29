// A secret a person types for a lead's request, from the app to its sink's node, with two instances on one database:
// sealed to the team's vault key it is kept and delivered from the vault, by a job, once; sealed to the node's own key
// it goes to the node as it came. The machine is linked to the instance that doesn't take the submit. A node that is
// offline gets the hub's refusal and the request stays open; two teams whose machines share a name stay apart. A kept
// value's lead hears it is stored only once its machine holds it, and why not while it doesn't. A person may skip one
// for good, but not while its value is on its way. No value is in a row, an event or a log line.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { HumanRequest, SecretSubmitOutput, SignInDismissOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_ORDER_ENV, CAP_PROJECT_SETTINGS, CAP_SECRET_SINK_CHECK } from "fleetd/shared/node_link";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import { ToolError } from "fleetd/shared/errors";
import { LEAD_CALLS } from "../../src/chat/lead_calls.ts";
import { ports } from "../../src/chat/ports.ts";
import { create } from "../../src/chat/requests.ts";
import type { Instance } from "../../src/instance.ts";
import { markOffline } from "../../src/link/rows.ts";
import { LEAD_CALLS as ORDER_CALLS } from "../../src/orders/lead_calls.ts";
import { closeOrder, stopOrder } from "../../src/orders/workstreams.ts";
import { TRAIN_BY } from "../../src/train/fix_orders.ts";
import { reconcileSoon } from "../../src/vault/deliver.ts";
import { check, dropClosed, FOLLOW_JOB } from "../../src/vault/loops.ts";
import { database, instance, key, mcpClient, project as newOrder, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

/**
 * An order as the harness makes it, with its brief: a draft's lead is started when its machine links
 * (src/leads/follow.ts), by a job that isn't these tests' to run and whose reads their machine never answers.
 */
const project: typeof newOrder = async (db, teamId, ...rest) => {
  const made = await newOrder(db, teamId, ...rest);
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${teamId} and n = ${Number(made.workstreamId.slice(1))}`;
  return made;
};

type Refused = { refused: { code: string; message: string; fix?: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
/** What the service logged and warned of, where a value must never be. */
const said: string[] = [];
const log = { warn: console.warn, log: console.log };
/** Each line a lead was woken with, by team, from either instance. */
const wakes = new Map<string, string[]>();

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  for (const i of [one, two]) {
    const leads = ports(i.service).leads;
    ports(i.service).leads = {
      ...leads,
      wake: async (tx, r, text) => {
        const [team] = await tx<{ id: string }[]>`select current_setting('fleetd.team', true) as id`;
        wakes.set(team?.id ?? "", [...(wakes.get(team?.id ?? "") ?? []), text]);
        await leads.wake(tx, r, text);
      },
    };
  }
  console.warn = (...args: unknown[]) => void said.push(args.join(" "));
  console.log = (...args: unknown[]) => void said.push(args.join(" "));
});
beforeEach(() => resetBeat(one, two));
afterAll(async () => {
  console.warn = log.warn;
  console.log = log.log;
  for (const node of nodes) node.close();
  await stopTeamsCluster(teams, db, one, two);
});

/** A machine's node: opens what it is handed with its own box key and answers as a node does (node/secrets). */
class Machine {
  /** Each `secret_deliver` it got: its sink and the value it opened, or why it couldn't. */
  readonly got: { sink: string; secretKey: string; value?: string; requestId?: string; projectId?: string }[] = [];
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;
  /** Set: it refuses an env: or file: sink with this reason, as a node refuses a path it may not write. */
  refuse: string | undefined;
  /** Set: it refuses any value with this reason, once it has it. */
  failing: string | undefined;
  /** Set: it has the value, and answers only once this is done. */
  answers: Promise<void> | undefined;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
  ) {}

  get box(): Uint8Array {
    return publicKeyOf(this.secret);
  }

  /** Links to the n-th instance and publishes its box key. */
  async link(n: number): Promise<this> {
    const again = this.node !== undefined;
    this.node = new FakeNode(this.t.at(n).link, {
      machineId: this.machineId,
      capabilities: [CAP_ORDER_ENV, CAP_PROJECT_SETTINGS, CAP_SECRET_SINK_CHECK],
      ...(again ? { key: this.node.key } : { enrollToken: await this.t.code(this.machineId) }),
    });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame;
      if (frame.t === "node_action" && frame.action === "secret_sink_check") {
        const ok = String(frame.sink).includes(":/work/");
        this.node.send({ t: "node_action_result", id: frame.id, ok, message: ok ? "" : "Outside the allowed directories (/work)." });
      }
      if (frame.t === "secret_deliver") void this.take(frame as never);
      // A closed order's variable leaves the machine too: it says done, as a node does (a pass waits 10 s for a silent one).
      if (frame.t === "session_call" && (frame.call as { op?: string } | undefined)?.op === "order_env_drop") {
        this.node.send({ t: "session_reply", id: frame.id, result: { ok: { kind: "done" } } });
      }
    });
    await until(async () => {
      const link = await this.t.link(this.machineId);
      return (await this.t.machine(this.machineId))?.status === "online" && link?.runner && link.connection_id !== null;
    }, `${this.machineId} online`);
    // The fake's hello names a stand-in for its box key: the machine's row gets one this test opens with.
    const box = Buffer.from(this.box).toString("base64");
    await db.admin`update machines set data = jsonb_set(data, '{boxPubKey}', to_jsonb(${box}::text)) where team_id = ${this.t.id} and machine_id = ${this.machineId}`;
    return this;
  }

  /** Closes its socket; once no instance holds its link, marked offline as the silence job marks it 45 s later. */
  async away(): Promise<void> {
    this.node.close();
    await until(async () => (await this.t.link(this.machineId))?.connection_id === null, `${this.machineId} unlinked`);
    await one.service.db.transaction(this.t.id, (tx) => markOffline(tx, clock, this.machineId));
  }

  private async take(f: { id: string; sink: string; sealed: string; secretKey: string; requestId?: string; projectId?: string }): Promise<void> {
    const plain = openSealed(this.secret, new Uint8Array(Buffer.from(f.sealed, "base64")));
    const extra = { ...(f.requestId !== undefined ? { requestId: f.requestId } : {}), ...(f.projectId !== undefined ? { projectId: f.projectId } : {}) };
    if (!plain) {
      this.got.push({ sink: f.sink, secretKey: f.secretKey, ...extra });
      return this.node.send({ t: "secret_result", id: f.id, error: `the value was not sealed to ${this.machineId}'s current box key: seal it to the machine's boxPubKey again` });
    }
    const value = Buffer.from(plain).toString("utf8");
    this.got.push({ sink: f.sink, secretKey: f.secretKey, value, ...extra });
    await this.answers;
    if (this.failing !== undefined) return this.node.send({ t: "secret_result", id: f.id, error: this.failing });
    if (this.refuse !== undefined && !f.sink.startsWith("order:")) return this.node.send({ t: "secret_result", id: f.id, error: this.refuse });
    this.node.send({ t: "secret_result", id: f.id, fingerprint: fingerprintOf(value) });
  }
}

const p1 = { machineId: "devbox", projectId: "p1" };
const lead = (): LeadCaller => ({ projectRef: p1, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "th1" });

/** A team with an owner's device on each instance alone, and a project `p1` on `devbox`. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p-owner', 'Ada', 'owner', 0)`;
  const secret = await key(db, t.id, "owner", { role: "admin", human: true, person: "p-owner" });
  const on = [await mcpClient([one.httpPort], name, secret), await mcpClient([two.httpPort], name, secret)] as const;
  const order = (await project(db, t.id, "devbox", "p1")).workstreamId;
  /** The lead asks for a secret through instance `n`: the request, as it is stored. */
  const ask = async (n: number, fields: Record<string, unknown>): Promise<HumanRequest> => {
    const out = await (LEAD_CALLS.request_secret as NonNullable<(typeof LEAD_CALLS)[string]>)([one, two][n]!.service, t.id, lead(), { text: "The Stripe key", ...fields });
    return await request(out.requestId as string);
  };
  const request = async (id: string) => (await db.admin<{ data: HumanRequest }[]>`select data from requests where team_id = ${t.id} and n = ${Number(id.slice(1))}`)[0]!.data;
  /** The lead's ask through instance `n`, refused: the hub's refusal. */
  const refusedAsk = async (n: number, fields: Record<string, unknown>) =>
    await (LEAD_CALLS.request_secret as NonNullable<(typeof LEAD_CALLS)[string]>)([one, two][n]!.service, t.id, lead(), { text: "The Stripe key", ...fields }).then(
      () => undefined,
      (e: ToolError) => ({ code: e.code, message: e.message, fix: e.fix }),
    );
  const orderVars = async () =>
    await db.admin<{ workstream_id: string; name: string; fingerprint: string; request_id: string }[]>`
      select workstream_id, name, fingerprint, request_id from order_env where team_id = ${t.id} order by workstream_id, name`;
  return { t, on, ask, request, order, refusedAsk, orderVars, secret };
}

const sealed = (to: Uint8Array | string, value: string) =>
  Buffer.from(sealBox(typeof to === "string" ? new Uint8Array(Buffer.from(to, "base64")) : to, new Uint8Array(Buffer.from(value)))).toString("base64");

/** Runs what is due on `i` until nothing is, at most 50 rounds: an instance runs only some of a team's jobs a round. */
async function work(i: Instance): Promise<void> {
  for (let round = 0; round < 50; round++) if ((await i.jobs()) === 0) return;
  throw new Error("jobs still due after 50 rounds");
}

/** Everything the database holds of a team outside its sealed items, and every line logged, as text. */
async function kept(teamId: string): Promise<string> {
  const tables = [];
  for (const table of ["requests", "vault_deliveries", "vault_audit", "project_env", "jobs", "events", "chat_messages"]) {
    tables.push(await db.admin.unsafe(`select to_jsonb(x)::text as row from ${table} x where team_id = $1`, [teamId]));
  }
  const items = await db.admin`select item_id, label, meta, env_name, encode(sealed, 'escape') as sealed from vault_items where team_id = ${teamId}`;
  return JSON.stringify([tables, items, said]);
}

test("request_secret refuses file and env sinks outside the linked machine's roots before opening a form", async () => {
  const { t, refusedAsk } = await a("roots");
  const machine = await new Machine(t).link(1);
  for (const kind of ["env", "file"]) {
    expect(await refusedAsk(0, { key: "service.key", sink: `${kind}:devbox:/work-other/cache/token` })).toMatchObject({ code: "invalid", message: expect.stringContaining("/work") });
  }
  expect(await refusedAsk(0, { key: "1password.token", sink: "env:devbox:/work/p1/.env" })).toMatchObject({ code: "invalid", fix: "Ask again with envName." });
  await machine.away();
  expect(await refusedAsk(0, { key: "service.key", sink: "file:devbox:/work/p1/token" })).toMatchObject({ code: "machine_offline", message: expect.stringContaining("devbox is offline") });
  await db.admin`update machines set data = data || '{"agentsMac":true}'::jsonb where team_id = ${t.id}`;
  expect(await refusedAsk(0, { key: "service.key", sink: "file:devbox:/work/p1/token" })).toMatchObject({ code: "invalid", message: expect.stringContaining("agents' Mac") });
  expect(machine.got).toEqual([]);
  expect(await db.admin`select 1 from requests where team_id = ${t.id}`).toHaveLength(0);
});

test("a bot moves its refused answer to its own order, with no second form or old sink retries", async () => {
  const { t, on, ask, order, orderVars, refusedAsk } = await a("reroute");
  const machine = await new Machine(t).link(1);
  const key = "service.key";
  const original = await ask(0, { key, sink: "file:devbox:/work/p1/old" });
  machine.refuse = "outside cmdRoots";
  await on[0].call("secret_submit", { requestId: original.requestId, sealed: sealed(original.secret!.sealTo!, "planted-reroute") });
  const [keptItem] = await db.admin`select item_id from vault_items where team_id = ${t.id} and scope = 'project'`;
  await work(one);
  await work(two);
  machine.got.length = 0;
  machine.refuse = undefined;
  const destination = { key, sink: `order:devbox:${order}`, envName: "BUILDS_TOKEN" };
  await db.admin`insert into leases (team_id, name, holder, expires_at) values (${t.id}, 'vault.deliver:devbox', 'pass', now() + interval '1 minute')`;
  expect(await refusedAsk(1, destination)).toMatchObject({ message: expect.stringContaining("vault is delivering") });
  await db.admin`delete from leases where team_id = ${t.id} and holder = 'pass'`;
  const retry = await ask(1, destination);
  expect(retry).toMatchObject({ requestId: original.requestId, state: "stored", workstreamId: order, secret: { sink: `order:devbox:${order}`, envName: "BUILDS_TOKEN" } });
  expect(retry.evidence).toContain("moved to");
  expect(await db.admin`select 1 from requests where team_id = ${t.id}`).toHaveLength(1);
  await work(one);
  await work(two);
  expect(machine.got).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", value: "planted-reroute", projectId: "p1" }]);
  expect(await orderVars()).toEqual([{ workstream_id: order, name: "BUILDS_TOKEN", fingerprint: fingerprintOf("planted-reroute"), request_id: keptItem!.item_id }]);
  expect(await db.admin`select item_id, project_id, workstream_id, person_id, data ->> 'via' as via from vault_audit where team_id = ${t.id} and action = 'move'`).toEqual([
    { item_id: keptItem!.item_id, project_id: "p1", workstream_id: order, person_id: null, via: "request_secret" },
  ]);
  expect(await kept(t.id)).not.toContain("planted-reroute");
});

test("an answer kept offline with no delivery receipt moves only to its own bot's order", async () => {
  const { t, on, ask, order, request } = await a("offline-move");
  const machine = await new Machine(t).link(0);
  const key = "service.key";
  const original = await ask(1, { key, sink: "env:devbox:/work/p1/.env" });
  await machine.away();
  await on[1].call("secret_submit", { requestId: original.requestId, sealed: sealed(original.secret!.sealTo!, "planted-offline") });
  await work(one);
  await work(two);
  expect(await db.admin`select 1 from vault_deliveries where team_id = ${t.id}`).toHaveLength(0);
  await machine.link(1);
  const other = await project(db, t.id, "devbox", "p2");
  const out = await LEAD_CALLS.request_secret!(one.service, t.id, { ...lead(), projectRef: other.projectRef }, { key, sink: `order:devbox:${other.workstreamId}`, text: "Other bot" });
  expect((await request(out.requestId as string)).state).toBe("open");
  expect(await ask(0, { key, sink: `order:devbox:${order}` })).toMatchObject({ requestId: original.requestId, state: "stored" });
  await work(one);
  await work(two);
  expect(machine.got).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", value: "planted-offline", projectId: "p1" }]);
});

test("a key answered for one order goes to the bot's next order with no new form, after the first closed; another bot is asked", async () => {
  const { t, on, ask, request, order } = await a("reuse");
  const machine = await new Machine(t).link(1);
  const key = "cloud.api_token";
  const call = (caller: LeadCaller, fields: Record<string, unknown>) => LEAD_CALLS.request_secret!(one.service, t.id, caller, { key, text: "The builds token", ...fields });
  const orderItems = async () =>
    (await db.admin<{ workstream_id: string; env_name: string }[]>`select workstream_id, env_name from vault_items where team_id = ${t.id} and scope = 'order' order by created_ms`).map((x) => [x.workstream_id, x.env_name]);
  const sweep = () => one.service.db.transaction(t.id, (tx) => dropClosed(tx));
  const first = await ask(0, { key, sink: `order:devbox:${order}` });
  expect(first.state).toBe("open");
  await on[0].call("secret_submit", { requestId: first.requestId, sealed: sealed(first.secret!.sealTo!, "planted-reuse-1") });
  await work(one);
  await work(two);
  expect(machine.got).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", value: "planted-reuse-1", projectId: "p1" }]);
  machine.got.length = 0;

  // The order closes: its deliveries go, and the vault keeps the answer, delivered nowhere.
  await db.admin`update workstreams set state = 'done', data = jsonb_set(data, '{state}', '"done"') where team_id = ${t.id}`;
  await sweep();
  expect(await orderItems()).toEqual([[order, "CLOUD_API_TOKEN"]]);
  expect(await db.admin`select 1 from vault_deliveries where team_id = ${t.id}`).toHaveLength(0);

  // Another bot's lead asks for the same key: it was never given it, so the person is asked.
  const other = await project(db, t.id, "devbox", "p2");
  const theirs = await call({ ...lead(), projectRef: other.projectRef }, { sink: `order:devbox:${other.workstreamId}`, envName: "CLOUD_BUILDS_TOKEN" });
  expect(await request(theirs.requestId as string)).toMatchObject({ state: "open", projectRef: other.projectRef });

  // The same bot's next order, under a name of its own: delivered from the vault, no form. The other bot having a
  // variable of that name changes nothing: the bot's own kept answer comes first, and only a key it was never given
  // gets the hint to have the other bot share its variable.
  const vault = ports(one.service).vault;
  const theirVariable = { elsewhere: [{ ...other.projectRef, title: "p2" }], next: "p2 has it: ask its lead to share it (vault_share)." };
  ports(one.service).vault = { ...vault, holders: async (_tx, _r, name) => (name === "CLOUD_BUILDS_TOKEN" ? theirVariable : undefined) };
  const next = (await project(db, t.id, "devbox", "p1")).workstreamId;
  const sink = `order:devbox:${next}`;
  expect(await call(lead(), { key: "cloud.other_token", sink, envName: "CLOUD_BUILDS_TOKEN" })).toEqual(theirVariable);
  const again = await call(lead(), { sink, envName: "CLOUD_BUILDS_TOKEN" });
  ports(one.service).vault = vault;
  expect(again).toEqual({ requestId: expect.any(String), state: "stored", next: expect.stringContaining("nothing is entered again") });
  // The new order has a record of its own, answered by nobody; the first order's stays as the person answered it.
  const given = await request(again.requestId as string);
  expect(given).toMatchObject({ state: "stored", workstreamId: next, answeredBy: "fleetd:no-ask", secret: { sink, envName: "CLOUD_BUILDS_TOKEN", fingerprint: fingerprintOf("planted-reuse-1") } });
  expect(given.answeredByPerson).toBeUndefined();
  expect(given.evidence).toContain(`given again to ${sink} as CLOUD_BUILDS_TOKEN`);
  expect(await request(first.requestId)).toMatchObject({ state: "stored", workstreamId: order, secret: { sink: `order:devbox:${order}` } });
  expect(await db.admin`select 1 from requests where team_id = ${t.id} and project_key = 'devbox/p1'`).toHaveLength(2);
  // Asked once more for the order and name that has it: the same record, nothing written.
  expect(await call(lead(), { sink, envName: "CLOUD_BUILDS_TOKEN" })).toMatchObject({ requestId: again.requestId, state: "stored" });
  expect(await db.admin`select 1 from requests where team_id = ${t.id} and project_key = 'devbox/p1'`).toHaveLength(2);
  await work(one);
  await work(two);
  expect(machine.got).toEqual([{ sink, secretKey: "vault.env", value: "planted-reuse-1", projectId: "p1" }]);
  expect(await db.admin`select data ->> 'via' as via from vault_audit where team_id = ${t.id} and action = 'create' and workstream_id = ${next}`).toEqual([{ via: "request_secret" }]);

  // The closed order's copy has done its work: the newest answer is the open order's now.
  await sweep();
  expect(await orderItems()).toEqual([[next, "CLOUD_BUILDS_TOKEN"]]);

  // `anyway` asks the person for a new value instead; without it the order gets the kept one, under this name too.
  const fresh = await call(lead(), { sink, anyway: true });
  expect((await request(fresh.requestId as string)).state).toBe("open");
  expect(await call(lead(), { sink })).toMatchObject({ state: "stored" });

  // The person takes it out of the bot's Vault (in its trash, as vault_delete leaves it): the next request opens a form.
  await db.admin`update vault_items set deleted_ms = ${NOW} where team_id = ${t.id} and scope = 'order'`;
  const asked = await call(lead(), { sink });
  expect(asked.requestId).not.toBe(first.requestId);
  expect((await request(asked.requestId as string)).state).toBe("open");
  expect(await kept(t.id)).not.toContain("planted-reuse");
});

test("a kept key given again: each order keeps its own record and name, the copy is its first giver's, another value under the name stays, and `anyway` asks before a kept one moves", async () => {
  const { t, on, ask, request, order, refusedAsk, orderVars } = await a("again");
  const machine = await new Machine(t).link(1);
  const give = async (fields: Record<string, unknown>, value: string) => {
    const r = await ask(0, fields);
    await on[0].call("secret_submit", { requestId: r.requestId, sealed: sealed(r.secret!.sealTo!, value) });
    return r;
  };
  const next = (await project(db, t.id, "devbox", "p1")).workstreamId;
  const first = await give({ key: "service.first", sink: `order:devbox:${order}`, envName: "BUILD_TOKEN" }, "planted-again-1");
  await give({ key: "service.second", sink: `order:devbox:${next}`, envName: "TOKEN" }, "planted-again-2");

  // The next order's TOKEN is another key's value: the first key is refused that name, and nothing is written.
  expect(await refusedAsk(0, { key: "service.first", sink: `order:devbox:${next}`, envName: "TOKEN" })).toMatchObject({
    code: "invalid",
    message: expect.stringContaining(`${next} has a variable TOKEN`),
    fix: expect.stringContaining("another envName"),
  });
  expect(await db.admin`select 1 from requests where team_id = ${t.id}`).toHaveLength(2);

  // Under a name of its own it arrives, while the first order is still open: that order's record keeps the name its
  // commands find the key under (requests.ts `orderNames` reads each order's own stored record).
  const again = await ask(0, { key: "service.first", sink: `order:devbox:${next}`, envName: "OTHER_TOKEN" });
  expect(again).toMatchObject({ state: "stored", workstreamId: next, answeredBy: "fleetd:no-ask", secret: { sink: `order:devbox:${next}`, envName: "OTHER_TOKEN", fingerprint: fingerprintOf("planted-again-1") } });
  expect(again.requestId).not.toBe(first.requestId);
  expect(again.answeredByPerson).toBeUndefined();
  expect(await request(first.requestId)).toMatchObject({ state: "stored", workstreamId: order, secret: { sink: `order:devbox:${order}`, envName: "BUILD_TOKEN" } });
  await work(one);
  await work(two);
  const fingerprints = Object.fromEntries((await orderVars()).map((x) => [`${x.workstream_id}/${x.name}`, x.fingerprint]));
  expect(fingerprints).toEqual({
    [`${order}/BUILD_TOKEN`]: fingerprintOf("planted-again-1"),
    [`${next}/OTHER_TOKEN`]: fingerprintOf("planted-again-1"),
    [`${next}/TOKEN`]: fingerprintOf("planted-again-2"),
  });
  // The copy is the person's who entered the value, as the first is: theirs to change or delete on the Vault page.
  const makers = await db.admin<{ env_name: string; created_by: string }[]>`select env_name, created_by from vault_items where team_id = ${t.id} and scope = 'order'`;
  const by = makers.find((x) => x.env_name === "BUILD_TOKEN")!.created_by;
  expect(by).not.toBe("lead");
  expect(makers.find((x) => x.env_name === "OTHER_TOKEN")!.created_by).toBe(by);

  // A new value entered after the old one was given again meanwhile is the bot's answer: what its next order gets.
  const third = (await project(db, t.id, "devbox", "p1")).workstreamId;
  const renewal = await ask(0, { key: "service.first", sink: `order:devbox:${next}`, envName: "NEW_TOKEN", anyway: true });
  expect((await ask(0, { key: "service.first", sink: `order:devbox:${third}` })).secret?.fingerprint).toBe(fingerprintOf("planted-again-1"));
  await on[0].call("secret_submit", { requestId: renewal.requestId, sealed: sealed(renewal.secret!.sealTo!, "planted-again-4") });
  const fourth = (await project(db, t.id, "devbox", "p1")).workstreamId;
  expect(await ask(0, { key: "service.first", sink: `order:devbox:${fourth}` })).toMatchObject({ state: "stored", secret: { fingerprint: fingerprintOf("planted-again-4") } });
  await work(one);
  await work(two);

  // A value its file refused: `anyway` asks the person for a new one, and the kept one moves nowhere.
  const original = await ask(0, { key: "service.other", sink: "file:devbox:/work/p1/old" });
  machine.refuse = "outside cmdRoots";
  await on[0].call("secret_submit", { requestId: original.requestId, sealed: sealed(original.secret!.sealTo!, "planted-again-3") });
  await work(one);
  await work(two);
  machine.refuse = undefined;
  const fresh = await ask(0, { key: "service.other", sink: `order:devbox:${next}`, anyway: true });
  expect(fresh.state).toBe("open");
  expect(fresh.requestId).not.toBe(original.requestId);
  expect((await request(original.requestId)).secret?.sink).toBe("file:devbox:/work/p1/old");
  expect(await db.admin`select 1 from vault_audit where team_id = ${t.id} and action = 'move'`).toHaveLength(0);
  expect(await kept(t.id)).not.toContain("planted-again");
});

/** A team whose bot was given `cloud.api_token` for its first order, since closed and swept: the vault keeps the answer. */
async function keptAnswer(name: string, value: string) {
  const { t, on, ask, request, order } = await a(name);
  await new Machine(t).link(1);
  const first = await ask(0, { key: "cloud.api_token", sink: `order:devbox:${order}` });
  await on[0].call("secret_submit", { requestId: first.requestId, sealed: sealed(first.secret!.sealTo!, value) });
  await work(one);
  await work(two);
  await db.admin`update workstreams set state = 'done', data = jsonb_set(data, '{state}', '"done"') where team_id = ${t.id}`;
  const sweep = () => one.service.db.transaction(t.id, (tx) => dropClosed(tx));
  await sweep();
  /** The bot's order variables as its Vault page lists them, or its trash. */
  const listed = async (trash = false) => (await on[0].call<{ items: { itemId: string; envName?: string }[] }>("vault_list", { ...p1, kind: "env", trash })).items.filter((x) => x.envName === "CLOUD_API_TOKEN");
  const prints = async () => (await db.admin<{ print: string }[]>`select meta::jsonb ->> 'fingerprint' as print from vault_items where team_id = ${t.id} and scope = 'order'`).map((x) => x.print);
  /** The bot's next order asks for the key: the request, as it is stored. */
  const askNext = async () => await ask(0, { key: "cloud.api_token", sink: `order:devbox:${(await project(db, t.id, "devbox", "p1")).workstreamId}` });
  const [item] = await listed();
  return { t, on, request, sweep, listed, prints, askNext, itemId: item!.itemId };
}

test("a kept answer of a closed order can't be changed on the bot's Vault page: a save is refused, not acknowledged and lost at the next sweep", async () => {
  const { t, on, sweep, listed, prints, askNext, itemId } = await keptAnswer("kept-edit", "planted-edit-1");
  const box = (await on[0].call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  const replaced = await on[0].call<Refused>("vault_save", { itemId, sealed: sealed(box, JSON.stringify({ value: "planted-edit-2" })) });
  expect(replaced.refused).toMatchObject({ code: "invalid", message: expect.stringContaining("order is closed"), fix: expect.stringContaining("Delete it") });
  expect((await on[0].call<Refused>("vault_save", { itemId, envName: "CLOUD_OTHER_TOKEN" })).refused).toMatchObject({ code: "invalid" });
  // Nothing changed, so the sweep keeps it and the bot's next order still gets it with no form.
  await sweep();
  expect((await listed()).map((x) => x.itemId)).toEqual([itemId]);
  expect(await prints()).toEqual([fingerprintOf("planted-edit-1")]);
  expect(await askNext()).toMatchObject({ state: "stored", answeredBy: "fleetd:no-ask", secret: { fingerprint: fingerprintOf("planted-edit-1") } });
  expect(await kept(t.id)).not.toContain("planted-edit");
});

test("a kept answer of a closed order deleted on the bot's Vault page stays in its trash past the sweep, and restored it is given again", async () => {
  const { t, on, sweep, listed, prints, askNext, itemId } = await keptAnswer("kept-trash", "planted-trash-1");
  expect((await on[0].call<{ deletedMs?: number }>("vault_delete", { itemId })).deletedMs).toBe(NOW);
  await sweep();
  expect(await listed()).toEqual([]);
  expect((await listed(true)).map((x) => x.itemId)).toEqual([itemId]);
  // Restored within its 30 days it is the bot's answer again: the next order gets it with no form.
  await on[0].call("vault_restore", { itemId });
  await sweep();
  expect((await listed()).map((x) => x.itemId)).toEqual([itemId]);
  expect(await prints()).toEqual([fingerprintOf("planted-trash-1")]);
  expect(await askNext()).toMatchObject({ state: "stored", answeredBy: "fleetd:no-ask", secret: { fingerprint: fingerprintOf("planted-trash-1") } });
  expect(await kept(t.id)).not.toContain("planted-trash");
});

test("a deleted kept answer stays in its trash when the person then enters a new value for the bot's next order, and can't be restored as no answer", async () => {
  const { t, on, sweep, listed, askNext, itemId } = await keptAnswer("kept-replaced", "planted-replaced-1");
  await on[0].call("vault_delete", { itemId });
  // The bot's next order asks: a form, and the person enters another value. The old one is no answer any more.
  const form = await askNext();
  expect(form.state).toBe("open");
  await on[0].call("secret_submit", { requestId: form.requestId, sealed: sealed(form.secret!.sealTo!, "planted-replaced-2") });
  await work(one);
  await work(two);
  await sweep();
  expect((await listed(true)).map((x) => x.itemId)).toEqual([itemId]);
  // Restored it would be a closed order's variable that is no answer, and go with the next sweep: refused, it stays.
  const restore = await on[0].call<Refused>("vault_restore", { itemId });
  expect(restore.refused).toMatchObject({ code: "invalid", message: expect.stringContaining("can't be restored"), fix: expect.stringContaining("stays in the trash") });
  await sweep();
  expect((await listed()).map((x) => x.itemId)).not.toContain(itemId);
  expect((await listed(true)).map((x) => x.itemId)).toEqual([itemId]);
  expect(await kept(t.id)).not.toContain("planted-replaced");
});

test("a request is sealed to the team's vault key; what the person types is kept there and reaches the node once, through the other instance", async () => {
  const { t, on, ask, request } = await a("kept");
  const m = await new Machine(t).link(1);
  expect(await t.holder("devbox")).toBe("two");
  const r = await ask(0, { key: "stripe.test_key", sink: "env:devbox:/work/p1/.env" });
  const box = (await on[0].call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  expect(r.secret?.sealTo).toBe(box);

  const out = await on[0].call<SecretSubmitOutput>("secret_submit", { requestId: r.requestId, sealed: sealed(box, "sk_test_kept_1") });
  const print = fingerprintOf("sk_test_kept_1");
  expect(out).toEqual({ requestId: r.requestId, fingerprint: print, next: "Kept in fleetd's vault and on its way to devbox; the lead hears once it lands there." });
  expect(await request(r.requestId)).toMatchObject({ state: "stored", secret: { fingerprint: print }, evidence: `fingerprint ${print}; not delivered: on its way`, answeredBy: "human:owner" });
  // Nothing goes over the link before the write is in: the vault's pass takes it there, and only then is the lead told.
  expect(m.got).toEqual([]);
  expect(wakes.get(t.id)).toBeUndefined();
  await work(one);
  await work(two);
  expect(m.got).toEqual([{ sink: "env:devbox:/work/p1/.env", secretKey: "stripe.test_key", value: "sk_test_kept_1" }]);
  const [held] = await db.admin<{ fingerprint: string | null; error: string | null }[]>`select fingerprint, error from vault_deliveries where team_id = ${t.id}`;
  expect(held).toEqual({ fingerprint: print, error: null });
  expect((await request(r.requestId)).evidence).toBe(`fingerprint ${print}`);
  expect(wakes.get(t.id)).toHaveLength(1);
  expect(wakes.get(t.id)?.[0]).toContain("stored on devbox");

  // A settled request takes nothing more.
  const again = await on[1].call<Refused>("secret_submit", { requestId: r.requestId, sealed: sealed(box, "sk_test_kept_2") });
  expect(again.refused).toMatchObject({ code: "invalid", message: `${r.requestId} is already stored.` });

  // Asked again for the same sink, the new value replaces the vault's and goes once more.
  const r2 = await ask(1, { key: "stripe.test_key", sink: "env:devbox:/work/p1/.env" });
  await on[1].call<SecretSubmitOutput>("secret_submit", { requestId: r2.requestId, sealed: sealed(box, "sk_test_kept_3") });
  await work(two);
  await work(one);
  expect(m.got.map((g) => g.value)).toEqual(["sk_test_kept_1", "sk_test_kept_3"]);
  expect((await db.admin`select 1 from vault_items where team_id = ${t.id}`).length).toBe(1);
  expect(await kept(t.id)).not.toContain("sk_test_kept");
});

test("a sink delivery the node refuses: the lead hears why, never 'stored'; a command missing it is told so; retried, the lead hears when it lands", async () => {
  const { t, on, ask, request } = await a("refused");
  const m = await new Machine(t).link(1);
  const sink = "env:devbox:/work/p1/.config/app/production.env";
  const r = await ask(0, { key: "app.key", sink });
  const why = "/work/p1/.config/app does not exist on this machine";
  m.refuse = why;
  await on[0].call<SecretSubmitOutput>("secret_submit", { requestId: r.requestId, sealed: sealed(r.secret?.sealTo as string, "app_test_refused") });
  await work(one);
  await work(two);
  // Asked and refused (a lead's start passes over its machine too: maybe more than once).
  expect(m.got.length).toBeGreaterThan(0);
  expect(new Set(m.got.map((g) => g.sink))).toEqual(new Set([sink]));
  const print = fingerprintOf("app_test_refused");
  expect(await request(r.requestId)).toMatchObject({ state: "stored", evidence: `fingerprint ${print}; not delivered: ${why}` });
  expect(wakes.get(t.id)).toHaveLength(1);
  expect(wakes.get(t.id)?.[0]).toContain(`not delivered to devbox: ${why}`);
  expect(wakes.get(t.id)?.[0]).not.toContain("use it from its sink");

  // A command that can't read it hears the delivery failed and why, and a pass is queued to try again.
  const missing = await one.service.db.transaction(t.id, (tx) => ports(one.service).vault.undelivered(tx, "devbox", "app.key"));
  expect(missing).toEqual({ why });

  // The same refusal again is no news; once the node takes it, the lead hears it is stored.
  const asked = m.got.length;
  await work(one);
  await work(two);
  expect(m.got.length).toBeGreaterThan(asked);
  expect(wakes.get(t.id)).toHaveLength(1);
  m.refuse = undefined;
  await one.service.db.transaction(t.id, (tx) => reconcileSoon(tx, ["devbox"]));
  await work(one);
  await work(two);
  expect(m.got.at(-1)).toEqual({ sink, secretKey: "app.key", value: "app_test_refused" });
  expect((await request(r.requestId)).evidence).toBe(`fingerprint ${print}`);
  expect(wakes.get(t.id)).toHaveLength(2);
  expect(wakes.get(t.id)?.[1]).toContain("stored on devbox");
  expect(await one.service.db.transaction(t.id, (tx) => ports(one.service).vault.undelivered(tx, "devbox", "app.key"))).toBeUndefined();
  expect(await kept(t.id)).not.toContain("app_test_refused");
});

test("a value kept while the node is away reaches it when it links again; its machine keeps it when the bot's order gets it too", async () => {
  const { t, on, ask, request, order } = await a("later");
  const m = await new Machine(t).link(0);
  const r = await ask(1, { key: "npm.token", sink: "file:devbox:/work/p1/.npmrc" });
  await m.away();
  const out = await on[1].call<SecretSubmitOutput>("secret_submit", { requestId: r.requestId, sealed: sealed(r.secret?.sealTo as string, "npm_test_later") });
  expect(out.fingerprint).toBe(fingerprintOf("npm_test_later"));
  const pending = await request(r.requestId);
  expect(pending.state).toBe("stored");
  await work(one);
  await work(two);
  expect(m.got).toEqual([]);
  // It links to the other instance; the vault's follower sees `machine.online` and queues its pass.
  await m.link(1);
  await Promise.all([check(one.service, t.id), check(two.service, t.id)]);
  expect((await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${FOLLOW_JOB}`).length).toBe(1);
  await work(one);
  await work(two);
  expect(m.got).toEqual([{ sink: "file:devbox:/work/p1/.npmrc", secretKey: "npm.token", value: "npm_test_later" }]);
  await db.admin`update requests set data = ${pending}::jsonb where team_id = ${t.id} and n = ${Number(r.requestId.slice(1))}`;
  // Its machine holds it, so it stays where it is: the bot's order gets the same value beside it, and nobody enters it again.
  const again = await ask(1, { key: "npm.token", sink: `order:devbox:${order}` });
  expect(again).toMatchObject({ state: "stored", workstreamId: order, evidence: expect.stringContaining("given again to") });
  expect(again.requestId).not.toBe(r.requestId);
  expect((await request(r.requestId)).secret?.sink).toBe("file:devbox:/work/p1/.npmrc");
  expect(await db.admin`select scope from vault_items where team_id = ${t.id} order by scope`).toEqual([{ scope: "order" }, { scope: "project" }]);
});

test("a value sealed to the node's own key goes to it as it came; offline, the hub's refusal and the request stays open", async () => {
  const { t, on, ask, request } = await a("relayed");
  const m = await new Machine(t).link(1);
  const r = await ask(0, { key: "gh.token", sink: "env:devbox:/work/p1/.env", envName: "GH_TOKEN" });

  await m.away();
  const refused = await on[0].call<Refused>("secret_submit", { requestId: r.requestId, sealed: sealed(m.box, "ghp_test_relay") });
  expect(refused.refused).toMatchObject({ code: "machine_offline", fix: "Try again when devbox is online." });
  expect(refused.refused.message).toStartWith("devbox's node did not take the secret: ");
  expect((await request(r.requestId)).state).toBe("open");

  await m.link(1);
  const out = await on[0].call<SecretSubmitOutput>("secret_submit", { requestId: r.requestId, sealed: sealed(m.box, "ghp_test_relay") });
  expect(out).toEqual({ requestId: r.requestId, fingerprint: fingerprintOf("ghp_test_relay"), next: "Saved on devbox; the lead hears it in its next wake." });
  expect(m.got).toEqual([{ sink: "env:devbox:/work/p1/.env", secretKey: "gh.token", value: "ghp_test_relay" }]);
  expect((await request(r.requestId)).state).toBe("stored");
  // Relayed, never kept: the vault holds nothing and the pass sends nothing more.
  await work(one);
  await work(two);
  expect(m.got.length).toBe(1);
  expect((await db.admin`select 1 from vault_items where team_id = ${t.id}`).length).toBe(0);
  expect(await kept(t.id)).not.toContain("ghp_test_relay");
});

test("two teams whose machines share a name stay apart", async () => {
  const x = await a("left");
  const y = await a("right");
  const mx = await new Machine(x.t).link(0);
  const my = await new Machine(y.t).link(1);
  const rx = await x.ask(0, { key: "deploy.key", sink: "env:devbox:/work/p1/.env" });
  const ry = await y.ask(1, { key: "deploy.key", sink: "env:devbox:/work/p1/.env" });
  // Each team seals to its own key: one team's value doesn't open with the other's.
  expect(rx.secret?.sealTo).not.toBe(ry.secret?.sealTo);
  expect(rx.requestId).toBe(ry.requestId);

  // y's answer to its Q1 is y's alone: x's Q1 stays open.
  await y.on[0].call<SecretSubmitOutput>("secret_submit", { requestId: ry.requestId, sealed: sealed(ry.secret?.sealTo as string, "right_test_value") });
  expect((await y.request(ry.requestId)).state).toBe("stored");
  expect((await x.request(rx.requestId)).state).toBe("open");
  // A value sealed to y's key doesn't open with x's: it goes to x's node as it came, which can't open it either.
  const cross = await x.on[1].call<Refused>("secret_submit", { requestId: rx.requestId, sealed: sealed(ry.secret?.sealTo as string, "right_test_value") });
  expect(cross.refused).toMatchObject({ code: "invalid" });
  expect(mx.got).toEqual([{ sink: "env:devbox:/work/p1/.env", secretKey: "deploy.key" }]);
  expect((await x.request(rx.requestId)).state).toBe("open");
  mx.got.length = 0;
  await x.on[1].call<SecretSubmitOutput>("secret_submit", { requestId: rx.requestId, sealed: sealed(rx.secret?.sealTo as string, "left_test_value") });
  for (let i = 0; i < 2; i++) {
    await work(one);
    await work(two);
  }
  expect(mx.got).toEqual([{ sink: "env:devbox:/work/p1/.env", secretKey: "deploy.key", value: "left_test_value" }]);
  expect(my.got).toEqual([{ sink: "env:devbox:/work/p1/.env", secretKey: "deploy.key", value: "right_test_value" }]);
  expect((await x.request(rx.requestId)).state).toBe("stored");
  expect((await y.request(ry.requestId)).state).toBe("stored");
});

test("an open order's variable: sealed to the team it is the order's in the vault and reaches the node once; sealed to the node it goes as it came; both are recorded on the order", async () => {
  const { t, on, ask, request, order, orderVars } = await a("order");
  const m = await new Machine(t).link(1);
  const r = await ask(0, { key: "deploy.token", sink: `order:devbox:${order}`, envName: "DEPLOY_TOKEN" });
  expect(r).toMatchObject({ workstreamId: order, secret: { sink: `order:devbox:${order}`, envName: "DEPLOY_TOKEN" } });
  const out = await on[0].call<SecretSubmitOutput>("secret_submit", { requestId: r.requestId, sealed: sealed(r.secret?.sealTo as string, "dep_test_kept") });
  expect(out).toEqual({ requestId: r.requestId, fingerprint: fingerprintOf("dep_test_kept"), next: "Kept in fleetd's vault and delivered to its machine; the lead hears it in its next wake." });
  expect((await request(r.requestId)).state).toBe("stored");
  await work(one);
  await work(two);
  expect(m.got).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", value: "dep_test_kept", projectId: "p1" }]);
  const [item] = await db.admin<{ item_id: string; scope: string; workstream_id: string; env_name: string }[]>`
    select item_id, scope, workstream_id, env_name from vault_items where team_id = ${t.id}`;
  expect(item).toMatchObject({ scope: "order", workstream_id: order, env_name: "DEPLOY_TOKEN" });
  expect(await orderVars()).toEqual([{ workstream_id: order, name: "DEPLOY_TOKEN", fingerprint: fingerprintOf("dep_test_kept"), request_id: item!.item_id }]);

  // Sealed to the node's own key: the node writes it into the order's file, and its fingerprint is the order's row.
  const r2 = await ask(1, { key: "npm.token", sink: `order:devbox:${order}` });
  const relayed = await on[1].call<SecretSubmitOutput>("secret_submit", { requestId: r2.requestId, sealed: sealed(m.box, "npm_test_relayed") });
  expect(relayed).toEqual({ requestId: r2.requestId, fingerprint: fingerprintOf("npm_test_relayed"), next: "Saved on devbox; the lead hears it in its next wake." });
  expect(m.got.at(-1)).toEqual({ sink: `order:devbox:${order}`, secretKey: "npm.token", value: "npm_test_relayed", projectId: "p1" });
  expect((await orderVars()).find((v) => v.name === "NPM_TOKEN")).toEqual({ workstream_id: order, name: "NPM_TOKEN", fingerprint: fingerprintOf("npm_test_relayed"), request_id: r2.requestId });
  expect(await kept(t.id)).not.toContain("_test_");
});

test("an order that isn't open, isn't the project's or whose node is too old takes no variable, asked or entered", async () => {
  const { t, on, ask, request, order, refusedAsk } = await a("closed");
  const m = await new Machine(t).link(0);
  const fix = "Name an open order of this bot in the sink.";
  expect(await refusedAsk(1, { key: "k.one", sink: "order:devbox:W99" })).toEqual({ code: "invalid", message: "The bot has no order W99.", fix });
  expect(await refusedAsk(1, { key: "k.one", sink: `order:devbox:${order}`, envName: "FLEETD_TOKEN" })).toMatchObject({ code: "invalid", message: "FLEETD_TOKEN is reserved for fleetd itself: an order can't set it." });
  const r = await ask(1, { key: "k.one", sink: `order:devbox:${order}` });
  // The order closes before the person enters it: refused, and the request stays open for the lead to withdraw.
  await db.admin`update workstreams set state = 'done', data = jsonb_set(data, '{state}', '"done"') where team_id = ${t.id}`;
  const late = await on[0].call<{ refused: { code: string; message: string; fix: string } }>("secret_submit", { requestId: r.requestId, sealed: sealed(m.box, "too_late") });
  expect(late.refused).toEqual({ code: "invalid", message: `${order} is closed: its agents are done.`, fix: "Nothing to enter: tell the lead in chat if an open order still needs it." });
  expect((await request(r.requestId)).state).toBe("open");
  expect(m.got).toEqual([]);
  expect(await refusedAsk(0, { key: "k.two", sink: `order:devbox:${order}` })).toEqual({ code: "invalid", message: `${order} is closed: its agents are done.`, fix });
});

/** The lead's `close` of an order through instance `n`: what it answers, or its refusal. */
const close = (n: 0 | 1, teamId: string, workstreamId: string) =>
  ORDER_CALLS.close!([one, two][n]!.service, teamId, lead(), { workstreamId, why: "Shipped" }).catch((e: ToolError) => ({ refused: { code: e.code, message: e.message, fix: e.fix } }));
const formOpen = (order: string, form: string) => ({
  refused: {
    code: "invalid",
    message: `${order} still has a secret form open in front of the person: ${form}.`,
    fix: "Close it once they fill it in or skip it. If it is no longer needed, take it back with request_withdraw, then close.",
  },
});

test("a lead can't close an order while a secret form of it is open: what the person types is kept, and once it is filled, skipped or taken back the order closes", async () => {
  const { t, on, ask, request, order } = await a("close-form");
  const m = await new Machine(t).link(0);
  const newOrderHere = async () => (await project(db, t.id, "devbox", "p1")).workstreamId;
  const state = async (id: string) => (await db.admin<{ state: string }[]>`select state from workstreams where team_id = ${t.id} and n = ${Number(id.slice(1))}`)[0]!.state;
  // An order with no form of its own closes, whatever forms the bot's other orders and the bot itself have open.
  const [skipped, takenBack, signIn, none] = [await newOrderHere(), await newOrderHere(), await newOrderHere(), await newOrderHere()];
  const filled = await ask(0, { key: "deploy.token", sink: `order:devbox:${order}` });
  await ask(0, { key: "bot.token", sink: "env:devbox:/work/p1/.env" });
  expect(await close(1, t.id, none)).toMatchObject({ workstreamId: none, state: "done" });

  // Filled: the close is refused on either instance, the value the person then enters lands, and the order closes.
  expect(await close(0, t.id, order)).toEqual(formOpen(order, `${filled.requestId} (deploy.token)`));
  expect(await close(1, t.id, order)).toEqual(formOpen(order, `${filled.requestId} (deploy.token)`));
  expect(await state(order)).toBe("open");
  expect(await on[0].call<SecretSubmitOutput>("secret_submit", { requestId: filled.requestId, sealed: sealed(m.box, "dep_test_typed") })).toMatchObject({ fingerprint: fingerprintOf("dep_test_typed") });
  expect(m.got.map((g) => g.value)).toEqual(["dep_test_typed"]);
  expect(await close(0, t.id, order)).toMatchObject({ workstreamId: order, state: "done", next: expect.stringMatching(/^Closed\./) });

  // Skipped by the person; a form whose value goes to a file of the machine counts as the order it was asked for.
  const skip = await ask(1, { key: "npm.token", sink: "file:devbox:/work/p1/npm", workstreamId: skipped });
  expect(await close(0, t.id, skipped)).toEqual(formOpen(skipped, `${skip.requestId} (npm.token)`));
  await on[1].call("sign_in_dismiss", { requestId: skip.requestId });
  expect(await close(0, t.id, skipped)).toMatchObject({ state: "done" });

  // Taken back by the lead, as the refusal says.
  const back = await ask(0, { key: "cloud.token", sink: `order:devbox:${takenBack}` });
  expect(await close(1, t.id, takenBack)).toEqual(formOpen(takenBack, `${back.requestId} (cloud.token)`));
  await LEAD_CALLS.request_withdraw!(one.service, t.id, lead(), { requestId: back.requestId });
  expect((await request(back.requestId)).state).toBe("withdrawn");
  expect(await close(1, t.id, takenBack)).toMatchObject({ state: "done" });

  // A sign-in form an agent of the order opened, named as the person sees it.
  const form = await one.service.db.transaction(t.id, (tx) =>
    create(tx, clock, ports(one.service), {
      projectRef: p1,
      workstreamId: signIn,
      kind: "secret",
      text: "Sign in to Example",
      secret: { key: "sign_in", sink: "fill:devbox:s-1" },
      secureInput: { site: { domain: "example.com", name: "Example" }, target: "#user", label: "Sign in to Example", why: "to deploy", sessionId: "s-1", signIn: { fields: ["username", "password"] } },
    }),
  );
  expect(await close(0, t.id, signIn)).toEqual(formOpen(signIn, `${form.requestId} (Sign in to Example)`));
  expect(await state(signIn)).toBe("open");
});

test("the train's own close and a person's stop wait for no secret form", async () => {
  const { t, ask, order } = await a("close-by-itself");
  await new Machine(t).link(0);
  const other = (await project(db, t.id, "devbox", "p1")).workstreamId;
  for (const id of [order, other]) await ask(0, { key: "deploy.token", sink: `order:devbox:${id}` });
  expect(await one.service.db.transaction(t.id, (tx) => closeOrder(tx, clock, p1, order, "its PR merged", TRAIN_BY))).toMatchObject({ state: "done" });
  expect(await one.service.db.transaction(t.id, (tx) => stopOrder(tx, clock, other, "Ada stopped it", "Stopped."))).toMatchObject({ state: "stopped" });
});

/** What a skip, a second value and the lead's take-back answer while a value for the request is on its way. */
const entering = (id: string, fix: string) => ({ code: "invalid" as const, message: `${id} is being entered right now.`, fix });

test("a value on its way can't be skipped, withdrawn or entered again on any instance: it lands, or fails and can be skipped", async () => {
  const { t, on, ask, request, order } = await a("skip-late");
  const m = await new Machine(t).link(0);
  const held = () => {
    const h = Promise.withResolvers<void>();
    m.answers = h.promise;
    return h.resolve;
  };
  const skip = (n: 0 | 1, requestId: string) => on[n].call<SignInDismissOutput & Refused>("sign_in_dismiss", { requestId });
  const enter = (n: 0 | 1, requestId: string, value: string) => on[n].call<SecretSubmitOutput & Refused>("secret_submit", { requestId, sealed: sealed(m.box, value) });
  const takeBack = (requestId: string) => LEAD_CALLS.request_withdraw!(two.service, t.id, lead(), { requestId }).then(() => undefined, (e: ToolError) => ({ code: e.code, message: e.message, fix: e.fix }));

  const r = await ask(0, { key: "npm.token", sink: `order:devbox:${order}` });
  let answer = held();
  const first = enter(0, r.requestId, "npm_test_first");
  await until(async () => m.got.length === 1, "the node has the value");
  expect((await skip(1, r.requestId)).refused).toEqual(entering(r.requestId, "Skip it if that fails."));
  expect((await skip(0, r.requestId)).refused).toEqual(entering(r.requestId, "Skip it if that fails."));
  expect((await enter(1, r.requestId, "npm_test_second")).refused).toEqual(entering(r.requestId, "Enter it again if that fails."));
  expect((await on[1].call<Refused>("secret_submit", { requestId: r.requestId, sealed: sealed(r.secret!.sealTo!, "npm_test_vault") })).refused).toEqual(entering(r.requestId, "Enter it again if that fails."));
  expect(await takeBack(r.requestId)).toEqual(entering(r.requestId, "Withdraw it if that fails."));
  answer();
  expect((await first).fingerprint).toBe(fingerprintOf("npm_test_first"));
  expect((await request(r.requestId)).state).toBe("stored");
  expect((await skip(1, r.requestId)).refused).toMatchObject({ message: `${r.requestId} is already stored.` });
  // One value reached the node, the refused one is not kept, and the lead heard of no skip.
  expect(m.got.map((g) => g.value)).toEqual(["npm_test_first"]);
  expect(await db.admin`select 1 from vault_items where team_id = ${t.id}`).toHaveLength(0);
  expect(wakes.get(t.id)).toHaveLength(1);
  expect(wakes.get(t.id)?.[0]).not.toContain("skipped");

  // One that fails gives the request back at once: entered again, failing again, then skipped from the other instance.
  const r2 = await ask(1, { key: "deploy.token", sink: `order:devbox:${order}` });
  m.failing = "disk full";
  for (const n of [1, 0] as const) {
    answer = held();
    const failing = enter(n, r2.requestId, "dep_test_lost");
    await until(async () => m.got.length === (n === 1 ? 2 : 3), "the node has the value");
    answer();
    expect((await failing).refused.message).toContain("disk full");
  }
  expect((await skip(0, r2.requestId)).request).toMatchObject({ state: "withdrawn", evidence: "skipped by owner" });
});

test("a skipped secret is closed for good: a second skip and a late value are refused, and the lead is told once", async () => {
  const { t, on, ask, request } = await a("skip");
  const m = await new Machine(t).link(1);
  const agent = await mcpClient([one.httpPort], "skip", await key(db, t.id, "agent", { role: "admin" }));
  const skip = (n: 0 | 1, requestId: string) => on[n].call<SignInDismissOutput & Refused>("sign_in_dismiss", { requestId });
  const r = await ask(0, { key: "stripe.key", sink: "env:devbox:/work/p1/.env" });
  expect((await agent.call<Refused>("sign_in_dismiss", { requestId: r.requestId })).refused).toEqual({
    code: "forbidden",
    message: "Only a person skips a secret or dismisses a sign-in form.",
    fix: "Do it in the fleetd app, or with a --human key.",
  });

  // Pressed twice at once, on two instances: one closes it, the other is told so.
  const both = await Promise.all([skip(0, r.requestId), skip(1, r.requestId)]);
  expect(both.filter((o) => o.request !== undefined)).toHaveLength(1);
  expect(both.find((o) => o.refused !== undefined)?.refused).toMatchObject({ code: "invalid", message: `${r.requestId} is already withdrawn.` });
  expect(await request(r.requestId)).toMatchObject({ state: "withdrawn", evidence: "skipped by owner", answeredBy: "human:owner", answeredByPerson: { personId: "p-owner" } });
  for (const to of [r.secret!.sealTo!, m.box]) {
    expect((await on[0].call<Refused>("secret_submit", { requestId: r.requestId, sealed: sealed(to, "sk_test_late") })).refused.message).toBe(`${r.requestId} is already withdrawn.`);
  }
  await work(one);
  await work(two);
  expect(m.got).toEqual([]);
  expect(await db.admin`select 1 from vault_items where team_id = ${t.id}`).toHaveLength(0);
  expect(wakes.get(t.id)).toHaveLength(1);
  expect(wakes.get(t.id)?.[0]).toContain("skipped by owner: they chose not to give it. Don't ask for it again");
  expect(await db.admin`select summary from audit_log where team_id = ${t.id} and data ->> 'requestId' = ${r.requestId} and kind = 'approval.answered' and outcome = 'ok'`).toEqual([
    { summary: "Skipped the secret asked for: The Stripe key" },
  ]);

  // A skip and a value at the same moment: whichever is first, never both.
  for (let i = 0; i < 8; i++) {
    const got = m.got.length;
    const q = await ask(0, { key: `race.k${i}`, sink: "file:devbox:/work/p1/k" });
    const [skipped, entered] = await Promise.all([
      skip((i % 2) as 0 | 1, q.requestId),
      on[(1 - (i % 2)) as 0 | 1].call<SecretSubmitOutput & Refused>("secret_submit", { requestId: q.requestId, sealed: sealed(m.box, "race_test") }),
    ]);
    expect([skipped.request !== undefined, entered.fingerprint !== undefined].filter(Boolean)).toHaveLength(1);
    expect(m.got.length - got).toBe(skipped.request ? 0 : 1);
  }
});

test("a value whose instance died on the way holds its request for a minute, no longer", async () => {
  const { t, on, ask } = await a("skip-died");
  await new Machine(t).link(0);
  const r = await ask(0, { key: "npm.token", sink: "file:devbox:/work/p1/token" });
  await db.admin`update requests set entering_until_ms = ${clock.at + 60_000} where team_id = ${t.id} and n = ${Number(r.requestId.slice(1))}`;
  expect((await on[1].call<Refused>("sign_in_dismiss", { requestId: r.requestId })).refused).toEqual(entering(r.requestId, "Skip it if that fails."));
  clock.at += 60_000;
  expect((await on[1].call<SignInDismissOutput>("sign_in_dismiss", { requestId: r.requestId })).request).toMatchObject({ state: "withdrawn", evidence: "skipped by owner" });
});
