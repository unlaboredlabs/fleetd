// The variables' way from the vault to the nodes, with two instances on one database: a pass run by the instance
// that doesn't hold the machine's link, the node's answer coming back to it, what a failed or silent node leaves on
// record, what goes when a variable or its order does, the sweep, a machine that links again, a launch, and two
// teams whose machines share a name. No secret value is in a row, an event or a log line.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_ORDER_ENV, CAP_PROJECT_SETTINGS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { LEAD_CALLS } from "../../src/chat/lead_calls.ts";
import { OPS } from "../../src/leads/calls.ts";
import { links } from "../../src/link/area.ts";
import { launch } from "../../src/tasks/executor/sessions.ts";
import { closeOrder } from "../../src/orders/workstreams.ts";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { DELIVER_JOB, reachingOf } from "../../src/vault/deliver.ts";
import { SWEEP_JOB } from "../../src/vault/store.ts";
import { database, instance, key, mcpClient, project, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";
import { session } from "../tasks/machine.ts";
import { older, dumpTables } from "./fixtures.ts";

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Item = { itemId: string; version: number; envName?: string };
/** What a node was handed and kept: where, under which name, and the value it opened. */
type Kept = { sink: string; secretKey: string; envName?: string; projectId?: string; value: string };

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
/** What the service warned of, where a value must never be. */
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

/** A machine's node: opens what it is handed with its own key and answers as a node does. */
class Machine {
  readonly kept: Kept[] = [];
  /** The session calls it answered (`project_env`, `order_env_drop`), a secret opened as the node would. */
  readonly calls: Record<string, unknown>[] = [];
  /** Asks it got, kept or not. */
  asked = 0;
  /** The sessions it was asked to launch, each with what it had kept by then. */
  readonly launches: { sessionId: string; kept: string[] }[] = [];
  /** What it does with an ask: keeps it, refuses it with a reason, says nothing, or keeps it and says nothing (mute). */
  mode: "keep" | "refuse" | "silent" | "mute" = "keep";
  /** The bots it no longer has: a session call for one is refused as a node refuses it. */
  readonly missing = new Set<string>();
  slowProject?: string;
  resumeProject?: () => void;
  /** Set: it keeps the next `project_env` for this bot and answers with an error, once. */
  failProject?: string;
  /** Set: it holds the next ask until `resumeTake` is called. */
  slowTake = false;
  resumeTake?: () => void;
  /** Set: it says nothing to an ask once it got this many. */
  quietAfter?: number;
  /** Set: it refuses an ask for the variable of this name. */
  refuseName?: string;
  /** Its orders' variables by name, as a node keeps them: one is dropped only while its value has the fingerprint named. */
  readonly file = new Map<string, string>();
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
  ) {}

  /** Links to the n-th instance; the team then holds the key this machine opens with. */
  async link(n: number, capabilities = [CAP_ORDER_ENV, CAP_PROJECT_SETTINGS]): Promise<this> {
    const again = this.node !== undefined;
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities, ...(again ? { key: this.node.key } : { enrollToken: await this.t.code(this.machineId) }) });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame;
      if (frame.t === "secret_deliver") this.take(frame as never);
      if (frame.t === "session_call") this.call(frame as never);
    });
    await until(async () => (await this.t.machine(this.machineId))?.status === "online" && (await this.t.link(this.machineId))?.runner, `${this.machineId} online`);
    // The fake's hello names a stand-in for its box key: the machine's row gets one this test can open with.
    const box = Buffer.from(publicKeyOf(this.secret)).toString("base64");
    await db.admin`update machines set data = jsonb_set(data, '{boxPubKey}', to_jsonb(${box}::text)) where team_id = ${this.t.id} and machine_id = ${this.machineId}`;
    return this;
  }

  open(sealed: string): string {
    return Buffer.from(openSealed(this.secret, new Uint8Array(Buffer.from(sealed, "base64"))) as Uint8Array).toString("utf8");
  }

  private take(f: { id: string; sink: string; sealed: string; secretKey: string; envName?: string; projectId?: string }): void {
    if (this.slowTake) {
      this.resumeTake = () => this.take(f);
      return;
    }
    this.asked++;
    if (this.mode === "silent" || (this.quietAfter !== undefined && this.asked > this.quietAfter)) return;
    if (this.mode === "refuse") return this.node.send({ t: "secret_result", id: f.id, error: "the disk is full" });
    if (this.refuseName !== undefined && f.envName === this.refuseName) return this.node.send({ t: "secret_result", id: f.id, error: "An order's agents take at most 512 KiB of variables" });
    const value = this.open(f.sealed);
    if (f.envName !== undefined && f.sink.startsWith("order:")) this.file.set(f.envName, value);
    this.kept.push({ sink: f.sink, secretKey: f.secretKey, ...(f.envName !== undefined ? { envName: f.envName } : {}), ...(f.projectId !== undefined ? { projectId: f.projectId } : {}), value });
    if (this.mode === "mute") return;
    this.node.send({ t: "secret_result", id: f.id, fingerprint: fingerprintOf(value) });
  }

  private call(f: { id: string; call: { op: string; set?: ({ kind: "secret"; name: string; sealed: string } | { kind: "plain"; name: string; value: string })[] } & Record<string, unknown> }): void {
    const { op, set, ...rest } = f.call;
    if (op === "launch") {
      const sessionId = rest.sessionId as string;
      const project = this.calls.filter((call) => call.projectId === rest.projectId && call.op === "project_env");
      const names = project.flatMap((call) => (call.set as { name: string; secret?: string }[]).filter((entry) => entry.secret).map((entry) => entry.name));
      this.launches.push({ sessionId, kept: [...names, ...this.kept.map((k) => k.envName ?? k.secretKey)] });
      return this.node.send({ t: "session_reply", id: f.id, result: { ok: { kind: "launched", summary: session(sessionId) } } });
    }
    // Its checkout has no policy file.
    if (op === "read_file") return this.node.send({ t: "session_reply", id: f.id, result: { ok: { kind: "file" } } });
    if (op !== "project_env" && op !== "order_env_drop") return;
    const projectId = rest.projectId as string;
    if (op === "project_env" && projectId === this.slowProject) {
      this.resumeProject = () => this.call(f);
      return;
    }
    if (this.missing.has(projectId)) {
      this.calls.push({ op, projectId, refused: true });
      return this.node.send({ t: "session_reply", id: f.id, result: { err: { code: "not_found", message: `no project ${projectId} on this machine` } } });
    }
    this.calls.push({ op, ...rest, ...(set ? { set: set.map((s) => (s.kind === "secret" ? { name: s.name, secret: this.open(s.sealed) } : { name: s.name, plain: s.value })) } : {}) });
    if (op === "project_env" && projectId === this.failProject) {
      this.failProject = undefined;
      return this.node.send({ t: "session_reply", id: f.id, result: { err: { code: "failed", message: "the disk is full" } } });
    }
    if (op === "order_env_drop") {
      const name = rest.name as string | undefined;
      if (name === undefined) this.file.clear();
      else if (fingerprintOf(this.file.get(name) ?? "") === rest.fingerprint) this.file.delete(name);
    }
    this.node.send({ t: "session_reply", id: f.id, result: { ok: op === "project_env" ? { kind: "project_env", secrets: [] } : { kind: "done" } } });
  }

  /** Links to the n-th instance and says nothing more, so the link closes it and the machine goes offline. */
  async gone(n: number): Promise<this> {
    const timings = links([one, two][n]!.service).timings;
    const silenceMs = timings.silenceMs;
    // The same wait, shorter.
    timings.silenceMs = 300;
    try {
      await this.link(n);
      await this.node.closed;
    } finally {
      timings.silenceMs = silenceMs;
    }
    await until(async () => (await this.t.machine(this.machineId))?.status === "offline", `${this.machineId} offline`);
    return this;
  }
}

