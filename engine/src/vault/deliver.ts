// Environment variables from the vault to the nodes (the hub's vault/deliver.ts). The vault is the source of
// truth; a pass works out what each project and each order of a machine should hold and writes it through the
// node's own operations, sealed to that machine per delivery:
// - a project's file (the node's `project_env`, a session call: ./node.ts): its project variables, then those of
//   every project whose repo checkout it is;
// - an order's file (`secret_deliver` to `order:<machine>:<W>`): its order variables, and the bot's variables kept for
//   the orders that name them (the hub's vault/share.ts, imported), which are in no project's file;
// - a `request_secret` env:/file: sink: the item's value, written where the sink says. What the node did with it,
//   kept or refused and why, goes to the request that asked for it (src/chat/requests.ts `sinkSettled`): its lead
//   hears "stored" only once the machine holds it.
// `vault_deliveries` records which version each machine holds. A pass sends what's missing or older and takes back
// what went.
//
// The hub runs a pass in the background of the process that changed something. Here it is a job per machine
// (`vault.deliver`), queued in the transaction that changed it, so any instance runs it: a pass sent twice writes the
// same values again. A pass holds a lease (`leases`, PASS_LEASE_SECONDS) on its machine or, at a linked launch,
// just its checkout. Only disjoint checkouts can run together. One whose instance dies leaves the lease to run out.
//
// No transaction is open while a pass waits for a node: connections to the database are few, and passes each holding
// one through a silent node's wait would leave none for the rest. A pass works out what each target gets, its values
// sealed, in one short transaction; asks the node over its link wherever that is held (`secret_result` comes back to
// the instance that asked, through the one that holds the link), with none open; and records what the node kept, or why
// not, with the audit row and event of each item sent, in a short transaction per target. Before each ask and in each
// record it renews the lease, only while it is still its own: a pass whose lease ran out and was taken asks nothing
// more and writes nothing, and queues a pass that starts from what is on record.
//
// An agent of a bot on a computer of the team's that runs on fleetd's computers is on the `hosted` machine under its
// checkout's id, and gets there what it would on its bot's computer: a pass over `hosted` also delivers, for each such
// bot (`guests`), its checkouts' files and its open orders' as its own computer's pass works them out, sealed to
// `hosted`'s box key. Only while the bot has work there: a held slot on fleetd's computers, or an agent that goes on in
// a thread there; the pass after its last one ends takes them back. Its MCP servers' keys go there and back the same
// way, after the variables (../mcp_servers/hosted.ts).
import type { EnvVarName, EnvVarSet, ProjectRef, Workstream } from "fleetd/contracts";
import { ExecutorError } from "fleetd/hub/executor/error";
import { isoMs } from "fleetd/hub/store/time";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import type { ItemRow } from "fleetd/hub/vault/item";
import { forEveryAgent, layered, namedFor, namedOnly, sharedLayer, usedByOf } from "fleetd/hub/vault/share";
import { CAP_ORDER_ENV, CAP_PROJECT_SETTINGS } from "fleetd/shared/node_link";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { acquireLease, addJob, failure, outsideJob, releaseLease, type Run, type Service, together, type Tx } from "../area.ts";
import { sinkSettled } from "../chat/requests.ts";
import { guests, guestsOn } from "../machines/guests.ts";
import { toHosted } from "../mcp_servers/hosted.ts";
import { forEveryBot } from "../hidden.ts";
import { bySystem, viewing } from "../viewer.ts";
import { links, machineBoxKey, machineIds, machineLink } from "../link/area.ts";
import { workstreamsList } from "../orders/workstreams.ts";
import { orderEnvForget, orderEnvSave } from "../projects/order_env.ts";
import { used } from "./access.ts";
import { CARRIED } from "../machines/carried_rule.ts";
import type { Sql } from "../plugs.ts";
import { away, nodeCall } from "./node.ts";
import { projectIds } from "./ports.ts";
import { get, open, select, type Vault, vaultOf } from "./store.ts";
import { sealTo } from "./team_keys.ts";

export const DELIVER_JOB = "vault.deliver";
/** A pass that finds another under way for its machine comes back after this long. */
const BUSY_SECONDS = 2;
/**
 * How long a job's pass gives the node to answer one ask. A node that keeps a file answers at once; one that is
 * linked and says nothing holds the pass no longer than this, and no connection meanwhile.
 */
const ANSWER_WAIT_SEC = 10;
/**
 * How long a pass's lease on its machine lasts unrenewed. It is renewed before each ask and at each record, so it
 * runs out only for a pass whose instance died or lost the database: well past one ask's longest wait (ANSWER_WAIT_SEC,
 * and the relay's grace through another instance), so a live pass never loses it between two renewals.
 */
const PASS_LEASE_SECONDS = 60;
/** The open orders a pass reads, newest first: far more than a team has open. */
const OPEN_ORDERS = 10_000;

type Delivery = { itemId: string; target: string; version: number; fingerprint: string | null; error: string | null };

const projectTarget = (projectId: string) => `project:${projectId}`;
const orderTarget = (projectId: string, order: string) => `order:${projectId}/${order}`;
const sinkTarget = (itemId: string) => `sink:${itemId}`;
/** Before a variable's name, in place of an item's id: what a machine still holds of a variable deleted with its bot (`botGone`). */
export const GONE = "gone:";

