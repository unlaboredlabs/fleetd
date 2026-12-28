// A person's 1Password token, with two instances on one database: sealed to each machine and relayed by the
// instance that doesn't hold its link, a Test and the card list read on a machine holding it, whose token a task's
// and a lead's launch fall back on, a removed person, and two teams whose machines and people share their names. No token is in a
// row, an event or a log line: the nodes here are stand-ins that open what they are handed with a key of their own
// and stand in for 1Password itself.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { CAP_ONEPASSWORD, CAP_ONEPASSWORD_CARDS } from "fleetd/hub/onepassword/caps";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { SessionLaunch } from "fleetd/shared/sessions";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { FORGET_JOB, forTask } from "../../src/vault/onepassword.ts";
import { database, instance, key, mcpClient, project, type TestDb, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";
import { AT, project as checkout, running } from "../tasks/machine.ts";
import { dumpTables } from "./fixtures.ts";

const OWNER = "p_owneraaa";
const MEMBER = "p_memberaa";
const at = new Date(NOW).toISOString();
const CARD = { ref: "op://Private/Visa", title: "Visa", vault: "Private" };

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];
/** What the service warned of, where a token must never be. */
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

type Call =
  | { op: "onepassword_token"; personId: string; sealed?: string }
  | { op: "onepassword_test"; personId: string }
  | { op: "onepassword_cards"; personId: string; projectId?: string }
  | { op: "runner_info" | "subscribe" | "default_branch" | "read_file" }
  | ({ op: "launch" } & SessionLaunch);

/** A machine's node: keeps each person's token as a node does, opened with its own key, and reads 1Password with it. */
class Machine {
  /** The tokens it holds, by person. */
  readonly holds = new Map<string, string>();
  /** What 1Password says to a token: the vaults it reads, or why it reads none. */
  onePassword: { vaults?: string[]; error?: string } = { vaults: ["Private"] };
  /** Set, a forget waits for it before the node answers. */
  slowForget?: () => Promise<void>;
  /** The card lists it was asked for. */
  readonly carded: { personId: string; projectId?: string }[] = [];
  /** Set before it links, it has sessions as a node does: the launches it was asked for, each started. */
  launches?: SessionLaunch[];
  private readonly secret = new Uint8Array(randomBytes(32));
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
  ) {}

  /** Links to the n-th instance. */
  async link(n: number, capabilities = [CAP_ONEPASSWORD, CAP_ONEPASSWORD_CARDS]): Promise<this> {
    this.node = new FakeNode(this.t.at(n).link, { machineId: this.machineId, capabilities, enrollToken: await this.t.code(this.machineId) });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame;
      if (frame.t === "session_call") void this.call(frame as never);
    });
    await until(async () => (await this.t.machine(this.machineId))?.status === "online", `${this.machineId} online`);
    return this;
  }

  /** `value` as the app seals it to this machine. */
  seal(value: string) {
    return { machineId: this.machineId, sealed: Buffer.from(sealBox(publicKeyOf(this.secret), new Uint8Array(Buffer.from(value)))).toString("base64") };
  }

  private async call(f: { id: string; call: Call }): Promise<void> {
    const ok = (out: Record<string, unknown>) => this.node.send({ t: "session_reply", id: f.id, result: { ok: out } } as never);
    const call = f.call;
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
    if (call.op === "onepassword_test") return ok({ kind: "onepassword_tested", ...this.onePassword });
    if (call.op === "onepassword_cards") {
      this.carded.push({ personId: call.personId, ...(call.projectId !== undefined ? { projectId: call.projectId } : {}) });
      return ok({ kind: "onepassword_carded", ...(this.onePassword.error !== undefined ? { error: this.onePassword.error } : { cards: [CARD] }) });
    }
    if (call.op !== "onepassword_token") return;
    if (call.sealed === undefined) {
      await this.slowForget?.();
      this.holds.delete(call.personId);
      return ok({ kind: "onepassword_saved" });
    }
    const opened = openSealed(this.secret, new Uint8Array(Buffer.from(call.sealed, "base64")));
    if (!opened) return this.node.send({ t: "session_reply", id: f.id, result: { err: { message: "the box doesn't open with this machine's key" } } } as never);
    const value = Buffer.from(opened).toString("utf8");
    this.holds.set(call.personId, value);
    ok({ kind: "onepassword_saved", fingerprint: fingerprintOf(value) });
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
    startedBy: (person: string) =>
      db.admin`update workstreams set data = data || ${{ startedBy: { personId: person, name: "x" } }}::jsonb where team_id = ${t.id} and n = ${Number(workstreamId.slice(1))}`,
    on: <T>(i: Instance, work: (tx: Tx) => Promise<T>) => i.service.db.transaction(t.id, work),
  };
}

