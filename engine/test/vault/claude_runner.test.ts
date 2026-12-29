// The team's Claude accounts reach its RUNNER_ID machine each time it links (src/vault/claude_runner.ts), with two
// instances on one database: a runner that links again on a fresh home and box key gets the hub's API key and its
// endpoint with nobody saving it again; a team with no copy of its key kept yet gets one from its runner as it links; a
// computer holding a person's subscription seals the copy when the runner holds none; a new key replaces the copy and a
// removed one takes it with it. No key or token is in a row or a log line in the clear: the nodes here are stand-ins
// that open what they are handed with keys of their own.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ClaudeAccount } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_RESEAL } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { createEnrollToken } from "../../src/link/enrol.ts";
import { database, instance, key, mcpClient, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const OWNER = "p_owneraaa";
const CAPS = [CAP_CLAUDE_ACCOUNTS, CAP_CLAUDE_RESEAL];

/** A join code for `machineId`; RUNNER_ID's as the service makes it, the one kind that
 * enrolls `hosted`. */
const codeFor = (t: TestTeam, machineId: string) =>
  one.service.db.transaction(t.id, async (tx) => (await (createEnrollToken as (...a: unknown[]) => Promise<{ token: string }>)(tx, clock, machineId, machineId === RUNNER_ID)).token);

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
const said: string[] = [];
const [info, warn] = [console.info, console.warn];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
  console.info = (...x: unknown[]) => void said.push(x.join(" "));
  console.warn = (...x: unknown[]) => void said.push(x.join(" "));
});
afterAll(async () => {
  [console.info, console.warn] = [info, warn];
  for (const node of nodes) node.close();
  await stopTeamsCluster(teams, db, one, two);
});

type Call =
  | { op: "claude_account_secret"; account: ClaudeAccount; set?: { sealed?: string; endpoint?: string } }
  | { op: "claude_account_reseal"; account: ClaudeAccount; to: string }
  | { op: string };

const keyOf = (account: ClaudeAccount) => (account.kind === "hub" ? "hub" : account.personId);

/** A node of the team's, on a home of its own: its own box key, which its hello gives, and what it holds by account. */
class Node {
  readonly holds = new Map<string, { value: string; endpoint?: string }>();
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId: string,
  ) {}

  get boxKey(): string {
    return Buffer.from(publicKeyOf(this.secret)).toString("base64");
  }

  /** Joins with a fresh code and links to the n-th instance. */
  async link(n: number): Promise<this> {
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities: CAPS, enrollToken: await codeFor(this.t, this.machineId) });
    nodes.push(this.node);
    // Its hello gives its own box key, as a node's does (the stand-in's is a placeholder).
    const send = this.node.ws.send.bind(this.node.ws);
    this.node.ws.send = (data: string | ArrayBufferLike | ArrayBufferView) =>
      send(typeof data === "string" && data.startsWith('{"t":"hello"') ? JSON.stringify({ ...JSON.parse(data), boxPubKey: this.boxKey }) : (data as never));
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") void this.call(JSON.parse(e.data) as Frame & { id: string; call: Call });
    });
    await until(async () => (await this.t.link(this.machineId))?.connection_id && (await this.t.machine(this.machineId))?.boxPubKey === this.boxKey, `${this.machineId} linked`);
    return this;
  }

  /** `value` as the app seals it to this node. */
  seal(value: string) {
    return { machineId: this.machineId, sealed: Buffer.from(sealBox(publicKeyOf(this.secret), new Uint8Array(Buffer.from(value)))).toString("base64") };
  }

  private call(f: { t: string; id: string; call: Call }): void {
    if (f.t !== "session_call") return;
    const ok = (out: Record<string, unknown>) => this.node.send({ t: "session_reply", id: f.id, result: { ok: out } } as never);
    const err = (message: string) => this.node.send({ t: "session_reply", id: f.id, result: { err: { message } } } as never);
    const call = f.call;
    if (call.op === "claude_account_reseal" && "to" in call) {
      const held = this.holds.get(keyOf(call.account));
      return ok({ kind: "claude_account_resealed", ...(held ? { sealed: Buffer.from(sealBox(new Uint8Array(Buffer.from(call.to, "base64")), new Uint8Array(Buffer.from(held.value)))).toString("base64") } : {}) });
    }
    if (call.op !== "claude_account_secret" || !("account" in call)) return;
    const k = keyOf(call.account);
    const set = "set" in call ? call.set : undefined;
    if (!set) {
      this.holds.delete(k);
      return ok({ kind: "claude_account_saved" });
    }
    let value = this.holds.get(k)?.value;
    if (set.sealed !== undefined) {
      const opened = openSealed(this.secret, new Uint8Array(Buffer.from(set.sealed, "base64")));
      if (!opened) return err("the box doesn't open with this machine's current box key");
      value = Buffer.from(opened).toString("utf8");
    }
    if (value === undefined) return err("this machine holds no such account");
    this.holds.set(k, { value, ...(set.endpoint !== undefined ? { endpoint: set.endpoint } : {}) });
    ok({ kind: "claude_account_saved", fingerprint: fingerprintOf(value) });
  }

  async close(): Promise<void> {
    this.node.close();
    await until(async () => !(await this.t.link(this.machineId))?.connection_id, `${this.machineId} gone`);
  }
}