/** A team with an owner's device, a project `p1` on `devbox` and an open order in it. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p-owner', 'Ada', 'owner', 0)`;
  const owner = await mcpClient([one.httpPort, two.httpPort], name, await key(db, t.id, "owner", { role: "admin", human: true, person: "p-owner" }));
  const order = (await project(db, t.id, "devbox", "p1")).workstreamId;
  // The order has its brief: a draft's lead is started when its machine links (src/leads/follow.ts), by a job that
  // isn't these tests' to run.
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${t.id}`;
  const box = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  const sealed = (value: string) => Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(Buffer.from(JSON.stringify({ value }))))).toString("base64");
  const save = async (input: Record<string, unknown>, value?: string): Promise<Item> => {
    const out = await owner.call<{ item: Item; refused?: unknown }>("vault_save", { ...input, ...(value !== undefined ? { sealed: sealed(value) } : {}) });
    if (out.refused) throw new Error(JSON.stringify(out.refused));
    return out.item;
  };
  return {
    t,
    owner,
    order,
    save,
    /** A secret variable of the order or of the project, or one of the owner's own that the upgrade set aside. */
    forOrder: (envName: string, value: string, workstreamId = order) => save({ kind: "env", scope: "order", machineId: "devbox", projectId: "p1", workstreamId, envName, secret: true }, value),
    forProject: (envName: string, value: string, more: Record<string, unknown> = {}) => save({ kind: "env", scope: "project", machineId: "devbox", projectId: "p1", envName, secret: true, ...more }, value),
    setAside: (envName: string, value: string) => older(one, t.id, { kind: "env", scope: "person", personId: "p-owner", envName, meta: { secret: true } }, { value }),
  };
}

const deliveries = async (teamId: string) => [
  ...(await db.admin<{ item_id: string; machine_id: string; target: string; version: string; fingerprint: string | null; error: string | null }[]>`
    select item_id, machine_id, target, version, fingerprint, error from vault_deliveries where team_id = ${teamId} order by target collate "C", item_id collate "C"`),
];
const orderEnv = async (teamId: string) => [
  ...(await db.admin<{ workstream_id: string; name: string; fingerprint: string; request_id: string }[]>`
    select workstream_id, name, fingerprint, request_id from order_env where team_id = ${teamId} order by workstream_id, name`),
];
const audit = async (teamId: string, action: string) => [
  ...(await db.admin<{ item_id: string; machine_id: string | null; project_id: string | null; workstream_id: string | null; thread_id: string | null; data: Record<string, unknown> }[]>`
    select item_id, machine_id, project_id, workstream_id, thread_id, data from vault_audit where team_id = ${teamId} and action = ${action} order by n`),
];
const queued = async (teamId: string, kind: string) => (await db.admin<{ data: Record<string, unknown> }[]>`select data from jobs where team_id = ${teamId} and kind = ${kind} order by due_at`).map((x) => x.data);
/** The team's jobs and leases as the jobs loop left them, for the log of a delivery that didn't happen. */
async function loopState(teamId: string): Promise<string> {
  const jobs = await db.admin`select kind, data, attempts, round(extract(epoch from due_at - now()) * 1000) as due_ms,
      round(extract(epoch from leased_until - now()) * 1000) as leased_ms from jobs where team_id = ${teamId} order by due_at`;
  const leases = await db.admin`select name, holder, round(extract(epoch from expires_at - now()) * 1000) as expires_ms from leases where team_id = ${teamId}`;
  return JSON.stringify({ jobs, leases });
}
/** Makes the team's sweep due now, whatever the wait it asked for. */
const sweepDue = (teamId: string) => db.admin`update jobs set due_at = now() where team_id = ${teamId} and kind = ${SWEEP_JOB}`;

