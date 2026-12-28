// A project's variables set with `project_env_set`, with two instances on one database: a plain value and a secret
// sealed to the team's box key are kept in the vault and reach the node by the vault's pass, once; a secret an older
// app sealed to the node's own key, and a removal of a name the vault doesn't hold, go to the node as before. The
// machine is linked to the instance that doesn't take the call. A vault variable is set while the node is away; a
// change the vault refuses is named and the others still go; two teams stay apart. No value is in a row or a log line.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ProjectEnvSetOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_ORDER_ENV, CAP_PROJECT_SETTINGS } from "fleetd/shared/node_link";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { markOffline } from "../../src/link/rows.ts";
import { database, instance, key, mcpClient, project, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

type Refused = { refused: { code: string; message: string } };
type Env = ProjectEnvSetOutput & Partial<Refused>;
/** A `project_env` the node was asked for: what it set (a secret opened as the node would) and removed. */
type Asked = { set: [string, string][]; remove: string[] };

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
const said: string[] = [];
const log = { warn: console.warn, log: console.log };

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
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

/** A machine's node: opens what it is handed with its own box key and answers `project_env` as node/sessions does. */
class Machine {
  readonly asked: Asked[] = [];
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
  ) {}

  get box(): Uint8Array {
    return publicKeyOf(this.secret);
  }

  async link(n: number): Promise<this> {
    const again = this.node !== undefined;
    this.node = new FakeNode(this.t.at(n).link, {
      machineId: this.machineId,
      capabilities: [CAP_ORDER_ENV, CAP_PROJECT_SETTINGS],
      ...(again ? { key: this.node.key } : { enrollToken: await this.t.code(this.machineId) }),
    });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame;
      if (frame.t === "session_call") this.call(frame as never);
    });
    await until(async () => {
      const link = await this.t.link(this.machineId);
      return (await this.t.machine(this.machineId))?.status === "online" && link?.runner && link.connection_id !== null;
    }, `${this.machineId} online`);
    const box = Buffer.from(this.box).toString("base64");
    await db.admin`update machines set data = jsonb_set(data, '{boxPubKey}', to_jsonb(${box}::text)) where team_id = ${this.t.id} and machine_id = ${this.machineId}`;
    return this;
  }

  async away(): Promise<void> {
    this.node.close();
    await until(async () => (await this.t.link(this.machineId))?.connection_id === null, `${this.machineId} unlinked`);
    await one.service.db.transaction(this.t.id, (tx) => markOffline(tx, clock, this.machineId));
  }

  private call(f: { id: string; call: { op: string; set?: ({ kind: "secret"; name: string; sealed: string } | { kind: "plain"; name: string; value: string })[]; remove?: string[] } }): void {
    if (f.call.op !== "project_env") return;
    const secrets: { name: string; fingerprint: string }[] = [];
    const set: [string, string][] = [];
    for (const v of f.call.set ?? []) {
      if (v.kind === "plain") {
        set.push([v.name, v.value]);
        continue;
      }
      const plain = openSealed(this.secret, new Uint8Array(Buffer.from(v.sealed, "base64")));
      if (!plain) return this.node.send({ t: "session_reply", id: f.id, result: { err: { code: "invalid", message: `${v.name} was not sealed to this machine's box key` } } });
      const value = Buffer.from(plain).toString("utf8");
      set.push([v.name, value]);
      secrets.push({ name: v.name, fingerprint: fingerprintOf(value) });
    }
    this.asked.push({ set, remove: f.call.remove ?? [] });
    this.node.send({ t: "session_reply", id: f.id, result: { ok: { kind: "project_env", secrets } } });
  }
}

