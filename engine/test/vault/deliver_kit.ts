// The variables' way from the vault to the nodes, with two instances on one database: a pass run by the instance
// that doesn't hold the machine's link, the node's answer coming back to it, what a failed or silent node leaves on
// record, what goes when a variable or its order does, the sweep, a machine that links again, a launch, and two
// teams whose machines share a name. No secret value is in a row, an event or a log line.
import { afterAll, beforeAll, beforeEach } from "bun:test";
import { randomBytes } from "node:crypto";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_ORDER_ENV, CAP_PROJECT_SETTINGS } from "fleetd/shared/node_link";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { links } from "../../src/link/area.ts";
import { DELIVER_JOB } from "../../src/vault/deliver.ts";
import { SWEEP_JOB } from "../../src/vault/store.ts";
import { key, mcpClient, project, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, type TestTeam, until, resetBeat } from "../link/fixtures.ts";
import { session } from "../tasks/machine.ts";
import { older, dumpTables } from "./fixtures.ts";

type Item = { itemId: string; version: number; envName?: string };
/** What a node was handed and kept: where, under which name, and the value it opened. */
type Kept = { sink: string; secretKey: string; envName?: string; projectId?: string; value: string };

export let db: TestDb;
export let one: Instance;
export let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
/** What the service warned of, where a value must never be. */
const warned: string[] = [];
const warn = console.warn;

export function setup() {
  beforeAll(async () => {
    teams.length = nodes.length = warned.length = 0;
    ({ db, one, two } = await startPair({ clock }));
    console.warn = (...said: unknown[]) => void warned.push(said.join(" "));
  });
  beforeEach(() => resetBeat(one, two));
  afterAll(async () => {
    console.warn = warn;
    for (const node of nodes) node.close();
    await stopTeamsCluster(teams, db, one, two);
  });
}

/** A machine's node: opens what it is handed with its own key and answers as a node does. */
export class Machine {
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
export async function a(name: string) {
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

export const deliveries = async (teamId: string) => [
  ...(await db.admin<{ item_id: string; machine_id: string; target: string; version: string; fingerprint: string | null; error: string | null }[]>`
    select item_id, machine_id, target, version, fingerprint, error from vault_deliveries where team_id = ${teamId} order by target collate "C", item_id collate "C"`),
];
export const orderEnv = async (teamId: string) => [
  ...(await db.admin<{ workstream_id: string; name: string; fingerprint: string; request_id: string }[]>`
    select workstream_id, name, fingerprint, request_id from order_env where team_id = ${teamId} order by workstream_id, name`),
];
export const audit = async (teamId: string, action: string) => [
  ...(await db.admin<{ item_id: string; machine_id: string | null; project_id: string | null; workstream_id: string | null; thread_id: string | null; data: Record<string, unknown> }[]>`
    select item_id, machine_id, project_id, workstream_id, thread_id, data from vault_audit where team_id = ${teamId} and action = ${action} order by n`),
];
/** Makes the team's sweep due now, whatever the wait it asked for. */
export const sweepDue = (teamId: string) => db.admin`update jobs set due_at = now() where team_id = ${teamId} and kind = ${SWEEP_JOB}`;

/**
 * Runs what is due on `i` until nothing is: a job's own next step too, and until no pass is left anywhere. Each
 * instance's jobs loop runs jobs too: one it holds (leased), or a pass of its under the machine's lease, isn't over
 * when `i` finds nothing due, and a pass that found the machine taken comes back BUSY_SECONDS later: a step's
 * assertion would race both, so this waits for them, and makes a pass that came back due now.
 */
export async function work(i: Instance): Promise<void> {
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
export async function kept(teamId: string): Promise<string> {
  const tables = await dumpTables(db, teamId, ["vault_deliveries", "vault_audit", "order_env", "project_env", "jobs", "events"]);
  const items = await db.admin`select item_id, label, meta, env_name, encode(sealed, 'escape') as sealed from vault_items where team_id = ${teamId}`;
  return JSON.stringify([tables, items, warned]);
}

/** What a bot's file holds after the calls its machine answered, in their order. */
export function fileOf(machine: Machine, projectId: string): Record<string, string> {
  const file = new Map<string, string>();
  for (const call of machine.calls) {
    if (call.op !== "project_env" || call.projectId !== projectId) continue;
    for (const entry of call.set as { name: string; secret?: string; plain?: string }[]) file.set(entry.name, entry.secret ?? entry.plain ?? "");
    for (const name of call.remove as string[]) file.delete(name);
  }
  return Object.fromEntries(file);
}

export const leadOf = (projectId: string, machineId = "devbox") => ({ projectRef: { machineId, projectId }, by: `lead:${machineId}/${projectId}`, agent: { kind: "lead" }, via: machineId }) as const;