/**
 * Runs what is due on `i` until nothing is: a job's own next step too, and until no pass is left anywhere. Each
 * instance's jobs loop runs jobs too: one it holds (leased), or a pass of its under the machine's lease, isn't over
 * when `i` finds nothing due, and a pass that found the machine taken comes back BUSY_SECONDS later: a step's
 * assertion would race both, so this waits for them, and makes a pass that came back due now.
 */
async function work(i: Instance): Promise<void> {
  for (let round = 0; round < 1000; round++) {
    while ((await i.jobs()) > 0);
    const [left] = await db.admin<{ jobs: string; leases: string }[]>`
      select (select count(*) from jobs where kind = ${DELIVER_JOB}) as jobs,
        (select count(*) from leases where name like 'vault.deliver:%' and expires_at > now()) as leases`;
    if (Number(left?.jobs) === 0 && Number(left?.leases) === 0) return;
    await db.admin`update jobs set due_at = now() where kind = ${DELIVER_JOB} and due_at > now() and leased_until is null`;
    await Bun.sleep(5);
  }
  throw new Error(`a vault pass was still under way: ${JSON.stringify(await db.admin`select team_id, kind, due_at, leased_until from jobs where kind = ${DELIVER_JOB}`)}`);
}

/** Everything the database holds of a team outside its sealed items, and every line warned of, as text. */
async function kept(teamId: string): Promise<string> {
  const tables = await dumpTables(db, teamId, ["vault_deliveries", "vault_audit", "order_env", "project_env", "jobs", "events"]);
  const items = await db.admin`select item_id, label, meta, env_name, encode(sealed, 'escape') as sealed from vault_items where team_id = ${teamId}`;
  return JSON.stringify([tables, items, warned]);
}


test("an order's variable reaches its machine through the instance that doesn't hold its link, and what the node kept is on record", async () => {
  const { t, order, forOrder, save } = await a("across");
  const m = await new Machine(t).link(0);
  expect(await t.holder("devbox")).toBe("one");
  await work(two);

  const item = await forOrder("DEPLOY_TOKEN", "tok-of-the-order-1");
  expect(await queued(t.id, DELIVER_JOB)).toEqual([{ machineId: "devbox" }]);
  expect(m.kept).toEqual([]);

  // Instance two runs the pass; the node's answer arrives at instance one, which holds the socket.
  await work(two);
  expect(m.kept).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", envName: "DEPLOY_TOKEN", projectId: "p1", value: "tok-of-the-order-1" }]);
  const print = fingerprintOf("tok-of-the-order-1");
  expect(await deliveries(t.id)).toEqual([{ item_id: item.itemId, machine_id: "devbox", target: `order:p1/${order}`, version: "1", fingerprint: print, error: null }]);
  expect(await orderEnv(t.id)).toEqual([{ workstream_id: order, name: "DEPLOY_TOKEN", fingerprint: print, request_id: item.itemId }]);
  expect(await audit(t.id, "deliver")).toEqual([
    { item_id: item.itemId, machine_id: "devbox", project_id: "p1", workstream_id: order, thread_id: null, data: { label: "DEPLOY_TOKEN", kind: "env", names: ["DEPLOY_TOKEN"], host: "devbox" } },
  ]);
  expect(await queued(t.id, DELIVER_JOB)).toEqual([]);

  // A pass with nothing new asks the node nothing.
  await sweepDue(t.id);
  await work(one);
  expect(m.asked).toBe(1);

  // A new value is a new version: sent again, by whichever instance.
  await save({ itemId: item.itemId }, "tok-of-the-order-2");
  await work(one);
  expect(m.kept.at(-1)).toMatchObject({ envName: "DEPLOY_TOKEN", value: "tok-of-the-order-2" });
  expect(await deliveries(t.id)).toMatchObject([{ version: "2", fingerprint: fingerprintOf("tok-of-the-order-2"), error: null }]);

  const text = await kept(t.id);
  expect(text).not.toContain("tok-of-the-order");
  expect(text).toContain("DEPLOY_TOKEN");
});

test("a variable set aside at the upgrade reaches no order, not the one its owner started, until they move it to the project", async () => {
  const { t, owner, order, forOrder, setAside } = await a("starter");
  const m = await new Machine(t).link(0);
  await db.admin`update workstreams set data = data || '{"startedBy": {"personId": "p-owner", "name": "Ada"}}'::jsonb where team_id = ${t.id}`;
  const mine = await setAside("GH_TOKEN", "ghp-of-ada");
  await setAside("NPM_TOKEN", "npm-of-ada");
  await forOrder("NPM_TOKEN", "npm-of-the-order");
  await work(two);
  expect(m.kept.map((k) => [k.sink, k.envName, k.value])).toEqual([[`order:devbox:${order}`, "NPM_TOKEN", "npm-of-the-order"]]);
  expect((await orderEnv(t.id)).map((x) => x.name)).toEqual(["NPM_TOKEN"]);
  expect(m.calls).toEqual([]);

  // Moved, it is the project's variable: its node writes it to the project's file.
  expect(await owner.call("vault_move", { itemId: mine.itemId, machineId: "devbox", projectId: "p1" })).toMatchObject({ item: { scope: "project", envName: "GH_TOKEN", version: 2 } });
  await work(one);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "GH_TOKEN", secret: "ghp-of-ada" }], remove: [] }]);
  expect((await orderEnv(t.id)).map((x) => x.name)).toEqual(["NPM_TOKEN"]);
  expect(await kept(t.id)).not.toContain("-of-ada");
});