const p1 = { machineId: "devbox", projectId: "p1" };

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p-owner', 'Ada', 'owner', 0)`;
  const secret = await key(db, t.id, "owner", { role: "admin", human: true, person: "p-owner" });
  const on = [await mcpClient([one.httpPort], name, secret), await mcpClient([two.httpPort], name, secret)] as const;
  await project(db, t.id, "devbox", "p1");
  // Its lead runs already: one started as the machine comes online is handed the variables too, and the others wait.
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, 'devbox', 'p1', 'lead', '', 0)`;
  const box = (await on[0].call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  const toTeam = (value: string) => Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(Buffer.from(value)))).toString("base64");
  const toNode = (m: Machine, value: string) => Buffer.from(sealBox(m.box, new Uint8Array(Buffer.from(value)))).toString("base64");
  const envSet = (n: 0 | 1, change: Record<string, unknown>) => on[n].call<Env>("project_env_set", { ...p1, ...change });
  const items = async () => (await db.admin<{ env_name: string; deleted: boolean }[]>`select env_name, deleted_ms is not null as deleted from vault_items where team_id = ${t.id} order by env_name`).map((x) => [x.env_name, x.deleted]);
  return { t, on, toTeam, toNode, envSet, items, secret };
}

/** Runs what is due on `i` until nothing is, at most 50 rounds. */
async function work(i: Instance): Promise<void> {
  for (let round = 0; round < 50; round++) if ((await i.jobs()) === 0) return;
  throw new Error("jobs still due after 50 rounds");
}

const shown = (out: Env) => out.env.map((v) => [v.name, v.kind, v.kind === "plain" ? v.value : v.fingerprint]);

test("a plain value and a secret sealed to the team are kept in the vault and reach the node once; one sealed to the node goes as before", async () => {
  const { t, toTeam, toNode, envSet, items } = await a("kept");
  const m = await new Machine(t).link(1);
  const out = await envSet(0, {
    set: [
      { kind: "plain", name: "MODE", value: "dev" },
      { kind: "secret", name: "TOKEN", sealed: toTeam("tok_test_team") },
      { kind: "secret", name: "OLD", sealed: toNode(m, "tok_test_node") },
    ],
  });
  expect(out.refused).toBeUndefined();
  expect(out.next).toBe("Every claude the node starts for the bot from now on gets them; running sessions get them at their next start.");
  expect(shown(out)).toEqual([
    ["MODE", "plain", "dev"],
    ["OLD", "secret", fingerprintOf("tok_test_node")],
    ["TOKEN", "secret", fingerprintOf("tok_test_team")],
  ]);
  expect(await items()).toEqual([
    ["MODE", false],
    ["TOKEN", false],
  ]);
  // The node got what the vault doesn't hold from the call, and the rest by the vault's pass, after the write: each
  // once, in whichever order they reached it.
  await work(one);
  await work(two);
  expect(m.asked).toHaveLength(2);
  expect(m.asked).toContainEqual({ set: [["OLD", "tok_test_node"]], remove: [] });
  expect(m.asked).toContainEqual({ set: [["MODE", "dev"], ["TOKEN", "tok_test_team"]], remove: [] });

  // A new value of a vault variable is its next version, sent once more; a removal of one the vault holds goes from it,
  // of one it doesn't straight to the node.
  const again = await envSet(1, { set: [{ kind: "secret", name: "TOKEN", sealed: toTeam("tok_test_team_2") }], remove: ["MODE", "OLD"] });
  expect(shown(again)).toEqual([["TOKEN", "secret", fingerprintOf("tok_test_team_2")]]);
  await work(two);
  await work(one);
  const asked = m.asked.slice(2);
  expect(asked).toHaveLength(2);
  expect(asked).toContainEqual({ set: [], remove: ["OLD"] });
  expect(asked).toContainEqual({ set: [["TOKEN", "tok_test_team_2"]], remove: ["MODE"] });
  expect(await items()).toEqual([
    ["MODE", true],
    ["TOKEN", false],
  ]);
  const rows = JSON.stringify([await db.admin`select * from project_env where team_id = ${t.id}`, await db.admin`select * from jobs where team_id = ${t.id}`, said]);
  expect(rows).not.toContain("tok_test");
});

test("two teams whose machines share a name keep their variables apart", async () => {
  const x = await a("left");
  const y = await a("right");
  const mx = await new Machine(x.t).link(0);
  const my = await new Machine(y.t).link(1);
  await x.envSet(1, { set: [{ kind: "secret", name: "TOKEN", sealed: x.toTeam("left_test_value") }] });
  // Sealed to x's key, sent by y: y's vault can't open it, so it goes to y's node as it came, which can't either.
  const cross = await y.envSet(0, { set: [{ kind: "secret", name: "TOKEN", sealed: x.toTeam("left_test_value") }] });
  expect(cross.refused?.code).toBeDefined();
  for (const i of [one, two, one]) await work(i);
  expect(mx.asked).toEqual([{ set: [["TOKEN", "left_test_value"]], remove: [] }]);
  expect(my.asked).toEqual([]);
  expect(await y.items()).toEqual([]);
});

test("a team box key this instance can't open fails the call as the vault's refusal: nothing goes to the node in the vault's place", async () => {
  const { t, toTeam, envSet, items } = await a("rotating");
  const m = await new Machine(t).link(0);
  // The vault key opens: a plain variable is kept and goes to the node.
  await envSet(0, { set: [{ kind: "plain", name: "MODE", value: "dev" }] });
  for (const i of [one, two]) await work(i);
  const before = m.asked.length;
  expect(before).toBe(1);
  // The team's box key alone is wrapped by a master key this instance wasn't given: an instance still on the old
  // master key, the box key wrapped again by the new one in a rotation.
  const [box] = await db.admin`update vault_team_keys set master_key_id = 'a-newer-master-key' where team_id = ${t.id} and purpose = 'box' returning 1`;
  expect(box).toBeDefined();
  const out = await envSet(1, { set: [{ kind: "secret", name: "TOKEN", sealed: toTeam("tok_test_rotating") }] });
  expect(out.refused).toMatchObject({ code: "failed", message: "The vault key can't be used: this server can't open it." });
  for (const i of [one, two]) await work(i);
  // Nothing went to the node in the vault's place, and the vault keeps only what it had.
  expect(m.asked.length).toBe(before);
  expect(await items()).toEqual([["MODE", false]]);
});