/**
 * Whether a sink's machine holds its item `row` at its current version, as its passes recorded: held, or why not (none
 * while no pass has tried yet).
 */
export async function sinkHeld(tx: Tx, row: ItemRow): Promise<{ held: true } | { why?: string }> {
  const m = row.meta.sink?.machineId ?? "";
  const [d] = await tx<{ version: string; fingerprint: string | null; error: string | null }[]>`
    select version, fingerprint, error from vault_deliveries where item_id = ${row.itemId} and machine_id = ${m} and target = ${sinkTarget(row.itemId)}`;
  if (!d || Number(d.version) !== row.version) return {};
  if (d.error !== null) return { why: d.error };
  return d.fingerprint !== null ? { held: true } : {};
}

/**
 * A bot's variable whose "Used by" (`meta.usedBy`) reaches a bot on machine `$1`: all bots, or a list naming one there.
 * Read per machine, so it scans the team's variables only: flat however many teams there are.
 */
const SHARED_TO = `(scope = 'project' and (meta::jsonb -> 'usedBy' = '"all"'::jsonb or meta::jsonb -> 'usedBy' @> jsonb_build_array(jsonb_build_object('machineId', $1::text))))`;

/** What decides a machine's variables, read once per pass. */
type World = {
  machineId: string;
  /** Its projects. */
  projects: string[];
  /** The live variables that can reach it: its projects' and their orders', those shared to a bot on it, and the sinks on it. */
  vars: ItemRow[];
  /** Its projects' open orders. */
  open: Workstream[];
  /** Per project, the machine's other projects whose repo checkout it is. */
  holders: Map<string, string[]>;
};

async function world(tx: Tx, m: string): Promise<World> {
  // Asked together, the checkouts in one read however many bots the machine has: a launch on fleetd's computers reads
  // this for the hosted machine and again for each computer whose bots have work there.
  const [projects, checkouts, vars, open] = await together(
    projectIds(tx, m),
    tx<{ holder: string; checkout: string }[]>`
      select project_id as holder, checkout_project_id as checkout from repos
      where machine_id = ${m} and checkout_machine_id = ${m} and checkout_project_id <> project_id order by project_id collate "C", n`,
    select(tx, `kind = 'env' and (machine_id = $1 or meta::jsonb #>> '{sink,machineId}' = $1 or ${SHARED_TO})`, [m]),
    workstreamsList(tx, { state: "open", limit: OPEN_ORDERS }),
  );
  const here = new Set(projects);
  const holders = new Map<string, string[]>();
  for (const { holder, checkout } of checkouts) if (here.has(holder)) holders.set(checkout, [...(holders.get(checkout) ?? []), holder]);
  return { machineId: m, projects, vars, open: open.filter((o) => o.projectRef.machineId === m), holders };
}

const projectVars = (w: World, projectId: string) => w.vars.filter((x) => x.scope === "project" && x.machineId === w.machineId && x.projectId === projectId && !x.meta.sink);

/**
 * The variables that reach a project by name: its own, then its repo holders', then those other bots share with it,
 * then those shared with its repo holders (the hub's rule, imported: of two shared under one name, the oldest).
 */
function reaching(w: World, projectId: string): Map<string, ItemRow> {
  const holders = w.holders.get(projectId) ?? [];
  const sharedTo = (p: string) => sharedLayer(w.vars, { machineId: w.machineId, projectId: p });
  // A repo checkout of a bot gets what is shared with that bot too, after what is shared with it by name.
  return layered(projectVars(w, projectId), ...holders.map((h) => projectVars(w, h)), sharedTo(projectId), ...holders.map(sharedTo));
}

/**
 * A project's variables as every session of it gets them, its file: those that reach it, but for the ones kept for
 * the orders that name them (the hub's `forEveryAgent`).
 */
const projectSet = (w: World, projectId: string): Map<string, ItemRow> => forEveryAgent(reaching(w, projectId));

/** The bots whose orders' agents run in `projectId`: itself, and those it is a repo checkout of. */
const botsIn = (w: World, projectId: string) => new Set([projectId, ...(w.holders.get(projectId) ?? [])]);

/**
 * An open order's variables as its sessions in `projectId` get them: the order's own, whether `projectId` is its bot or
 * a repo checkout of it (the hub's rule: an order's agents in its bot's other repo read the order's file there), then
 * the variables reaching `projectId` that are kept for named orders and that this order names. `order` is one of
 * `w.open` whose bot works in `projectId`.
 */
function orderSet(w: World, projectId: string, order: Workstream): Map<string, ItemRow> {
  const own = (p: string) => w.vars.filter((x) => x.scope === "order" && x.machineId === w.machineId && x.projectId === p && x.workstreamId === order.workstreamId);
  return layered(...[...botsIn(w, projectId)].map(own), namedFor(reaching(w, projectId), order.workstreamId));
}

/**
 * Every target of the machine and the variables it should hold, by name. `only`: its projects to work out (a guest's
 * checkouts on fleetd's computers), with no sinks; absent, every one, and its sinks.
 */