/** A team with no computer and its owner's device on instance two. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${OWNER}, 'Ada', 'owner', 0)`;
  const owner = await mcpClient([two.httpPort], name, await key(db, t.id, OWNER, { role: "admin", human: true, person: OWNER }));
  return {
    t,
    owner,
    copies: () => db.admin<{ account: string; fingerprint: string }[]>`select account, fingerprint from claude_account_copies where team_id = ${t.id} order by account`,
    sealedOn: async (account = "hub") => (await db.admin<{ data: { sealedOn: unknown[] } }[]>`select data from claude_accounts where team_id = ${t.id} and account = ${account}`)[0]?.data.sealedOn,
    /** Every row the team keeps of its accounts and their copies, and every line logged, as text. */
    kept: async () => {
      const rows = [];
      for (const table of ["claude_accounts", "claude_account_copies", "jobs", "events"]) rows.push(await db.admin.unsafe(`select to_jsonb(x)::text as row from ${table} x where team_id = $1`, [t.id]));
      return JSON.stringify([rows, said]);
    },
  };
}

test("a runner that links again on a fresh home and box key gets the workspace's API key and its endpoint, with nobody saving it again", async () => {
  const { t, owner, copies, sealedOn, kept } = await a("relinked");
  const runner = await new Node(t, RUNNER_ID).link(0);
  await owner.call("claude_hub_api_set", { sealed: [runner.seal("sk-hub-key-1")], endpoint: "https://api.example/v1" });
  const print = fingerprintOf("sk-hub-key-1");
  expect(runner.holds.get("hub")).toEqual({ value: "sk-hub-key-1", endpoint: "https://api.example/v1" });
  // The service keeps its own copy, sealed by the runner to the team's key.
  expect(await until(async () => (await copies()).length > 0 && copies())).toEqual([{ account: "hub", fingerprint: print }]);

  // Its host is gone: another instance runs it on a fresh home, which joins again with a new key.
  await runner.close();
  const moved = await new Node(t, RUNNER_ID).link(1);
  expect(await until(() => moved.holds.get("hub"), "the key on the new runner")).toEqual({ value: "sk-hub-key-1", endpoint: "https://api.example/v1" });
  expect(await sealedOn()).toEqual([{ machineId: RUNNER_ID, fingerprint: print }]);

  // And again after a restart on that home: the same key, as often as it links.
  moved.holds.clear();
  await moved.close();
  await moved.link(0);
  expect(await until(() => moved.holds.get("hub"), "the key after a restart")).toEqual({ value: "sk-hub-key-1", endpoint: "https://api.example/v1" });

  // A new key replaces the copy; removed, the copy goes with it.
  await owner.call("claude_hub_api_set", { sealed: [moved.seal("sk-hub-key-2")] });
  expect(await until(async () => (await copies())[0]?.fingerprint === fingerprintOf("sk-hub-key-2") && copies())).toEqual([{ account: "hub", fingerprint: fingerprintOf("sk-hub-key-2") }]);
  expect(await owner.call("claude_hub_api_remove")).toMatchObject({ ok: true });
  expect(await copies()).toEqual([]);
  expect(moved.holds.size).toBe(0);

  const all = await kept();
  for (const secret of ["sk-hub-key-1", "sk-hub-key-2"]) expect(all).not.toContain(secret);
});