const rows = async (teamId: string) => [...(await db.admin<{ person_id: string; data: Record<string, unknown> }[]>`select person_id, data from onepassword_tokens where team_id = ${teamId} order by person_id`)];
const queued = async (teamId: string) => (await db.admin<{ data: Record<string, unknown> }[]>`select data from jobs where team_id = ${teamId} and kind = ${FORGET_JOB} order by due_at`).map((x) => x.data);

/** Everything the database holds of a team's tokens, its jobs and events, and every line warned of, as text. */
const kept = async (teamId: string) => JSON.stringify([await dumpTables(db, teamId, ["onepassword_tokens", "jobs", "events"]), warned]);

test("a person's token reaches each machine through the instance that doesn't hold its link, and only its fingerprint is kept", async () => {
  const { t, owner, member, agent } = await a("token");
  const m = await new Machine(t).link(0);
  const far = new Machine(t, "buildbox");
  const old = await new Machine(t, "oldbox").link(1, []);
  expect(await t.holder("devbox")).toBe("one");

  expect(await owner.call<unknown>("onepassword_get")).toEqual({});
  expect(await owner.call("onepassword_test")).toMatchObject({ refused: { code: "not_found", message: "You have no 1Password token saved." } });

  // The owner's device talks to instance two; devbox's socket is on instance one. buildbox never linked, oldbox's node is too old.
  const print = fingerprintOf("ops_token_of_ada_1");
  const set = await owner.call<{ token: Record<string, unknown>; missingOn: string[]; next: string }>("onepassword_set", { sealed: [m.seal("ops_token_of_ada_1"), far.seal("ops_token_of_ada_1"), old.seal("ops_token_of_ada_1")] });
  expect(set.token).toEqual({ sealedOn: [{ machineId: "devbox", fingerprint: print }], savedAt: at });
  expect(set.missingOn).toEqual(["oldbox"]);
  expect(set.next).toContain("Machine buildbox is offline.");
  expect(set.next).toContain("oldbox's node is too old to keep a 1Password token.");
  expect(m.holds).toEqual(new Map([[OWNER, "ops_token_of_ada_1"]]));
  expect(old.holds.size).toBe(0);
  expect(await rows(t.id)).toEqual([{ person_id: OWNER, data: set.token }]);

  // It is the owner's alone: the member has none, and no agent key keeps one.
  expect(await member.call<unknown>("onepassword_get")).toEqual({});
  for (const tool of ["onepassword_get", "onepassword_remove", "onepassword_test", "onepassword_cards"]) {
    expect(await agent.call(tool)).toMatchObject({ refused: { code: "forbidden", message: "Only a person keeps a 1Password token, from one of their own devices." } });
  }
  expect(await agent.call("onepassword_set", { sealed: [m.seal("ops_other")] })).toMatchObject({ refused: { code: "forbidden" } });
  expect(await owner.call("onepassword_set", { sealed: [] })).toMatchObject({ refused: { code: "invalid" } });
  expect(await owner.call("onepassword_set", { sealed: [far.seal("ops_token_of_ada_2")] })).toMatchObject({ refused: { code: "failed", message: "No machine took it. Machine buildbox is offline." } });

  // A Test lists the vaults the token reads, and is kept on it.
  expect(await owner.call("onepassword_test", { machineId: "buildbox" })).toMatchObject({ refused: { code: "invalid", message: "buildbox doesn't hold it." } });
  await owner.call("onepassword_set", { sealed: [m.seal("ops_token_of_ada_1")] });
  expect(await owner.call<unknown>("onepassword_test")).toEqual({ test: { at, machineId: "devbox", ok: true, vaults: ["Private"] } });
  m.onePassword = { error: "the token was revoked" };
  const failed = { at, machineId: "devbox", ok: false, error: "the token was revoked" };
  expect(await owner.call<unknown>("onepassword_test", { machineId: "devbox" })).toEqual({ test: failed, next: "Check the token in 1Password (Developer › Service accounts), then paste it again." });
  expect(await owner.call<unknown>("onepassword_get")).toEqual({ token: { ...set.token, lastTest: failed } });

  // Removed: the row goes, the node forgets the token, and the open apps hear of it.
  expect(await owner.call("onepassword_remove")).toMatchObject({ ok: true });
  expect(m.holds.size).toBe(0);
  expect(await rows(t.id)).toEqual([]);
  expect((await t.events()).filter((e) => e.startsWith("people.changed"))).toEqual(["people.changed: Ada removed their 1Password token"]);

  const all = await kept(t.id);
  for (const secret of ["ops_token_of_ada_1", "ops_token_of_ada_2", "ops_other"]) expect(all).not.toContain(secret);
});