function desired(w: World, only?: (projectId: string) => boolean): Map<string, Map<string, ItemRow>> {
  const out = new Map<string, Map<string, ItemRow>>();
  for (const projectId of w.projects) {
    if (only && !only(projectId)) continue;
    out.set(projectTarget(projectId), projectSet(w, projectId));
    // Its own open orders, and those of the bots it is a repo checkout of: their agents there read the order's file
    // under this checkout.
    const bots = botsIn(w, projectId);
    for (const order of w.open) {
      if (!bots.has(order.projectRef.projectId)) continue;
      const set = orderSet(w, projectId, order);
      if (set.size > 0) out.set(orderTarget(projectId, order.workstreamId), set);
    }
  }
  if (only) return out;
  for (const row of w.vars) if (row.meta.sink?.machineId === w.machineId) out.set(sinkTarget(row.itemId), new Map([[row.envName ?? "", row]]));
  return out;
}

/** What machine `m` should hold: its own targets, plus any guest bots whose agents or lead run on `m`. */
async function targets(tx: Tx, m: string): Promise<Map<string, Map<string, ItemRow>>> {
  const want = desired(await world(tx, m));
  for (const [home, bots] of await guestsOn(tx, m)) {
    const w = await world(tx, home);
    // The bot's own checkout and its other repos': its agents and lead run there under the checkout's id.
    for (const [target, set] of desired(w, (projectId) => [...botsIn(w, projectId)].some((b) => bots.has(b)))) if (!want.has(target)) want.set(target, set);
  }
  return want;
}

/** Where a project's variables are worked out: its own computer's, or for a guest's checkout on `hosted`, its home. */
async function homeOf(tx: Tx, r: ProjectRef): Promise<string> {
  if (r.machineId !== RUNNER_ID) return r.machineId;
  const [own] = await tx`select 1 from projects where machine_id = ${RUNNER_ID} and project_id = ${r.projectId}`;
  if (own) return RUNNER_ID;
  const [home] = await tx<{ machine_id: string }[]>`select machine_id from projects where project_id = ${r.projectId} order by machine_id limit 1`;
  return home?.machine_id ?? RUNNER_ID;
}

async function rows(tx: Tx, m: string): Promise<Delivery[]> {
  const held = await tx<{ item_id: string; target: string; version: string; fingerprint: string | null; error: string | null }[]>`
    select item_id, target, version, fingerprint, error from vault_deliveries where machine_id = ${m} and target not like ${`${CARRIED}%`}
      order by target collate "C", item_id collate "C"`;
  return held.map((x) => ({ itemId: x.item_id, target: x.target, version: Number(x.version), fingerprint: x.fingerprint, error: x.error }));
}

/** Whether the node refused for having no bot `projectId` (node/sessions `noProject`, word for word: the hub reads it so too). */
const noProject = (e: unknown, projectId: string) => e instanceof ExecutorError && e.extra.nodeMessage === `no project ${projectId} on this machine`;

async function forget(tx: Tx, itemId: string, m: string, target: string): Promise<void> {
  await tx`delete from vault_deliveries where item_id = ${itemId} and machine_id = ${m} and target = ${target}`;
}

/**
 * Hands a sealed value to the sink's node and answers what it said: the fingerprint of what it kept, or why not.
 * `held`, beside a fingerprint: a sign-in form's fields the node took but could not type in, why; it keeps them sealed
 * for the agent's next request_sign_in there.
 */
export async function deliverSecret(
  service: Service,
  team: string,
  machineId: string,
  input: Record<string, unknown>,
  options: { tx?: Tx; waitSec?: number } = {},
): Promise<{ fingerprint?: string; error?: string; held?: string }> {
  const reply = (await links(service).request(team, machineId, { ...input, t: "secret_deliver", id: "" } as never, options)) as { fingerprint?: unknown; error?: unknown; held?: unknown };
  return {
    ...(typeof reply.fingerprint === "string" ? { fingerprint: reply.fingerprint } : {}),
    ...(typeof reply.error === "string" ? { error: reply.error } : {}),
    ...(typeof reply.held === "string" ? { held: reply.held } : {}),
  };
}

/** One pass over one machine: its team, the claim its lease is held under, and how long the node gets to answer each ask. */
type Pass = {
  service: Service;
  team: string;
  clock: Run["clock"];
  m: string;
  lease: string;
  claim: string;
  waitSec: number;
};

/** One target's part of a pass, worked out in its first transaction: what goes to the node, its values sealed, and what it then records. */
type Step = { target: string; send: ItemRow[]; gone: Delivery[] } & (
  | { kind: "project"; projectId: string; set: EnvVarSet[]; remove: string[]; prints: Map<string, string> }
  | { kind: "order"; projectId: string; order: string; asks: Map<string, Record<string, unknown>>; prints: Map<string, string>; answered: Map<string, string>; drops: { name: string; fingerprint: string }[] }
  | { kind: "sink"; asks: Map<string, Record<string, unknown>> }
);

const passLease = (m: string) => `vault.deliver:${m}`;
const checkoutPrefix = (m: string) => `vault.checkout:${m}:`;

async function claimPass(tx: Tx, p: Pass): Promise<boolean> {
  const machine = passLease(p.m);
  if (!(await acquireLease(tx, machine, p.claim, PASS_LEASE_SECONDS))) return false;
  if (p.lease !== machine) {
    const taken = await acquireLease(tx, p.lease, p.claim, PASS_LEASE_SECONDS);
    await releaseLease(tx, machine, p.claim);
    return taken;
  }
  const [checkout] = await tx`select 1 from leases where starts_with(name, ${checkoutPrefix(p.m)}) and expires_at >= now() limit 1`;
  if (!checkout) return true;
  await releaseLease(tx, machine, p.claim);
  return false;
}