test("a bot moved to fleetd's computers with its machine still gets the variables other bots share with it, their next value too", async () => {
  const { t, owner, forProject, save } = await a("moved");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  await new Machine(t, "devbox-two").link(1);
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
  await work(one);
  await owner.call("machine_remove", { machineId: "devbox-two" });
  const moved = { machineId: RUNNER_ID, projectId: "p3" };
  expect(await db.admin`select machine_id from projects where team_id = ${t.id} and project_id = 'p3'`).toEqual([{ machine_id: RUNNER_ID }]);
  /** What reaches the bot where it is now, as a launch there reads it: each name with its item and version. */
  const reaching = async () => [...(await one.service.db.transaction(t.id, (tx) => reachingOf(tx, moved)))].map(([name, row]) => [name, row.itemId, row.version]);
  expect(await reaching()).toEqual([["STRIPE_KEY", shared.itemId, shared.version]]);
  const next = await save({ itemId: shared.itemId }, "sk-rotated");
  expect(next.version).toBeGreaterThan(shared.version);
  expect(await reaching()).toEqual([["STRIPE_KEY", shared.itemId, next.version]]);
  // Its Used by names the bot where it is.
  expect(await db.admin`select meta::jsonb -> 'usedBy' as used_by from vault_items where team_id = ${t.id} and item_id = ${shared.itemId}`).toEqual([{ used_by: [moved] }]);
});

test("a variable shared with other bots reaches them, on another machine too, after their own; it goes when unshared", async () => {
  const { t, owner, forProject, save } = await a("shared");
  await project(db, t.id, "devbox", "p2");
  await project(db, t.id, "devbox-two", "p3");
  const m = await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  // p2 has one of its own under the name: its own wins.
  const own = await save({ kind: "env", scope: "project", machineId: "devbox", projectId: "p2", envName: "STRIPE_KEY", secret: true }, "sk-own-of-p2");
  await work(two);
  m.calls.length = 0;
  const P2 = { machineId: "devbox", projectId: "p2" };
  const P3 = { machineId: "devbox-two", projectId: "p3" };
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [P2, P3] });
  await work(one);
  expect(m.calls).toEqual([]);
  expect(other.calls).toEqual([{ op: "project_env", projectId: "p3", set: [{ name: "STRIPE_KEY", secret: "sk-of-payments" }], remove: [] }]);
  // Its own gone, p2 gets the shared one under the name.
  await owner.call("vault_delete", { itemId: own.itemId });
  await work(two);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p2", set: [{ name: "STRIPE_KEY", secret: "sk-of-payments" }], remove: [] }]);
  expect((await deliveries(t.id)).filter((d) => d.item_id === shared.itemId).map((d) => [d.machine_id, d.target])).toEqual([
    ["devbox", "project:p1"],
    ["devbox", "project:p2"],
    ["devbox-two", "project:p3"],
  ]);
  // Unshared: taken back from both, kept by its own bot.
  m.calls.length = 0;
  other.calls.length = 0;
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [] });
  await work(one);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p2", set: [], remove: ["STRIPE_KEY"] }]);
  expect(other.calls).toEqual([{ op: "project_env", projectId: "p3", set: [], remove: ["STRIPE_KEY"] }]);
  expect((await deliveries(t.id)).filter((d) => d.item_id === shared.itemId).map((d) => d.target)).toEqual(["project:p1"]);
  const text = await kept(t.id);
  for (const value of ["sk-of-payments", "sk-own-of-p2"]) expect(text).not.toContain(value);
});

/** What a bot's file holds after the calls its machine answered, in their order. */
function fileOf(machine: Machine, projectId: string): Record<string, string> {
  const file = new Map<string, string>();
  for (const call of machine.calls) {
    if (call.op !== "project_env" || call.projectId !== projectId) continue;
    for (const entry of call.set as { name: string; secret?: string; plain?: string }[]) file.set(entry.name, entry.secret ?? entry.plain ?? "");
    for (const name of call.remove as string[]) file.delete(name);
  }
  return Object.fromEntries(file);
}

