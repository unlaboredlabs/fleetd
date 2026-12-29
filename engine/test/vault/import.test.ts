// 1Password as a source to import from, with two instances on one database: a lead searches titles only through
// one instance and proposes through the other, the person's tap reads the items on a machine holding their token
// and stores them under the team's key, a card answered twice stores its items once, and two teams whose machines,
// people and references share their names each import their own. The nodes here are stand-ins for 1Password
// itself: they seal what they read to the key they are handed, and no value is in a row, an event or an answer.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cardOpen } from "fleetd/apps/chat_unseen";
import type { ChatHistoryOutput, ChatMessage, EventsListOutput, FleetdStatusOutput, ProjectChatState, ProjectRef, PushBadgeOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { isWaitingChatItem } from "fleetd/hub/chat/rules";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { CAP_VAULT } from "fleetd/shared/node_link";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Tx } from "../../src/area.ts";
import { add, bySource } from "../../src/chat/messages.ts";
import { ports } from "../../src/chat/ports.ts";
import type { Instance } from "../../src/instance.ts";
import { type LeadOp, leadOps } from "../../src/leads/calls.ts";
import type { LEAD_CALLS } from "../../src/vault/import.ts";
import { putToken } from "../../src/vault/onepassword.ts";
import { database, instance, key, mcpClient, project, type TestDb, startPair, stopNodesCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";
import { dumpTables } from "./fixtures.ts";

const OWNER = "p_owneraaa";
const MEMBER = "p_memberaa";
const at = new Date(NOW).toISOString();
const SHOP = "op://Fleet/Shop";
const VISA = "op://Fleet/Visa";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopNodesCluster(nodes, teams, db, one, two));

type Found = { ref: string; title: string; kind: string; vault: string; sites?: string[]; imported?: string };
type Call = { op: "vault_import_search"; personId: string; query: string; kinds?: string[] } | { op: "vault_import_read"; personId: string; refs: string[]; to: string };

/** A machine's node holding a person's token: it stands in for their 1Password. */
class Machine {
  /** What a search lists, and what each item holds. */
  items: Found[];
  readonly holds: Record<string, unknown>;
  /** The searches and the reads it was asked for. */
  readonly asked: Call[] = [];
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    password = "planted-op-1",
  ) {
    this.items = [
      { ref: SHOP, title: "Shop", kind: "login", vault: "Fleet", sites: ["shop.example"] },
      { ref: VISA, title: "Visa", kind: "card", vault: "Fleet" },
    ];
    this.holds = {
      [SHOP]: { title: "Shop", sites: ["https://shop.example/login"], login: { username: "ada", password } },
      [VISA]: { title: "Visa", card: { number: "4242424242424242", cvc: "123" } },
    };
  }

  /** Links `devbox` to the n-th instance. */
  async link(n: number): Promise<this> {
    this.node = new FakeNode(this.t.at(n).link, { machineId: "devbox", capabilities: [CAP_VAULT], enrollToken: await this.t.code("devbox") });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame;
      if (frame.t === "session_call") this.call(frame as never);
    });
    await until(async () => (await this.t.machine("devbox"))?.status === "online", "devbox online");
    return this;
  }

  private call(f: { id: string; call: Call }): void {
    const ok = (out: Record<string, unknown>) => this.node.send({ t: "session_reply", id: f.id, result: { ok: out } } as never);
    const call = f.call;
    // Whatever else the service asks a machine that comes online isn't these tests' to answer.
    if (call.op !== "vault_import_search" && call.op !== "vault_import_read") return;
    this.asked.push(call);
    if (call.op === "vault_import_search") return ok({ kind: "vault_import_found", items: this.items.filter((i) => !call.kinds || call.kinds.includes(i.kind)) });
    const to = new Uint8Array(Buffer.from(call.to, "base64"));
    const items = [];
    const errors = [];
    for (const ref of call.refs) {
      const read = this.holds[ref] as { card?: unknown } | undefined;
      if (!read) errors.push({ ref, message: `${ref} isn't an item` });
      else items.push({ ref, kind: read.card ? "card" : "login", sealed: Buffer.from(sealBox(to, new Uint8Array(Buffer.from(JSON.stringify(read))))).toString("base64") });
    }
    ok({ kind: "vault_import_read", items, errors });
  }
}

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Item = { itemId: string; label: string; kind: string; scope: string; meta: Record<string, unknown> };
type Imported = { items: Item[]; errors: { ref: string; message: string }[] };