export async function sinkCanMove(tx: Tx, row: ItemRow): Promise<boolean> {
  if (!row.meta.sink) return false;
  const lease = passLease(row.meta.sink.machineId);
  const claim = crypto.randomUUID();
  if (!(await acquireLease(tx, lease, claim, PASS_LEASE_SECONDS))) {
    throw new ToolError("failed", "The vault is delivering to that machine. Ask again once it finishes.");
  }
  const receipt = await sinkHeld(tx, row);
  await releaseLease(tx, lease, claim);
  return !("held" in receipt);
}

/** Renews the pass's lease, only while it is still the pass's own: false once another pass took the machine. */
async function held(tx: Tx, p: Pass): Promise<boolean> {
  const rows = await tx`
    update leases set expires_at = now() + make_interval(secs => ${PASS_LEASE_SECONDS}) where name = ${p.lease} and holder = ${p.claim} and expires_at >= now() returning 1`;
  return rows.length === 1;
}

/** Before each ask: the node hears nothing more from a pass that lost its machine. */
async function stillMine(p: Pass): Promise<void> {
  if (!(await p.service.db.transaction(p.team, (tx) => held(tx, p)))) throw new Error("another pass has the machine now");
}

/**
 * `work` in a short transaction of its own, while the pass still holds its machine: false, with nothing written but a
 * pass queued to start again from what is on record, once another took it.
 */
function settle(p: Pass, work: (tx: Tx) => Promise<void>): Promise<boolean> {
  return p.service.db.transaction(p.team, async (tx) => {
    if (!(await held(tx, p))) {
      await addJob(tx, DELIVER_JOB, { machineId: p.m }, BUSY_SECONDS);
      return false;
    }
    await work(tx);
    return true;
  });
}

const ask = async (p: Pass, input: Record<string, unknown>) => {
  await stillMine(p);
  return deliverSecret(p.service, p.team, p.m, input, { waitSec: p.waitSec });
};
/** The hub executor's `projectEnv` and `orderEnvDrop`: the node's own writes of a project's file and an order's. */
const call = async (p: Pass, call: { op: string } & Record<string, unknown>) => {
  await stillMine(p);
  return nodeCall(p.service, p.team, p.m, "project", call, p.waitSec * 1000);
};

async function record(tx: Tx, p: Pass, itemId: string, target: string, version: number, fingerprint: string | null, error: string | null): Promise<void> {
  await tx`
    insert into vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error)
    values (${itemId}, ${p.m}, ${target}, ${version}, ${fingerprint}, ${p.clock.now()}, ${error})
    on conflict (team_id, item_id, machine_id, target) do update set version = excluded.version, fingerprint = excluded.fingerprint,
      at_ms = excluded.at_ms, error = excluded.error`;
}

/**
 * A delivery that failed keeps the fingerprint on record, the target still holding that value, and beside it `sent`'s,
 * of what the node was asked to keep and may have: an order's variable is taken back by each (`step`).
 */
async function failed(tx: Tx, p: Pass, itemId: string, target: string, version: number, sent: string | null, error: string): Promise<void> {
  await tx`
    insert into vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error)
    values (${itemId}, ${p.m}, ${target}, ${version}, ${sent}, ${p.clock.now()}, ${error})
    on conflict (team_id, item_id, machine_id, target) do update set version = excluded.version,
      fingerprint = case when excluded.fingerprint = any(string_to_array(vault_deliveries.fingerprint, ' ')) then vault_deliveries.fingerprint
        else nullif(concat_ws(' ', vault_deliveries.fingerprint, excluded.fingerprint), '') end, at_ms = excluded.at_ms, error = excluded.error`;
}

/**
 * Which of the items a pass sent are still there, each held against a delete until the transaction ends, before
 * anything of them is recorded. One deleted with its bot while the node was asked is recorded under its name (`kept`),
 * as `botGone` leaves what a machine holds of it, and the machine gets a pass that takes it back.
 */
async function stillThere(tx: Tx, p: Pass, send: ItemRow[]): Promise<Set<string>> {
  const there = await tx<{ item_id: string }[]>`select item_id from vault_items where item_id = any(${tx.array(send.map((row) => row.itemId), "text")}::text[]) for key share`;
  if (there.length < send.length) await reconcileSoon(tx, [p.m]);
  return new Set(there.map((x) => x.item_id));
}

/** What a delivery of `row` is recorded under: its item, or its name once the item is gone (`stillThere`). */
const kept = (there: Set<string>, row: ItemRow) => (there.has(row.itemId) ? row.itemId : GONE + row.envName);

/** One `deliver` audit row and event per item sent: its name, never its value. */
async function sent(tx: Tx, p: Pass, projectId: string, order: string | undefined, rows: ItemRow[], removed: number): Promise<void> {
  for (const row of rows) {
    await used(
      { tx, clock: p.clock },
      {
        atMs: p.clock.now(),
        itemId: row.itemId,
        action: "deliver",
        outcome: "ok",
        machineId: p.m,
        projectId,
        ...(order !== undefined ? { workstreamId: order } : {}),
        data: { label: row.label, kind: row.kind, names: [row.envName as string], host: p.m, ...(removed > 0 ? { count: removed } : {}) },
      },
    );
  }
}