test("a variable deleted with its bot is taken back from the bots it was shared with, on another machine too; one of their own under its name stays", async () => {
  const { t, owner, forProject, save } = await a("gone");
  await project(db, t.id, "devbox", "p2");
  await project(db, t.id, "devbox-two", "p3");
  const m = await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const P2 = { machineId: "devbox", projectId: "p2" };
  const P3 = { machineId: "devbox-two", projectId: "p3" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  const second = await forProject("MAIL_KEY", "mk-of-payments");
  for (const item of [shared, second]) await owner.call("vault_save", { itemId: item.itemId, usedBy: [P2, P3] });
  // p3 has a MAIL_KEY of its own: its own wins, and stays.
  await save({ kind: "env", scope: "project", ...P3, envName: "MAIL_KEY", secret: true }, "mk-own-of-p3");
  await work(one);
  expect(fileOf(m, "p2")).toEqual({ STRIPE_KEY: "sk-of-payments", MAIL_KEY: "mk-of-payments" });
  expect(fileOf(other, "p3")).toEqual({ STRIPE_KEY: "sk-of-payments", MAIL_KEY: "mk-own-of-p3" });

  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  await work(two);
  expect(fileOf(m, "p2")).toEqual({});
  expect(fileOf(other, "p3")).toEqual({ MAIL_KEY: "mk-own-of-p3" });
  expect((await deliveries(t.id)).map((d) => [d.machine_id, d.target])).toEqual([["devbox-two", "project:p3"]]);
  expect(await db.admin`select 1 from vault_items where team_id = ${t.id} and machine_id = 'devbox' and project_id = 'p1'`).toHaveLength(0);
  const text = await kept(t.id);
  for (const value of ["sk-of-payments", "mk-of-payments", "mk-own-of-p3"]) expect(text).not.toContain(value);
});

test("a variable deleted with its bot while a pass sends it to another bot is taken back by the next pass", async () => {
  const { t, owner, forProject } = await a("gone-meanwhile");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await work(one);
  // The pass has asked p3's node and waits for its answer when the bot is deleted.
  other.slowProject = "p3";
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
  const passing = work(two);
  const resume = await until(() => other.resumeProject, "the delivery to p3");
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  other.slowProject = undefined;
  resume();
  await passing;
  await work(two);
  expect(other.calls.map((call) => [call.set, call.remove])).toEqual([
    [[{ name: "STRIPE_KEY", secret: "sk-of-payments" }], []],
    [[], ["STRIPE_KEY"]],
  ]);
  expect(await deliveries(t.id)).toEqual([]);
});

test("a variable deleted with its bot while a pass that fails sends it to another bot is taken back by the next pass", async () => {
  const { t, owner, forProject } = await a("gone-failing");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await work(one);
  // The pass has asked p3's node, which keeps the variable and then answers with an error, when the bot is deleted.
  other.slowProject = "p3";
  other.failProject = "p3";
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
  const passing = work(two);
  const resume = await until(() => other.resumeProject, "the delivery to p3");
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  other.slowProject = undefined;
  resume();
  await passing;
  await work(two);
  expect(other.calls.map((call) => [call.set, call.remove])).toEqual([
    [[{ name: "STRIPE_KEY", secret: "sk-of-payments" }], []],
    [[], ["STRIPE_KEY"]],
  ]);
  expect(await deliveries(t.id)).toEqual([]);
});

test("an order's variable sent while its bot is deleted: the delete ends, and the next pass takes the variable back", async () => {
  const { t, forOrder, save } = await a("gone-order");
  const m = await new Machine(t).link(0);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const item = await forOrder("DEPLOY_TOKEN", "tok-of-the-order-1");
  await work(two);
  expect(await orderEnv(t.id)).toHaveLength(1);
  // A new value: the pass has asked the node and waits for its answer.
  m.slowTake = true;
  await save({ itemId: item.itemId }, "tok-of-the-order-2");
  const passing = work(two);
  const resume = await until(() => m.resumeTake, "the delivery of the order's variable");
  // The bot's delete has taken the order's rows and waits before its items: another transaction holds its orders.
  const [held, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const holder = db.admin.begin(async (tx) => {
    await tx`select 1 from workstreams where team_id = ${t.id} and machine_id = 'devbox' and project_id = 'p1' for update`;
    held.resolve();
    await release.promise;
  });
  await held.promise;
  const erasing = one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  await Bun.sleep(300);
  // The node answers: the pass records what it kept, waiting for the delete where their rows meet.
  m.slowTake = false;
  resume();
  await Bun.sleep(1200);
  release.resolve();
  await Promise.all([holder, erasing, passing]);
  await work(two);
  expect(m.calls.filter((call) => call.op === "order_env_drop").map((call) => call.name)).toEqual(["DEPLOY_TOKEN"]);
  expect(await orderEnv(t.id)).toEqual([]);
  expect(await deliveries(t.id)).toEqual([]);
}, 20_000);

// The node refuses the new value or says nothing while it holds the first one, or keeps a value and says nothing: it is
// asked to drop the variable by the fingerprint of each value it may hold.
for (const [how, held] of [["refuse", true], ["silent", true], ["mute", true], ["mute", false]] as const) {
  const name = `an order of another bot loses a deleted bot's variable ${held ? "it held" : "first sent to it"}, the pass that sent it having failed (${how})`;
  test(name, async () => {
    const { t, owner, forProject, save } = await a(`failed-${how}-${held}`);
    const theirs = (await project(db, t.id, "devbox-two", "p3")).workstreamId;
    const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
    await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${t.id}`;
    await new Machine(t).link(0);
    const other = await new Machine(t, "devbox-two").link(1);
    const P1 = { machineId: "devbox", projectId: "p1" };
    const prod = await forProject("PROD_KEY", "prod-made-up-1", { reach: "orders" });
    await owner.call("vault_save", { itemId: prod.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
    if (held) {
      await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
      await work(one);
    }
    other.slowTake = true;
    if (held) await save({ itemId: prod.itemId }, "prod-made-up-2");
    else await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
    const passing = work(two);
    const resume = await until(() => other.resumeTake, "the ask");
    await one.service.db.transaction(t.id, async (tx) => {
      await erase(tx, STAND_INS.erasing, P1);
      await projectForget(tx, P1);
    });
    other.slowTake = false;
    other.mode = how;
    resume();
    await passing;
    other.mode = "keep";
    await work(two);
    const drops = held ? ["prod-made-up-1", "prod-made-up-2"] : ["prod-made-up-1"];
    expect(other.calls.filter((c) => c.op === "order_env_drop").map((c) => [c.name, c.fingerprint])).toEqual(drops.map((value) => ["PROD_KEY", fingerprintOf(value)]));
    expect([...other.file.keys()]).toEqual([]);
    expect(await db.admin`select item_id from vault_deliveries where team_id = ${t.id} and machine_id = 'devbox-two'`).toEqual([]);
  }, 60_000);
}

test("a rotated variable the node kept, in a step another variable failed, is taken back once its bot is deleted", async () => {
  const { t, owner, forProject, save } = await a("kept-then-refused");
  const theirs = (await project(db, t.id, "devbox-two", "p3")).workstreamId;
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${t.id}`;
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const usedBy = [{ machineId: "devbox-two", projectId: "p3" }];
  const prod = await forProject("PROD_KEY", "prod-made-up-1", { reach: "orders" });
  await owner.call("vault_save", { itemId: prod.itemId, usedBy });
  await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
  await work(one);
  // The node keeps the new value of the first variable and refuses the second one.
  other.refuseName = "BIG";
  const big = await forProject("BIG", "big", { reach: "orders" });
  // Made after the first one, so asked for after it (shared variables go oldest first).
  await db.admin`update vault_items set created_ms = created_ms + 1 where team_id = ${t.id} and item_id = ${big.itemId}`;
  await owner.call("vault_save", { itemId: big.itemId, usedBy });
  await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "BIG", workstreamId: theirs });
  await save({ itemId: prod.itemId }, "prod-made-up-2");
  await work(two);
  expect(other.file.get("PROD_KEY")).toBe("prod-made-up-2");
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  other.refuseName = undefined;
  await work(two);
  expect([...other.file.keys()]).toEqual([]);
  expect(await db.admin`select item_id from vault_deliveries where team_id = ${t.id} and machine_id = 'devbox-two'`).toEqual([]);
}, 60_000);

test("a deleted bot's variables are taken back from a repo's checkout another bot still holds, its order's too when the sweep runs before the pass", async () => {
  const { t, order, forProject, forOrder } = await a("gone-checkout");
  for (const p of ["p2", "repo"]) await project(db, t.id, "devbox", p);
  for (const holder of ["p1", "p2"]) {
    await one.service.db.transaction(t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', ${holder}, 'r', 'devbox', 'repo', ${`github.com/a/${holder}`})`);
  }
  const machine = await new Machine(t).link(0);
  await forProject("TOKEN", "tok-of-p1");
  await forOrder("ORDER_TOKEN", "tok-of-order");
  await work(one);
  expect(fileOf(machine, "repo")).toEqual({ TOKEN: "tok-of-p1" });
  expect((await deliveries(t.id)).map((d) => d.target)).toContain(`order:repo/${order}`);

  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, { machineId: "devbox", projectId: "p1" });
    await projectForget(tx, { machineId: "devbox", projectId: "p1" });
  });
  // The sweep first, the machine's pass after it.
  await db.admin`update jobs set due_at = now() + interval '1 hour' where team_id = ${t.id} and kind = ${DELIVER_JOB}`;
  await sweepDue(t.id);
  while ((await one.jobs()) > 0);
  await work(one);
  expect(fileOf(machine, "repo")).toEqual({});
  expect(machine.calls.filter((call) => call.op === "order_env_drop").map((call) => [call.projectId, call.orderId, call.name])).toEqual([["repo", order, "ORDER_TOKEN"]]);
  expect(await deliveries(t.id)).toEqual([]);
});