test("a removed person's token is gone with them, and a job has the nodes forget it", async () => {
  const { t, owner, member, order, startedBy, on } = await a("left");
  const m = await new Machine(t).link(0);
  await owner.call("onepassword_set", { sealed: [m.seal("ops_token_of_ada_3")] });
  await member.call("onepassword_set", { sealed: [m.seal("ops_token_of_grace_3")] });
  await startedBy(MEMBER);
  expect(await on(one, (tx) => forTask(tx, order, "devbox"))).toBe(MEMBER);

  expect(await owner.call("person_remove", { personId: MEMBER })).not.toHaveProperty("refused");
  expect((await rows(t.id)).map((x) => x.person_id)).toEqual([OWNER]);
  expect(await on(one, (tx) => forTask(tx, order, "devbox"))).toBeUndefined();
  expect(await queued(t.id)).toEqual([{ person: MEMBER, machines: ["devbox"] }]);
  expect(m.holds.has(MEMBER)).toBe(true);

  // Instance two runs the job; devbox's socket is on instance one. The node is slow to answer: meanwhile no
  // connection of the service's stays in a transaction (the team's run beside the job ends its own short ones).
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  m.slowForget = () => (asked.resolve(), answer.promise);
  const ran = (async () => {
    while ((await two.jobs()) > 0);
  })();
  await asked.promise;
  const open = () => db.admin<{ n: string }[]>`
    select count(*) as n from pg_stat_activity where datname = current_database() and usename = 'fleetd_service' and state like 'idle in transaction%'`;
  await until(async () => Number((await open())[0]?.n) === 0, "the service's connections out of their transactions");
  expect(m.holds.has(MEMBER)).toBe(true);
  answer.resolve();
  await ran;
  await until(async () => (await queued(t.id)).length === 0, "the job's end");
  expect(m.holds).toEqual(new Map([[OWNER, "ops_token_of_ada_3"]]));
  expect(await queued(t.id)).toEqual([]);
  expect(await kept(t.id)).not.toContain("ops_token_of_grace_3");
});

test("two teams with the same people and machines keep their tokens apart", async () => {
  const x = await a("apart-x");
  const y = await a("apart-y");
  const mx = await new Machine(x.t).link(0);
  const my = await new Machine(y.t).link(1);
  await x.member.call("onepassword_set", { sealed: [mx.seal("ops_token_of_team_x")] });
  await x.startedBy(MEMBER);
  await y.startedBy(MEMBER);

  // Team y has none of it: nothing saved, nothing on its devbox, nothing to test, list or fall back on.
  expect(await y.member.call<unknown>("onepassword_get")).toEqual({});
  expect(await y.member.call("onepassword_test")).toMatchObject({ refused: { code: "not_found" } });
  expect(await y.member.call("onepassword_cards")).toMatchObject({ refused: { code: "not_found" } });
  expect(await y.on(one, (tx) => forTask(tx, y.order, "devbox"))).toBeUndefined();
  expect(my.holds.size).toBe(0);

  // A box sealed to team x's devbox means nothing to team y's.
  expect(await y.member.call("onepassword_set", { sealed: [mx.seal("ops_token_of_team_x")] })).toMatchObject({ refused: { code: "failed", message: expect.stringContaining("the box doesn't open with this machine's key") } });
  expect(await y.member.call("onepassword_remove")).toMatchObject({ ok: true });

  // Team x's is as it was.
  expect(mx.holds).toEqual(new Map([[MEMBER, "ops_token_of_team_x"]]));
  expect((await rows(x.t.id)).map((r) => r.person_id)).toEqual([MEMBER]);
  expect(await x.on(two, (tx) => forTask(tx, x.order, "devbox"))).toBe(MEMBER);
  expect(await rows(y.t.id)).toEqual([]);
});