/** A target's step, its values opened and sealed to the machine's box key in the pass's first transaction. */
async function step(v: Vault, box: Uint8Array, m: string, target: string, send: ItemRow[], gone: Delivery[], want: Map<string, ItemRow>): Promise<Step> {
  const valueOf = (row: ItemRow): string => open(v, row).value ?? "";
  const sealedFor = (value: string): string => Buffer.from(sealTo(box, new Uint8Array(Buffer.from(value)))).toString("base64");
  // A name another item now gives is overwritten by it, not removed.
  const dropped: { d: Delivery; name: string }[] = [];
  for (const d of gone) {
    const name = d.itemId.startsWith(GONE) ? d.itemId.slice(GONE.length) : (await get(v.tx, d.itemId))?.envName;
    if (name !== undefined && !want.has(name)) dropped.push({ d, name });
  }
  if (target.startsWith("project:")) {
    const set: EnvVarSet[] = [];
    const prints = new Map<string, string>();
    for (const row of send) {
      const value = valueOf(row);
      prints.set(row.itemId, fingerprintOf(value));
      set.push(row.meta.secret ? { kind: "secret", name: row.envName as EnvVarName, sealed: sealedFor(value) } : { kind: "plain", name: row.envName as EnvVarName, value });
    }
    return { kind: "project", target, send, gone, projectId: target.slice("project:".length), set, remove: [...new Set(dropped.map((x) => x.name))], prints };
  }
  if (target.startsWith("order:")) {
    const [projectId = "", order = ""] = target.slice("order:".length).split("/");
    const values = new Map(send.map((row) => [row.itemId, valueOf(row)]));
    const asks = new Map(send.map((row) => [row.itemId, { sink: `order:${m}:${order}`, sealed: sealedFor(values.get(row.itemId) as string), secretKey: "vault.env", envName: row.envName, projectId }]));
    const prints = new Map(send.map((row) => [row.itemId, fingerprintOf(values.get(row.itemId) as string)]));
    // Each fingerprint on record: a delivery that failed may have left the value before it or the one it sent (`failed`).
    const drops = dropped.flatMap(({ d, name }) => (d.fingerprint ?? "").split(" ").filter(Boolean).map((fingerprint) => ({ name, fingerprint })));
    return { kind: "order", target, send, gone, projectId, order, asks, prints, answered: new Map(), drops };
  }
  const asks = new Map(
    send.map((row) => {
      const sink = row.meta.sink as NonNullable<ItemRow["meta"]["sink"]>;
      return [
        row.itemId,
        {
          sink: `${sink.kind}:${sink.machineId}:${sink.path}`,
          sealed: sealedFor(valueOf(row)),
          secretKey: sink.secretKey ?? "vault.env",
          ...(sink.envName !== undefined ? { envName: sink.envName } : {}),
        },
      ];
    }),
  );
  return { kind: "sink", target, send, gone, asks };
}

/**
 * What the pass sends machine `m`, in its first transaction: each target that misses something or holds it older, or
 * holds what went. A target whose values can't be opened is recorded with why here. Nothing for a machine that isn't
 * linked, publishes no box key or whose node is too old for a target: it catches up when it links.
 */
async function plan(tx: Tx, p: Pass, only?: string[]): Promise<Step[]> {
  const key = await machineBoxKey(tx, p.m);
  const link = await machineLink(tx, p.m);
  if (key === undefined || !link?.linked) return [];
  const v = await vaultOf({ tx, service: p.service });
  const box = new Uint8Array(Buffer.from(key, "base64"));
  const want = await targets(tx, p.m);
  const held = await rows(tx, p.m);
  const can = (capability: string) => link.capabilities.includes(capability);
  const steps: Step[] = [];
  for (const target of only ?? new Set([...want.keys(), ...held.map((d) => d.target)])) {
    const wanted = want.get(target) ?? new Map<string, ItemRow>();
    const have = held.filter((d) => d.target === target);
    if (!can(target.startsWith("order:") ? CAP_ORDER_ENV : CAP_PROJECT_SETTINGS)) continue;
    const ids = new Set([...wanted.values()].map((row) => row.itemId));
    const send = [...wanted.values()].filter((row) => {
      const d = have.find((x) => x.itemId === row.itemId);
      return !d || d.version !== row.version || d.error !== null;
    });
    const gone = have.filter((d) => !ids.has(d.itemId));
    if (send.length === 0 && gone.length === 0) continue;
    try {
      steps.push(await step(v, box, p.m, target, send, gone, wanted));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.warn(`vault: ${target} on ${p.m} not delivered: ${message}`);
      for (const row of send) {
        await failed(tx, p, row.itemId, target, row.version, null, message.slice(0, 300));
        if (row.meta.sink) await sinkSettled(tx, p.clock, p.service, row, { why: message });
      }
    }
  }
  return steps;
}