test("a variable that goes with its removed machine is taken back from the bot on another machine it was shared with; that bot's own stays", async () => {
  const { t, owner, forProject, save } = await a("machine-gone");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P3 = { machineId: "devbox-two", projectId: "p3" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [P3] });
  await save({ kind: "env", scope: "project", ...P3, envName: "MAIL_KEY", secret: true }, "mk-own-of-p3");
  await work(one);
  expect(fileOf(other, "p3")).toEqual({ STRIPE_KEY: "sk-of-payments", MAIL_KEY: "mk-own-of-p3" });

  // devbox no longer has p1, so the bot doesn't move off it: its variable is still the machine's when it is removed.
  await one.service.db.transaction(t.id, (tx) => projectForget(tx, { machineId: "devbox", projectId: "p1" }));
  await owner.call("machine_remove", { machineId: "devbox" });
  await work(two);
  expect(fileOf(other, "p3")).toEqual({ MAIL_KEY: "mk-own-of-p3" });
  expect((await deliveries(t.id)).map((d) => [d.machine_id, d.target])).toEqual([["devbox-two", "project:p3"]]);
  expect(await db.admin`select 1 from vault_items where team_id = ${t.id} and machine_id = 'devbox'`).toHaveLength(0);
});

test("a slow owner's checkout cannot block a shared variable at another bot's linked launch", async () => {
  const { t, forProject } = await a("shared-launch");
  await project(db, t.id, "devbox", "p2");
  const machine = await new Machine(t).link(0);
  machine.slowProject = "p1";
  await forProject("SHARED_TOKEN", crypto.randomUUID());
  const caller = { projectRef: { machineId: "devbox", projectId: "p1" }, by: "lead:devbox/p1", agent: { kind: "lead" }, via: "devbox" } as const;
  await OPS.vault_share!(one.service, t.id, caller, { op: "vault_share", name: "SHARED_TOKEN", bots: ["p2"] });
  const input = { projectId: "p2", prompt: "Check the shared variable", profile: "high", runtimeMode: "full-access", clientRequestId: "recipient" } as const;
  const owner = launch(two.service, t.id, "devbox", { ...input, projectId: "p1", clientRequestId: "owner" }, { isTask: true });
  const resume = await until(() => machine.resumeProject, "the owner's delivery");
  try {
    await launch(one.service, t.id, "devbox", input, { isTask: true });
    expect(machine.launches[0]?.kept).toContain("SHARED_TOKEN");
  } finally {
    machine.slowProject = undefined;
    resume();
    await owner;
  }
  await work(two);
  expect((await deliveries(t.id)).map((row) => row.target)).toEqual(["project:p1", "project:p2"]);
});