/**
 * A team whose owner saved a 1Password token on `devbox`, with a project `p1` there: the owner's device is a client
 * of instance two alone and a second one of instance one, the member's of instance one.
 */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${OWNER}, 'Ada', 'owner', 0), (${t.id}, ${MEMBER}, 'Grace', 'member', 1)`;
  const device = async (port: number, who: string, role: "admin" | "operate") => mcpClient([port], name, await key(db, t.id, who, { role, human: true, person: who }));
  const r = (await project(db, t.id, "devbox", "p1")).projectRef as ProjectRef;
  // The order has its brief: a draft's lead is started when its machine links (src/leads/follow.ts), by a job that
  // isn't these tests' to run.
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${brief}::jsonb) where team_id = ${t.id}`;
  const on = <T>(i: Instance, work: (tx: Tx) => Promise<T>) => i.service.db.transaction(t.id, work);
  await on(one, (tx) => putToken(tx, OWNER, { sealedOn: [{ machineId: "devbox", fingerprint: "abcd1234" }], savedAt: at } as never));
  const lead: LeadCaller = { projectRef: r, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t", via: "devbox" };
  return {
    t,
    r,
    on,
    owner: await device(two.httpPort, OWNER, "admin"),
    ownerToo: await device(one.httpPort, OWNER, "admin"),
    member: await device(one.httpPort, MEMBER, "operate"),
    agent: await mcpClient([one.httpPort], name, await key(db, t.id, "agent", { role: "admin" })),
    lead,
    /** A lead's call, answered by instance `i` as its lead channel dispatches it (src/leads/calls.ts). */
    call: <T>(i: Instance, op: keyof typeof LEAD_CALLS, input: Record<string, unknown>, caller = lead) =>
      (leadOps(i.service).get(op) as LeadOp)(i.service, t.id, caller, { op, ...input } as never) as Promise<T>,
    /** The proposal's card as the chat shows it. */
    card: async (proposalId: string) => ((await on(two, (tx) => bySource(tx, r, `vault_import:${proposalId}`))) as ChatMessage).vaultImport,
    /** The lines the project's lead is woken with. */
    woken: async () => (await db.admin<{ trigger: { text?: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((x) => x.trigger.text),
  };
}

/** The fields a reveal answers, opened with the one-time key the app made for it. */
async function reveal(as: Client, itemId: string, fields: string[]): Promise<Record<string, string>> {
  const secret = new Uint8Array(randomBytes(32));
  const answer = await as.call<{ sealed: string }>("vault_reveal", { itemId, fields, replyKey: Buffer.from(publicKeyOf(secret)).toString("base64") });
  return JSON.parse(Buffer.from(openSealed(secret, new Uint8Array(Buffer.from(answer.sealed, "base64"))) as Uint8Array).toString("utf8")) as Record<string, string>;
}

/** Everything the database holds of a team's vault, its imports, its chat and its events, as text. */
const kept = async (teamId: string) => JSON.stringify(await dumpTables(db, teamId, ["vault_items", "vault_audit", "vault_imports", "vault_import_seen", "chat_messages", "events", "lead_triggers"]));

test("dismissing an import clears its question and leaves a separate question waiting", async () => {
  const { t, r, owner, on, call } = await a("import-wait");
  await new Machine(t).link(0);
  await on(one, (tx) => add(tx, clock, r, { author: "human", text: "Import the login." }));
  for (const separate of [false, true]) {
    const { proposalId } = await call<{ proposalId: string }>(one, "vault_import_propose", { refs: [SHOP], why: "Sign in" });
    const text = "[reply:card] Can you import the login?" + (separate ? "\n\n[reply:ask] Which day?" : "");
    await on(one, (tx) => add(tx, clock, r, { author: "lead", text }, ports(one.service).attachments));
    await owner.call("vault_import", { proposalId, dismiss: true });
    const chat = await owner.call<ChatHistoryOutput>("chat_history", { projectRef: r, waiting: true });
    expect(chat.state.needsYou).toBe(separate);
    expect(chat.messages).toHaveLength(separate ? 1 : 0);
  }
});

test("a read 1Password proposal counts only for its recipient until import or dismissal, even past the app limit", async () => {
  const { t, r, owner, ownerToo, member, call } = await a("import-badge");
  await new Machine(t).link(0);
  await call(two, "vault_import_search", { query: "shop" });
  const badge = (client: Client) => client.call<PushBadgeOutput>("push_badge", { chats: { muted: [], unread: [] } });
  const snapshot = async () => (await owner.call<FleetdStatusOutput>("fleetd_status")).chats?.find((c) => c.projectRef.projectId === r.projectId);
  const event = async () => (await owner.call<EventsListOutput>("events_list", { projectRef: r, types: ["chat.waiting"], limit: 1 })).events[0]?.data as ProjectChatState;
  for (const dismiss of [false, true]) {
    if (dismiss) {
      await owner.call("project_archive", { ...r, archived: true });
      // Past the triggers, so past any limit the service has on a workspace's bots.
      await db.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`insert into projects(team_id, machine_id, project_id, search, last_activity_at, data)
          select team_id, machine_id, 'new'||i, '', '2030-01-01T00:00:00.000Z',
            data || jsonb_build_object('projectId','new'||i,'lastActivityAt','2030-01-01T00:00:00.000Z')
          from projects cross join generate_series(1,1000) i where team_id = ${t.id} and project_id = ${r.projectId}`;
      });
      expect(await snapshot()).toBeUndefined();
    }
    const { proposalId } = await call<{ proposalId: string }>(one, "vault_import_propose", { refs: [SHOP], why: "Sign in" });
    const waiting = await event();
    const history = await ownerToo.call<ChatHistoryOutput>("chat_history", { projectRef: r, waiting: true });
    const proposal = history.messages.find((m) => m.vaultImport?.proposalId === proposalId)!;
    expect(isWaitingChatItem(proposal)).toBe(true);
    await ownerToo.call("chat_reads_set", { reads: [{ projectRef: r, seq: proposal.seq }] });
    expect(await badge(owner)).toEqual({ badge: 1 });
    expect(await badge(member)).toEqual({ badge: 0 });
    for (const chat of [waiting, history.state, await snapshot()]) {
      expect(chat?.needsYouFor).toEqual([OWNER]);
      expect(cardOpen(chat, OWNER)).toBe(true);
      expect(cardOpen(chat, MEMBER)).toBe(false);
    }
    await owner.call("vault_import", dismiss ? { proposalId, dismiss } : { proposalId, refs: [SHOP] });
    expect(await badge(ownerToo)).toEqual({ badge: 0 });
    const settled = await event();
    expect(settled.needsYou).toBe(false);
    expect(cardOpen(settled, OWNER)).toBe(false);
    expect(cardOpen(await snapshot(), OWNER)).toBe(false);
  }
});

test("a lead searches titles only and proposes, and the person's one tap imports them under the team's key, each step on another instance", async () => {
  const { t, r, owner, call, card, woken, lead } = await a("import");
  const m = await new Machine(t).link(0);
  expect(await t.holder("devbox")).toBe("one");

  // The search is answered by instance two, which doesn't hold devbox's link.
  const found = await call<{ items: Found[] }>(two, "vault_import_search", { query: "shop" });
  expect(found.items).toEqual(m.items);
  expect(m.asked).toEqual([{ op: "vault_import_search", personId: OWNER, query: "shop" }]);

  // The proposal is made on instance one, which knows what instance two's search found without asking again.
  const { proposalId, next } = await call<{ proposalId: string; next: string }>(one, "vault_import_propose", { refs: [SHOP, VISA], why: " to sign in and pay " });
  expect(proposalId).toMatch(/^VP[0-9a-f]{32}$/);
  expect(next).toContain("[reply:card]");
  expect(m.asked.length).toBe(1);
  const open = { proposalId, why: "to sign in and pay", scope: "hub", state: "open", items: [{ ref: SHOP, title: "Shop", kind: "login", site: "shop.example" }, { ref: VISA, title: "Visa", kind: "card" }] };
  expect(await card(proposalId)).toEqual(open as never);
  expect((await t.events()).filter((e) => e.startsWith("chat.message"))).toEqual(["chat.message: The lead in the chat of p1"]);

  // A task's agent neither searches nor proposes.
  const task: LeadCaller = { ...lead, agent: { kind: "task", taskId: "T1" } };
  for (const op of ["vault_import_search", "vault_import_propose"] as const) {
    const refused = await call(one, op, { refs: [SHOP], why: "x", query: "" }, task).catch((e) => e);
    expect(refused).toBeInstanceOf(ToolError);
    expect((refused as ToolError).message).toBe("Only a bot's lead searches 1Password for imports.");
  }
  expect(await call(one, "vault_import_propose", { refs: [SHOP], why: " " }).catch((e) => (e as ToolError).code)).toBe("invalid");
  expect(await call(one, "vault_import_propose", { refs: ["op://Fleet/Nope"], why: "x" }).catch((e) => (e as ToolError).message)).toBe("op://Fleet/Nope isn't in the person's 1Password.");

  // The owner's device talks to instance two. Only what the card lists, and only the one they picked.
  expect(await owner.call("vault_import", { proposalId, refs: ["op://Fleet/Other"] })).toMatchObject({ refused: { code: "invalid", message: "Import only the items the card lists." } });
  const out = await owner.call<Imported>("vault_import", { proposalId, refs: [SHOP] });
  expect(out.errors).toEqual([]);
  expect(out.items.map((i) => [i.label, i.kind, i.scope, i.meta.sites, i.meta.source])).toEqual([["Shop", "login", "hub", ["shop.example"], { kind: "1password", ref: SHOP, importedMs: NOW }]]);
  const read = m.asked.at(-1) as { op: string; personId: string; refs: string[]; to: string };
  expect([read.op, read.personId, read.refs]).toEqual(["vault_import_read", OWNER, [SHOP]]);
  expect(read.to).toBe((await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey);

  // The card, the proposal and the lead all hear of it; a second answer is refused.
  expect(await card(proposalId)).toEqual({ ...open, state: "imported", imported: 1, answeredMs: NOW } as never);
  expect(await woken()).toEqual([`The person imported 1 of 2 items into the vault (${proposalId}).`]);
  expect(await owner.call("vault_import", { proposalId })).toMatchObject({ refused: { code: "invalid", message: "That import is imported already." } });
  expect(await owner.call("vault_import", { proposalId, dismiss: true })).toMatchObject({ refused: { code: "invalid" } });

  // Stored under the team's key: its value opens only to a reveal, and the use is on record as an import.
  const item = out.items[0] as Item;
  expect(await reveal(owner, item.itemId, ["password"])).toEqual({ password: "planted-op-1" });
  const { entries } = await owner.call<{ entries: { action: string; personId?: string }[] }>("vault_audit", { itemId: item.itemId });
  expect(entries.at(-1)).toMatchObject({ action: "import", personId: OWNER });

  // Searching again marks it imported, from either instance.
  for (const i of [one, two]) {
    const again = await call<{ items: Found[] }>(i, "vault_import_search", { query: "" });
    expect(again.items.map((x) => x.imported)).toEqual([item.itemId, undefined]);
  }
  const all = await kept(t.id);
  for (const value of ["planted-op-1", "4242424242424242"]) expect(all).not.toContain(value);
  expect(JSON.stringify([found, out])).not.toContain("planted-op-1");
  expect(r).toEqual({ machineId: "devbox", projectId: "p1" });
});

test("two teams whose machines, people and references share their names each import their own, and a card tapped twice at once stores its items once", async () => {
  const x = await a("teamx");
  const y = await a("teamy");
  const mx = await new Machine(x.t, "planted-of-x").link(0);
  const my = await new Machine(y.t, "planted-of-y").link(1);

  const px = (await x.call<{ proposalId: string }>(two, "vault_import_propose", { refs: [SHOP, VISA], why: "x", scope: "project" })).proposalId;
  const py = (await y.call<{ proposalId: string }>(one, "vault_import_propose", { refs: [SHOP], why: "y" })).proposalId;
  // Another team's proposal is none here.
  expect(await y.owner.call("vault_import", { proposalId: px })).toMatchObject({ refused: { code: "not_found", message: `No import ${px}.` } });
  expect(await y.card(px).catch(() => "none")).toBe("none");

  // The owner taps Import on two devices at once, each on its own instance: one of them imports, the other is told.
  const taps = await Promise.all([x.owner.call<Imported & { refused?: { code: string; message: string } }>("vault_import", { proposalId: px }), x.ownerToo.call<Imported & { refused?: { code: string; message: string } }>("vault_import", { proposalId: px })]);
  const done = taps.filter((o) => !o.refused);
  expect(done.length).toBe(1);
  expect(taps.find((o) => o.refused)?.refused).toMatchObject({ code: "invalid", message: "That import is imported already." });
  expect((done[0] as Imported).items.map((i) => [i.label, i.scope])).toEqual([
    ["Shop", "hub"],
    ["Visa", "hub"],
  ]);
  expect(await x.card(px)).toMatchObject({ state: "imported", imported: 2 });
  expect(await x.woken()).toEqual([`The person imported 2 of 2 items into the vault (${px}).`]);
  const listed = (await x.owner.call<{ items: Item[] }>("vault_list")).items;
  expect(listed.map((i) => i.label).sort()).toEqual(["Shop", "Visa"]);

  const outY = await y.owner.call<Imported>("vault_import", { proposalId: py });
  expect(outY.items.map((i) => [i.label, i.scope])).toEqual([["Shop", "hub"]]);
  // Each team's item holds its own 1Password's value, and neither database row set names the other's.
  const shopX = listed.find((i) => i.label === "Shop") as Item;
  expect(await reveal(x.owner, shopX.itemId, ["password"])).toEqual({ password: "planted-of-x" });
  expect(await reveal(y.owner, (outY.items[0] as Item).itemId, ["password"])).toEqual({ password: "planted-of-y" });
  expect(await y.owner.call("vault_get", { itemId: shopX.itemId })).toMatchObject({ refused: { code: "not_found" } });
  expect((await y.owner.call<{ items: Item[] }>("vault_list")).items.map((i) => i.itemId)).toEqual([(outY.items[0] as Item).itemId]);
  expect(await kept(y.t.id)).not.toContain(px);
  expect(mx.asked.every((c) => c.personId === OWNER)).toBe(true);
  expect(my.asked.filter((c) => c.op === "vault_import_read").length).toBe(1);
});