/** Asks the node for a step, with no transaction open, and answers how to record what it kept. */
async function deliverStep(p: Pass, s: Step): Promise<(tx: Tx) => Promise<void>> {
  if (s.kind === "project") {
    const out = await call(p, { op: "project_env", projectId: s.projectId, set: s.set, remove: s.remove });
    if (out.kind !== "project_env") throw ExecutorError.failed(p.m, "project", "the node sent no answer to project_env");
    return async (tx) => {
      const there = await stillThere(tx, p, s.send);
      for (const d of s.gone) await forget(tx, d.itemId, p.m, d.target);
      for (const row of s.send) await record(tx, p, kept(there, row), s.target, row.version, s.prints.get(row.itemId) ?? null, null);
      await sent(tx, p, s.projectId, undefined, s.send, s.gone.length);
    };
  }
  // What the node answered it kept, on the step for an order: a later ask that fails leaves these known (`pass`).
  const prints = s.kind === "order" ? s.answered : new Map<string, string>();
  for (const row of s.send) {
    const out = await ask(p, s.asks.get(row.itemId) as Record<string, unknown>);
    if (out.fingerprint === undefined) throw new Error(out.error ?? "the node kept nothing");
    prints.set(row.itemId, out.fingerprint);
  }
  if (s.kind === "sink") {
    return async (tx) => {
      for (const row of s.send) {
        await record(tx, p, row.itemId, s.target, row.version, prints.get(row.itemId) as string, null);
        await sinkSettled(tx, p.clock, p.service, row, { fingerprint: prints.get(row.itemId) as string });
      }
      // A sink's file stays where it was written: the node has no call to remove one.
      for (const d of s.gone) await forget(tx, d.itemId, p.m, d.target);
    };
  }
  for (const drop of s.drops) await call(p, { op: "order_env_drop", projectId: s.projectId, orderId: s.order, ...drop });
  return async (tx) => {
    const r: ProjectRef = { machineId: p.m, projectId: s.projectId };
    // The order's rows first, then the items: the order a delete of the bot takes them in (src/projects/erase.ts).
    for (const drop of s.drops) await orderEnvForget(tx, r, s.order, drop.name);
    for (const row of s.send) {
      await orderEnvSave(tx, r, s.order, { name: row.envName as string, fingerprint: prints.get(row.itemId) as string, bytes: row.meta.bytes ?? 0, requestId: row.itemId, updatedAt: isoMs(p.clock.now()) });
    }
    const there = await stillThere(tx, p, s.send);
    for (const d of s.gone) await forget(tx, d.itemId, p.m, d.target);
    for (const row of s.send) await record(tx, p, kept(there, row), s.target, row.version, prints.get(row.itemId) as string, null);
    await sent(tx, p, s.projectId, s.order, s.send, s.gone.length);
  };
}

/**
 * Brings machine `m` up to date, once its lease is the pass's: sends each target what it misses or holds older, takes
 * back what went, each target recorded as it ends. A target that fails is recorded with why (never a value) and sent
 * again by the next pass; the others still go, unless the node itself is away. False, with nothing done, while
 * another pass has the machine: `busy` then runs in the transaction that found it so.
 */
async function pass(run: Omit<Run, "tx">, m: string, waitSec: number, busy: (tx: Tx) => Promise<void>, only?: string[]): Promise<boolean> {
  const lease = only ? checkoutPrefix(m) + only[0] : passLease(m);
  const p: Pass = { service: run.service, team: run.team, clock: run.clock, m, lease, claim: crypto.randomUUID(), waitSec };
  const steps = await run.service.db.transaction(run.team, async (tx) => {
    if (!(await claimPass(tx, p))) {
      await busy(tx);
      return undefined;
    }
    const steps = await plan(tx, p, only);
    if (steps.length === 0) await releaseLease(tx, lease, p.claim);
    return steps;
  });
  if (steps === undefined) return false;
  if (steps.length === 0) return true;
  try {
    for (const s of steps) {
      let done: (tx: Tx) => Promise<void>;
      try {
        done = await deliverStep(p, s);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`vault: ${s.target} on ${m} not delivered: ${message}`);
        const nothingThere = s.kind !== "sink" && noProject(e, s.projectId);
        const mine = await settle(p, async (tx) => {
          // One deleted with its bot while the node was asked is recorded under its name, as where the node answered.
          const there = s.kind === "sink" ? undefined : await stillThere(tx, p, s.send);
          for (const row of s.send) {
            const id = there ? kept(there, row) : row.itemId;
            const answered = s.kind === "order" ? s.answered.get(row.itemId) : undefined;
            // What the node answered it kept is what it holds; else what was on record or, for an order, what was sent.
            if (answered !== undefined) await record(tx, p, id, s.target, row.version, answered, message.slice(0, 300));
            else await failed(tx, p, id, s.target, row.version, s.kind === "order" ? (s.prints.get(row.itemId) ?? null) : null, message.slice(0, 300));
            // The node's own reason reaches the lead that asked for it, retried by the next pass.
            if (s.kind === "sink") await sinkSettled(tx, p.clock, p.service, row, { why: message });
          }
          // A node with no such bot holds nothing of it to take back: what it was given is forgotten, or every later
          // pass would ask again for a deleted bot, and be refused.
          if (nothingThere) for (const d of s.gone) await forget(tx, d.itemId, p.m, d.target);
        });
        // Away or silent: what's left of the pass would only wait for it again.
        if (!mine || away(e)) break;
        continue;
      }
      if (!(await settle(p, done))) break;
    }
  } finally {
    await run.service.db.transaction(run.team, (tx) => releaseLease(tx, lease, p.claim)).catch((e) => console.warn(`vault: ${m}'s pass lease not released: ${failure(e)}`));
  }
  return true;
}