test("a repo's checkout two bots of the machine hold gets both bots' variables, the first bot's over the second's", async () => {
  const { t, forProject } = await a("held-checkout");
  for (const p of ["p2", "p3", "repo"]) await project(db, t.id, "devbox", p);
  // p3 holds no checkout here but its own, and p2's of another machine is none of this one's.
  for (const [holder, on, checkout] of [["p1", "devbox", "repo"], ["p2", "devbox", "repo"], ["p2", "elsewhere", "p3"], ["p3", "devbox", "p3"]]) {
    await one.service.db.transaction(t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', ${holder!}, ${`r-${on}`}, ${on!}, ${checkout!}, ${`github.com/a/${holder}-${on}`})`);
  }
  const machine = await new Machine(t).link(0);
  await forProject("TOKEN", "tok-of-p1");
  await forProject("TOKEN", "tok-of-p2", { projectId: "p2" });
  await forProject("OTHER", "other-of-p2", { projectId: "p2" });
  await launch(one.service, t.id, "devbox", { projectId: "repo", prompt: "Look", profile: "high", runtimeMode: "full-access", clientRequestId: "held" }, { isTask: true });
  await launch(one.service, t.id, "devbox", { projectId: "p3", prompt: "Look", profile: "high", runtimeMode: "full-access", clientRequestId: "own" }, { isTask: true });
  const got = (projectId: string) =>
    Object.fromEntries(machine.calls.filter((c) => c.op === "project_env" && c.projectId === projectId).flatMap((c) => (c.set as { name: string; secret: string }[]).map((v) => [v.name, v.secret])));
  expect(got("repo")).toEqual({ TOKEN: "tok-of-p1", OTHER: "other-of-p2" });
  expect(got("p3")).toEqual({});
});

test("two teams whose machines and orders share their names each get their own, from either instance", async () => {
  const [x, y] = [await a("team-x"), await a("team-y")];
  const [mx, my] = [await new Machine(x.t).link(0), await new Machine(y.t).link(1)];
  expect(x.order).toBe(y.order);
  await x.forOrder("TOKEN", "tok-of-x");
  await y.forOrder("TOKEN", "tok-of-y");
  // One instance runs both teams' passes: x's machine is linked to it, y's to the other.
  await work(one);
  if (my.kept.length === 0) console.error(`team-y's delivery didn't run: ${await loopState(y.t.id)}`);
  expect(mx.kept.map((k) => k.value)).toEqual(["tok-of-x"]);
  expect(my.kept.map((k) => k.value)).toEqual(["tok-of-y"]);
  expect((await deliveries(x.t.id)).map((d) => d.fingerprint)).toEqual([fingerprintOf("tok-of-x")]);
  expect((await deliveries(y.t.id)).map((d) => d.fingerprint)).toEqual([fingerprintOf("tok-of-y")]);
  // Neither sees the other's deliveries in its activity.
  const seen = async (as: Client) => (await as.call<{ entries: { action: string; data: { host?: string } }[] }>("vault_audit", { machineId: "devbox", projectId: "p1" })).entries.filter((e) => e.action === "deliver");
  expect(await seen(x.owner)).toHaveLength(1);
  expect(await seen(y.owner)).toHaveLength(1);
  expect(await kept(x.t.id)).not.toContain("tok-of-");
});

const leadOf = (projectId: string, machineId = "devbox") => ({ projectRef: { machineId, projectId }, by: `lead:${machineId}/${projectId}`, agent: { kind: "lead" }, via: machineId }) as const;
/** One more open order of a bot, with its brief. */
async function anotherOrder(teamId: string, projectId: string, machineId = "devbox"): Promise<string> {
  const { workstreamId } = await project(db, teamId, machineId, projectId);
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${teamId} and n = ${Number(workstreamId.slice(1))}`;
  return workstreamId;
}
const ordersOfItem = async (as: Client, itemId: string) => (await as.call<{ item: { meta: { orders?: string[] } } }>("vault_get", { itemId })).item.meta.orders;
const inFile = (m: Machine, projectId: string, name: string) =>
  m.calls.filter((c) => c.op === "project_env" && c.projectId === projectId).reduce((has, c) => ((c.set as { name: string }[]).some((s) => s.name === name) ? true : (c.remove as string[]).includes(name) ? false : has), false);

test("a bot's variable kept for the orders that name it is in no agent's file; the order that names it gets it, and closing the order takes it back", async () => {
  const { t, owner, order, forProject } = await a("named");
  const other = await anotherOrder(t.id, "p1");
  const m = await new Machine(t).link(0);
  await forProject("CI_TOKEN", "ci-made-up-1");
  const prod = await forProject("PROD_KEY", "prod-made-up-1", { reach: "orders" });
  await work(two);
  // The bot's file holds what every agent gets, and nothing else; no order's file holds anything.
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "CI_TOKEN", secret: "ci-made-up-1" }], remove: [] }]);
  expect(m.kept).toEqual([]);
  expect(await ordersOfItem(owner, prod.itemId)).toEqual([]);

  // Its lead names it for one order: that order's file gets it, the other order's and the bot's don't.
  const named = await OPS.vault_share!(one.service, t.id, leadOf("p1"), { op: "vault_share", name: "PROD_KEY", workstreamId: order });
  expect(named).toMatchObject({ name: "PROD_KEY", workstreamId: order, orders: [order] });
  await work(one);
  expect(m.kept).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", envName: "PROD_KEY", projectId: "p1", value: "prod-made-up-1" }]);
  expect(inFile(m, "p1", "PROD_KEY")).toBe(false);
  expect((await deliveries(t.id)).filter((d) => d.item_id === prod.itemId).map((d) => d.target)).toEqual([`order:p1/${order}`]);
  expect((await orderEnv(t.id)).map((x) => [x.workstream_id, x.name])).toEqual([[order, "PROD_KEY"]]);
  expect(JSON.stringify(m.kept)).not.toContain(other);

  // Asked for as the other order's variable, it is named for that order instead: nobody is asked for a value the Vault
  // has. With `anyway` the person is asked, as for any new variable.
  const asked = await LEAD_CALLS.request_secret!(two.service, t.id, leadOf("p1"), { key: "prod.key", envName: "PROD_KEY", sink: `order:devbox:${other}`, text: "The production key" });
  expect(asked).toMatchObject({ name: "PROD_KEY", workstreamId: other, orders: [order, other] });
  expect(String(asked.next)).toStartWith("PROD_KEY is in this bot's Vault already, kept for the orders that name it, so nothing was asked of the person.");
  expect(await db.admin`select 1 from requests where team_id = ${t.id}`).toHaveLength(0);
  await work(two);
  expect(m.kept.map((k) => [k.sink, k.envName])).toEqual([[`order:devbox:${order}`, "PROD_KEY"], [`order:devbox:${other}`, "PROD_KEY"]]);
  expect((await audit(t.id, "named_for_order")).map((x) => [x.workstream_id, x.data.via])).toEqual([[order, "vault_share"], [other, "vault_share"]]);

  // The order closes: its node forgets it, the variable no longer lists the order, and no agent has it.
  m.calls.length = 0;
  expect((await one.service.db.transaction(t.id, (tx) => closeOrder(tx, clock, { machineId: "devbox", projectId: "p1" }, order, "Shipped", "lead:devbox/p1"))).state).toBe("done");
  await until(async () => (await orderEnv(t.id)).every((x) => x.workstream_id === other), "the closed order's variable dropped");
  expect(m.calls).toEqual([{ op: "order_env_drop", projectId: "p1", orderId: order }]);
  await sweepDue(t.id);
  await work(two);
  expect((await deliveries(t.id)).filter((d) => d.item_id === prod.itemId).map((d) => d.target)).toEqual([`order:p1/${other}`]);
  expect(await ordersOfItem(owner, prod.itemId)).toEqual([other]);
  // Opened again, it doesn't get it back by itself.
  await one.service.db.transaction(t.id, (tx) => tx`update workstreams set state = 'open', data = jsonb_set(data, '{state}', '"open"') where n = ${Number(order.slice(1))}`);
  await sweepDue(t.id);
  await work(one);
  expect(m.kept).toHaveLength(2);
  expect(await kept(t.id)).not.toContain("-made-up-");
});

test("a variable a person keeps for named orders leaves the bot's file at the next pass, and comes back when they give it to every agent; a bot with none gets what it always got", async () => {
  const { t, owner, forProject, save } = await a("narrowed");
  const m = await new Machine(t).link(0);
  const token = await forProject("CI_TOKEN", "ci-made-up-2");
  await save({ kind: "env", scope: "project", machineId: "devbox", projectId: "p1", envName: "REGION", secret: false }, "eu-west");
  await work(two);
  // No variable kept for named orders: the bot's file is every variable of the bot, as before.
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "CI_TOKEN", secret: "ci-made-up-2" }, { name: "REGION", plain: "eu-west" }], remove: [] }]);
  expect(await ordersOfItem(owner, token.itemId)).toBeUndefined();

  // Narrowed: only who gets it changed, so its version stays, and the line leaves the file.
  m.calls.length = 0;
  const narrowed = await save({ itemId: token.itemId, reach: "orders" });
  expect(narrowed.version).toBe(token.version);
  await work(one);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [], remove: ["CI_TOKEN"] }]);
  expect((await deliveries(t.id)).filter((d) => d.item_id === token.itemId)).toEqual([]);

  // A lead can't give it back to every agent; a person can.
  await expect(OPS.vault_share!(one.service, t.id, leadOf("p1"), { op: "vault_share", name: "CI_TOKEN", ordersOnly: false } as never)).rejects.toThrow("A lead can't give CI_TOKEN to every agent.");
  m.calls.length = 0;
  await save({ itemId: token.itemId, reach: "all" });
  await work(two);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "CI_TOKEN", secret: "ci-made-up-2" }], remove: [] }]);
  expect(await ordersOfItem(owner, token.itemId)).toBeUndefined();
  expect((await audit(t.id, "kept_for_orders")).map((x) => x.item_id)).toEqual([token.itemId]);
  expect((await audit(t.id, "for_every_agent")).map((x) => x.item_id)).toEqual([token.itemId]);
});

test("a variable kept for named orders and shared with another bot reaches that bot only through an order of its own that names it", async () => {
  const { t, owner, order, forProject } = await a("named-shared");
  const theirs = (await project(db, t.id, "devbox", "p2")).workstreamId;
  const m = await new Machine(t).link(0);
  const prod = await forProject("PROD_KEY", "prod-made-up-3", { reach: "orders" });
  await owner.call("vault_save", { itemId: prod.itemId, usedBy: [{ machineId: "devbox", projectId: "p2" }] });
  await work(two);
  expect(m.calls.filter((c) => c.op === "project_env" && (c.set as unknown[]).length > 0)).toEqual([]);
  expect(m.kept).toEqual([]);

  // The other bot's lead names it for its own order; it can't name it for an order of the first bot, or narrow or widen it.
  await expect(OPS.vault_share!(one.service, t.id, leadOf("p2"), { op: "vault_share", name: "PROD_KEY", workstreamId: order })).rejects.toThrow(`${order} is no open order of this bot.`);
  await expect(OPS.vault_share!(one.service, t.id, leadOf("p2"), { op: "vault_share", name: "PROD_KEY", ordersOnly: true } as never)).rejects.toThrow("This bot has no variable PROD_KEY of its own.");
  await OPS.vault_share!(one.service, t.id, leadOf("p2"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
  await work(one);
  expect(m.kept).toEqual([{ sink: `order:devbox:${theirs}`, secretKey: "vault.env", envName: "PROD_KEY", projectId: "p2", value: "prod-made-up-3" }]);
  expect(await ordersOfItem(owner, prod.itemId)).toEqual([theirs]);
  expect(await kept(t.id)).not.toContain("-made-up-");
});