/** `vault.deliver`: a pass over the job's machine, or the same job again in a moment while another runs. */
export const deliver = outsideJob(async (run, job) => {
  const { machineId } = job.data as { machineId: string };
  if (await pass(run, machineId, ANSWER_WAIT_SEC, (tx) => addJob(tx, DELIVER_JOB, { machineId }, BUSY_SECONDS).then(() => {}))) await serversToo(run, machineId);
});

/** On `hosted`, after its variables: its guests' MCP servers' keys, and back what no guest's agent needs any more. */
async function serversToo(run: Omit<Run, "tx">, m: string): Promise<void> {
  if (m !== RUNNER_ID) return;
  try {
    await toHosted(run.service, run.team);
  } catch (e) {
    console.warn(`vault: MCP servers' keys on ${m} not brought up to date: ${failure(e)}`);
  }
}

/**
 * A pass now, giving the node `waitSec` to answer each ask, in short transactions of its own: what a launch does
 * before it starts a session (./launch.ts). False, with nothing done, while another pass has the machine.
 * It runs as the job's passes do, not as the bot that launches: a variable shared with it by a limited bot would look
 * gone, and the record of what the machine holds with it.
 */
export const reconcileNow = (run: Omit<Run, "tx">, checkout: ProjectRef, waitSec: number, order?: string): Promise<boolean> =>
  viewing(bySystem("a computer holds the variables of every bot shared with one on it"), () => passNow(run, checkout, waitSec, order));

async function passNow(run: Omit<Run, "tx">, checkout: ProjectRef, waitSec: number, order?: string): Promise<boolean> {
  const { machineId: m, projectId } = checkout;
  const only = m === RUNNER_ID ? undefined : [projectTarget(projectId)];
  if (order !== undefined) only?.push(orderTarget(projectId, order));
  const deadline = performance.now() + 2 * waitSec * 1000;
  for (let delay = 50; ; delay = Math.min(1000, delay * 2)) {
    if (await pass(run, m, waitSec, async () => {}, only)) {
      await serversToo(run, m);
      return true;
    }
    if (!only || performance.now() >= deadline) return false;
    await Bun.sleep(delay);
  }
}

/** Queues a pass over each machine, once the caller's transaction is in. */
export async function reconcileSoon(tx: Tx, machines: Iterable<string>): Promise<void> {
  for (const machineId of new Set(machines)) await addJob(tx, DELIVER_JOB, { machineId });
}

/** Every machine of the team, and any that still holds a delivery. */
export async function reconcileAll(tx: Tx): Promise<void> {
  const holding = await tx<{ machine_id: string }[]>`select distinct machine_id from vault_deliveries`;
  await reconcileSoon(tx, [...(await machineIds(tx)), ...holding.map((x) => x.machine_id)]);
}

/**
 * Tells the variable's machines what changed: its own, its sink's and those of the bots it is shared with (every
 * machine for all bots). An offline one catches up when it links. A change of who uses it passes the row as it was
 * too, so the bots it no longer reaches lose it.
 */
export const redeliver = (tx: Tx, ...rows: Changed[]): Promise<void> => forEveryBot(tx, "a changed variable goes wherever a bot that uses it runs", () => tellMachines(tx, rows));

type Changed = Pick<ItemRow, "kind" | "machineId" | "meta">;

async function tellMachines(tx: Tx, rows: Changed[]): Promise<void> {
  const env = rows.filter((row) => row.kind === "env");
  if (env.length === 0) return;
  if (env.some((row) => usedByOf(row.meta) === "all")) return await reconcileAll(tx);
  const machines = env.flatMap((row) => {
    const usedBy = usedByOf(row.meta);
    return [row.machineId, row.meta.sink?.machineId, ...(usedBy === "all" ? [] : usedBy.map((r) => r.machineId))].filter((m): m is string => m !== undefined);
  });
  // Bots with agents on fleetd's computers or leads running on another machine get a pass there too.
  const away = machines.some((m) => m !== RUNNER_ID) ? await guests(tx) : new Map<string, Set<string>>();
  const leadMachines =
    machines.length === 0
      ? []
      : (
          await tx<{ thread_machine: string }[]>`
            select distinct thread_machine from leads where thread_machine is not null and machine_id = any(${tx.array(machines, "text")})`
        ).map((r) => r.thread_machine);
  await reconcileSoon(tx, [...machines, ...leadMachines, ...(machines.some((m) => away.has(m)) ? [RUNNER_ID] : [])]);
}

type Gone = { item_id: string; env_name: string | null };

/**
 * What machines hold of the variables just deleted, `gone`: what another bot's file or order holds of one stays on
 * record under the variable's name (GONE), its item being gone, until that machine's pass takes it back there; each
 * machine with such a record gets a pass. `own` says which deliveries were the deleted side's: those go with the rows.
 */
async function takenBack(tx: Tx, gone: Gone[], own: Sql): Promise<void> {
  const goneJson = JSON.stringify(gone);
  const holding = await tx<{ machine_id: string }[]>`
    with held as (
      select ${GONE} || g.env_name as item_id, d.machine_id, d.target, d.version, d.fingerprint, d.at_ms
      from vault_deliveries d join jsonb_to_recordset(${goneJson}::text::jsonb) as g(item_id text, env_name text) on g.item_id = d.item_id
      where g.env_name is not null and (starts_with(d.target, 'project:') or starts_with(d.target, 'order:')) and not (${own})
    ), kept as (
      insert into vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error)
      select item_id, machine_id, target, version, fingerprint, at_ms, null from held on conflict do nothing
    )
    select distinct machine_id from held`;
  await tx`delete from vault_deliveries where item_id in (select g.item_id from jsonb_to_recordset(${goneJson}::text::jsonb) as g(item_id text))`;
  await reconcileSoon(tx, holding.map((x) => x.machine_id));
}

/**
 * A deleted bot's variables and its orders', the trash too, go with it: a variable belongs to one bot. What its own
 * files held goes with the rows, as its node has no such bot now. What another bot's file or order holds of one, shared
 * with it or reaching it through a repo they both hold, is taken back by that machine's pass (`takenBack`). The rows go
 * first: a pass recording what it sent of one holds it meanwhile (`stillThere`), so this waits for that record and
 * reads it.
 */
export async function botGone(tx: Tx, r: ProjectRef): Promise<void> {
  const [m, p] = [r.machineId, r.projectId];
  const gone = await tx<Gone[]>`delete from vault_items where machine_id = ${m} and project_id = ${p} returning item_id, env_name`;
  await takenBack(tx, gone, tx`d.machine_id = ${m} and (d.target = ${projectTarget(p)} or starts_with(d.target, ${orderTarget(p, "")}))`);
}

/**
 * The variables a removed machine still has go with it, as a deleted bot's do: what bots on other machines hold of one
 * is taken back by those machines' passes. What the machine itself held stays on its disk: its node is asked nothing more.
 */
export async function machineGone(tx: Tx, m: string): Promise<void> {
  const gone = await tx<Gone[]>`delete from vault_items where machine_id = ${m} returning item_id, env_name`;
  await takenBack(tx, gone, tx`d.machine_id = ${m}`);
}

/** What decides the variables of bot `r`'s sessions: those a limited bot shares with it too, which it holds like any other. */
const worldOf = (tx: Tx, r: ProjectRef): Promise<World> =>
  forEveryBot(tx, "a bot holds the variables shared with it, whoever's they are", async () => world(tx, await homeOf(tx, r)));

/** The variables a session of `r` gets from its project's file and, for a session of the open order `order`, its order's. */
export async function variablesOf(tx: Tx, r: ProjectRef, order: string | undefined): Promise<{ project: ItemRow[]; order: ItemRow[] }> {
  const w = await worldOf(tx, r);
  const o = order === undefined ? undefined : w.open.find((x) => x.workstreamId === order && botsIn(w, r.projectId).has(x.projectRef.projectId));
  return { project: [...projectSet(w, r.projectId).values()], order: o ? [...orderSet(w, r.projectId, o).values()] : [] };
}

/**
 * The variables of bot `r` that a session of it (of the open order `order`) doesn't start with, kept for the orders
 * that name them: their names (the hub's `notNamed`).
 */
export async function notNamedOf(tx: Tx, r: ProjectRef, order: string | undefined): Promise<string[]> {
  const w = await worldOf(tx, r);
  const o = order === undefined ? undefined : w.open.find((x) => x.workstreamId === order && botsIn(w, r.projectId).has(x.projectRef.projectId));
  const held = o ? orderSet(w, r.projectId, o) : new Map<string, ItemRow>();
  return [...reaching(w, r.projectId).values()].filter((row) => namedOnly(row) && !held.has(row.envName ?? "")).map((row) => row.envName ?? "").sort();
}

/**
 * The variables that reach bot `r` by name, before its order's: what wins each name there (the Vault's `shadowedBy`),
 * those kept for the orders that name them among them, and those a limited bot shares with it.
 */
export const reachingOf = (tx: Tx, r: ProjectRef): Promise<Map<string, ItemRow>> =>
  forEveryBot(tx, "a bot holds the variables shared with it, whoever's they are", () => reachingHere(tx, r));

/**
 * `reachingOf` among the variables the asker sees.
 * Only what the asker sees: for a list shown to them, which never names a limited bot's.
 */
export async function reachingHere(tx: Tx, r: ProjectRef): Promise<Map<string, ItemRow>> {
  // Only needs this bot's repo holders on its machine and project-scoped env vars reaching that machine — never open orders or other bots' checkouts.
  const [holderRows, vars] = await together(
    tx<{ project_id: string }[]>`
      select distinct project_id from repos
      where machine_id = ${r.machineId}
        and checkout_machine_id = ${r.machineId}
        and checkout_project_id = ${r.projectId}
        and project_id <> ${r.projectId}
      order by project_id`,
    select(tx, `kind = 'env' and scope = 'project' and (machine_id = $1 or ${SHARED_TO})`, [r.machineId]),
  );
  const holders = holderRows.map((x) => x.project_id);
  const own = (projectId: string) => vars.filter((x) => x.machineId === r.machineId && x.projectId === projectId && !x.meta.sink);
  const sharedTo = (p: string) => sharedLayer(vars, { machineId: r.machineId, projectId: p });
  return layered(own(r.projectId), ...holders.map((h) => own(h)), sharedTo(r.projectId), ...holders.map(sharedTo));
}
