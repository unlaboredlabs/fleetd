// Environment variables from the vault to the nodes (vault-design §4.4). The vault is the source of truth; the hub
// works out each project's and each order's variables and writes them through today's node operations, sealed to that
// machine per delivery, so the node's spawn, masking and the Rust node stay as they are:
// - a project's file (`project_env`): its project variables, then the variables of every project whose repo checkout
//   it is (W79);
// - an order's file (`secret_deliver` to `order:<machine>:<W>`): its order variables, at the order's bot and at each
//   checkout of that bot's repos, where its agents in that repo read them; and the bot's variables kept for the orders
//   that name them (share.ts), which are in no project's file;
// - a `request_secret` env:/file: sink: the item's value, written where the sink says.
// `vault_deliveries` records which version each machine holds. `reconcile` sends what's missing or older and takes back
// what went, on each change and each time a node links, so setting a variable no longer needs its machine online.
//
// For one release the hub also keeps the `project_env` and `order_env` rows (plain values, secret fingerprints) as
// before, so a rolled-back Rust hub reads them.
import type { EnvVarName, EnvVarSet, ProjectRef } from "../../shared/contracts.ts";
import { seal } from "../../shared/sealed_box.ts";
import { CAP_ORDER_ENV, CAP_PROJECT_SETTINGS } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { ExecutorError, executors } from "../executor/index.ts";
import { orderEnvDrop, projectEnv } from "../executor/projects.ts";
import { link } from "../link/server.ts";
import { nodeHasNoProject } from "../policy/index.ts";
import { orderEnvStore } from "../projects/order_env.ts";
import { projectSettings } from "../projects/settings.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { fingerprintOf } from "./fields.ts";
import { GONE } from "./gone.ts";
import { type ItemRow, type Vault, vault } from "./index.ts";
import { sinkSettled } from "./sink_delivery.ts";
import { forEveryAgent, layered, namedFor, namedOnly, sharedLayer } from "./share.ts";

/** The node operations a delivery uses; tests give their own. */
export type DeliveryPort = {
  ready(m: string, what: "project" | "order" | "sink"): boolean;
  boxKey(m: string): Uint8Array | undefined;
  projectEnv(m: string, projectId: string, set: EnvVarSet[], remove: EnvVarName[]): Promise<void>;
  deliverSecret(m: string, input: Record<string, unknown>): Promise<{ fingerprint?: string; error?: string }>;
  orderEnvDrop(m: string, projectId: string, orderId: string, name: [string, string]): Promise<void>;
};

export function hubPort(hub: Hub): DeliveryPort {
  return {
    ready: (m, what) => executors(hub).isConnected(m) && link(hub).can(m, what === "order" ? CAP_ORDER_ENV : CAP_PROJECT_SETTINGS),
    boxKey: (m) => {
      const k = store(hub).machineGet(m)?.boxPubKey;
      return k ? new Uint8Array(Buffer.from(k, "base64")) : undefined;
    },
    projectEnv: async (m, p, set, remove) => void (await projectEnv(hub, m, p, set, remove)),
    deliverSecret: (m, input) => approvals(hub).deps.nodes.deliverSecret(m, input),
    orderEnvDrop: (m, p, w, name) => orderEnvDrop(hub, m, p, w, name as [EnvVarName, string]),
  };
}

const port = (hub: Hub) => hub.peek<DeliveryPort>("vault.port") ?? hub.area("vault.port", hubPort);

type Delivery = { itemId: string; target: string; version: number; fingerprint: string | null; error: string | null };

const projectTarget = (projectId: string) => `project:${projectId}`;
const orderTarget = (projectId: string, order: string) => `order:${projectId}/${order}`;


const envOf = (v: Vault, where: string, params: (string | null)[]) => v.store.select(`kind = 'env' AND ${where}`, params);
const projectVars = (v: Vault, r: ProjectRef) => envOf(v, "scope = 'project' AND machine_id = ? AND project_id = ? AND json_extract(meta, '$.sink') IS NULL", [r.machineId, r.projectId]);

/** The projects on `r`'s machine that hold it as a checkout of one of their repos (W79). */
function holdersOf(hub: Hub, r: ProjectRef): ProjectRef[] {
  return hub.db.conn
    .query<{ project_id: string }, [string, string]>(
      `SELECT project_id FROM projects WHERE machine_id = ?1 AND project_id != ?2
         AND project_id IN (SELECT project_id FROM repos WHERE machine_id = ?1 AND checkout_machine_id = ?1 AND checkout_project_id = ?2)
       ORDER BY last_activity_at DESC, rowid`,
    )
    .all(r.machineId, r.projectId)
    .map(({ project_id }) => ({ machineId: r.machineId, projectId: project_id }));
}

/** The project variables some bot shares beyond itself (share.ts): every candidate for a shared layer. */
export const sharedVars = (v: Vault) =>
  envOf(v, "scope = 'project' AND json_extract(meta, '$.sink') IS NULL AND json_extract(meta, '$.usedBy') IS NOT NULL", []);

/**
 * The variables that reach a project by name: its own, then its repo holders', then those shared to it, then those
 * shared to its holders (a bot's agents in its other repos get what is shared to the bot).
 */
export function reaching(hub: Hub, r: ProjectRef, shared: ItemRow[] = sharedVars(vault(hub))): Map<string, ItemRow> {
  return layered(projectVars(vault(hub), r), ...fromOthers(hub, r, shared));
}

/** The layers under a project's own variables: its repo holders', those shared to it, those shared to its holders. */
function fromOthers(hub: Hub, r: ProjectRef, shared: ItemRow[]): ItemRow[][] {
  const v = vault(hub);
  const holders = holdersOf(hub, r);
  return [...holders.map((h) => projectVars(v, h)), sharedLayer(shared, r), ...holders.map((h) => sharedLayer(shared, h))];
}

/** The variables other bots give a project, by name, whatever its own are. */
export function given(hub: Hub, r: ProjectRef): Map<string, ItemRow> {
  return layered(...fromOthers(hub, r, sharedVars(vault(hub))));
}

/** Each project's variables as every session of it gets them: those that reach it, but for the ones kept for named orders. */
export function projectSet(hub: Hub, r: ProjectRef, shared?: ItemRow[]): Map<string, ItemRow> {
  return forEveryAgent(reaching(hub, r, shared));
}

const orderVars = (v: Vault, r: ProjectRef, order: string) =>
  envOf(v, "scope = 'order' AND machine_id = ? AND project_id = ? AND workstream_id = ?", [r.machineId, r.projectId, order]);

/** Whether `order` is an open order of `r` or of a bot `r` is a repo checkout of: the orders whose agents work in `r`. */
function worksIn(hub: Hub, r: ProjectRef, order: string): boolean {
  if (!/^W[1-9][0-9]{0,9}$/.test(order)) return false;
  const w = hub.db.conn
    .query<{ machine_id: string; project_id: string }, [number]>("SELECT machine_id, project_id FROM workstreams WHERE n = ? AND state = 'open'")
    .get(Number(order.slice(1)));
  return w != null && [r, ...holdersOf(hub, r)].some((b) => b.machineId === w.machine_id && b.projectId === w.project_id);
}

/**
 * An order's variables as its sessions in `r` get them: the order's own, whether `r` is its bot or a repo checkout of
 * it, then the variables reaching `r` that are kept for named orders and that this order, while open, names.
 */
export function orderSet(hub: Hub, r: ProjectRef, order: string, winners?: Map<string, ItemRow>): Map<string, ItemRow> {
  const v = vault(hub);
  const named = worksIn(hub, r, order) ? namedFor(winners ?? reaching(hub, r), order) : [];
  return layered(orderVars(v, r, order), ...holdersOf(hub, r).map((h) => orderVars(v, h, order)), named);
}

export class Deliveries {
  private running = new Map<string, Promise<void>>();
  private again = new Set<string>();

  constructor(private readonly hub: Hub) {}

  private rows(m: string): Delivery[] {
    return this.hub.db.conn
      .query<{ item_id: string; target: string; version: number; fingerprint: string | null; error: string | null }, [string]>(
        "SELECT item_id, target, version, fingerprint, error FROM vault_deliveries WHERE machine_id = ?",
      )
      .all(m)
      .map((x) => ({ itemId: x.item_id, target: x.target, version: x.version, fingerprint: x.fingerprint, error: x.error }));
  }

  /** A delivery that failed (no fingerprint) keeps the last one on record: the target still holds that value. */
  private record(itemId: string, m: string, target: string, version: number, fingerprint: string | null, error: string | null): void {
    this.hub.db.conn
      .query(
        `INSERT INTO vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (item_id, machine_id, target) DO UPDATE SET version = excluded.version, fingerprint = COALESCE(excluded.fingerprint, fingerprint),
           at_ms = excluded.at_ms, error = excluded.error`,
      )
      .run(itemId, m, target, version, fingerprint, this.hub.clock.now(), error);
  }

  /**
   * A delivery to an order that failed: the node may hold the value on record or the one it was sent, so the
   * fingerprints of both stay, and the variable is taken back by each (`toOrder`).
   */
  private unsure(itemId: string, m: string, target: string, version: number, sent: string, error: string): void {
    this.hub.db.conn
      .query(
        `INSERT INTO vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (item_id, machine_id, target) DO UPDATE SET version = excluded.version, at_ms = excluded.at_ms, error = excluded.error,
           fingerprint = CASE WHEN fingerprint IS NULL OR instr(' ' || fingerprint || ' ', ' ' || excluded.fingerprint || ' ') > 0
             THEN COALESCE(fingerprint, excluded.fingerprint) ELSE fingerprint || ' ' || excluded.fingerprint END`,
      )
      .run(itemId, m, target, version, sent, this.hub.clock.now(), error);
  }

  /**
   * What a delivery of `row` is recorded under: its item, or the variable's name once the item went with its bot while
   * the node was asked (gone.ts). The machine then gets one more pass, which takes the variable back.
   */
  private kept(row: ItemRow, m: string): string {
    if (vault(this.hub).store.get(row.itemId) !== undefined) return row.itemId;
    this.again.add(m);
    return GONE + row.envName;
  }

  /** The name of the variable a delivery holds: its item's, or the one it is recorded under once the item is gone. */
  private nameOf(d: Delivery): string | undefined {
    return d.itemId.startsWith(GONE) ? d.itemId.slice(GONE.length) : vault(this.hub).store.get(d.itemId)?.envName;
  }

  private forget(itemId: string, m: string, target: string): void {
    this.hub.db.conn.query("DELETE FROM vault_deliveries WHERE item_id = ? AND machine_id = ? AND target = ?").run(itemId, m, target);
  }

  /**
   * Brings machine `m` up to date; one pass at a time per machine. A call meanwhile makes one more pass after it and
   * waits for that too.
   */
  reconcile(m: string): Promise<void> {
    const running = this.running.get(m);
    if (running) {
      this.again.add(m);
      return running;
    }
    const run = (async () => {
      try {
        do {
          this.again.delete(m);
          await this.pass(m);
        } while (this.again.has(m) && !this.hub.shutdown.signal.aborted);
      } finally {
        this.running.delete(m);
      }
    })();
    this.running.set(m, run);
    return run;
  }

  /** Every machine that has a project with variables or holds a delivery. */
  async reconcileAll(): Promise<void> {
    const machines = new Set<string>(
      this.hub.db.conn.query<{ m: string }, []>("SELECT DISTINCT machine_id AS m FROM vault_deliveries").all().map((x) => x.m),
    );
    for (const m of store(this.hub).machinesList()) machines.add(m.machineId);
    for (const m of machines) await this.reconcile(m).catch((e) => console.warn(`vault: variables for ${m} not delivered:`, (e as Error).message));
  }

  private desired(m: string): Map<string, Map<string, ItemRow>> {
    const hub = this.hub;
    const v = vault(hub);
    const out = new Map<string, Map<string, ItemRow>>();
    const openOf = (r: ProjectRef) =>
      hub.db.conn
        .query<{ n: number }, [string, string]>("SELECT n FROM workstreams WHERE machine_id = ? AND project_id = ? AND state = 'open'")
        .all(r.machineId, r.projectId)
        .map((x) => x.n);
    const shared = sharedVars(v);
    const seen = new Set<string>();
    const addBot = (nodeProjectId: string, r: ProjectRef) => {
      if (seen.has(nodeProjectId)) return;
      seen.add(nodeProjectId);
      const winners = reaching(hub, r, shared);
      out.set(projectTarget(nodeProjectId), forEveryAgent(winners));
      // Its own open orders, and those of the bots it is a repo checkout of: their agents there read the order's file
      // under this checkout.
      const open = new Set([r, ...holdersOf(hub, r)].flatMap(openOf));
      for (const n of open) {
        const set = orderSet(hub, r, `W${n}`, winners);
        if (set.size > 0) out.set(orderTarget(nodeProjectId, `W${n}`), set);
      }
    };
    for (const p of store(hub).projectsList(m)) {
      addBot(p.projectId, { machineId: m, projectId: p.projectId });
    }
    // Also deliver variables for bots checked out on `m` after moving from another machine.
    const checkouts = hub.db.conn
      .query<{ bot_machine_id: string; bot_project_id: string; node_project_id: string }, [string]>(
        "SELECT bot_machine_id, bot_project_id, node_project_id FROM project_checkouts WHERE run_machine_id = ?",
      )
      .all(m);
    for (const ck of checkouts) {
      addBot(ck.node_project_id, { machineId: ck.bot_machine_id, projectId: ck.bot_project_id });
    }
    for (const row of envOf(v, "json_extract(meta, '$.sink.machineId') = ?", [m])) {
      out.set(`sink:${row.itemId}`, new Map([[row.envName ?? "", row]]));
    }
    return out;
  }

  private async pass(m: string): Promise<void> {
    const p = port(this.hub);
    const v = vault(this.hub);
    if (v.keys.locked) return;
    const box = p.boxKey(m);
    if (!box) return;
    const desired = this.desired(m);
    const held = this.rows(m);
    const targets = new Set([...desired.keys(), ...held.map((d) => d.target)]);
    for (const target of targets) {
      const want = desired.get(target) ?? new Map<string, ItemRow>();
      const have = held.filter((d) => d.target === target);
      const kind = target.startsWith("project:") ? "project" : target.startsWith("order:") ? "order" : "sink";
      if (!p.ready(m, kind)) continue;
      const wanted = new Set([...want.values()].map((r) => r.itemId));
      const send = [...want.values()].filter((row) => {
        const d = have.find((x) => x.itemId === row.itemId);
        return !d || d.version !== row.version || d.error !== null;
      });
      const gone = have.filter((d) => !wanted.has(d.itemId));
      if (send.length === 0 && gone.length === 0) continue;
      try {
        if (kind === "project") await this.toProject(m, target.slice("project:".length), send, gone, want);
        else if (kind === "order") await this.toOrder(m, target, send, gone, want);
        else await this.toSink(m, target, send, gone);
      } catch (e) {
        console.warn(`vault: ${target} on ${m} not delivered: ${(e as Error).message}`);
        for (const row of send) this.record(kind === "sink" ? row.itemId : this.kept(row, m), m, target, row.version, null, (e as Error).message.slice(0, 300));
        // A node with no such bot holds nothing of it to take back: what it was given is forgotten.
        const projectId = target.slice(target.indexOf(":") + 1).split("/")[0]!;
        if (kind !== "sink" && e instanceof ExecutorError && nodeHasNoProject(e.extra.nodeMessage, projectId)) {
          for (const d of gone) this.forget(d.itemId, m, d.target);
        }
      }
    }
  }

  private value(row: ItemRow): string {
    return vault(this.hub).store.open(row).value ?? "";
  }

  private async toProject(m: string, projectId: string, send: ItemRow[], gone: Delivery[], want: Map<string, ItemRow>): Promise<void> {
    const p = port(this.hub);
    const box = p.boxKey(m)!;
    const set: EnvVarSet[] = [];
    const prints: [ItemRow, string][] = [];
    for (const row of send) {
      const value = this.value(row);
      prints.push([row, fingerprintOf(value)]);
      set.push(
        row.meta.secret
          ? { kind: "secret", name: row.envName!, sealed: Buffer.from(seal(box, Buffer.from(value))).toString("base64") }
          : { kind: "plain", name: row.envName!, value },
      );
    }
    // A name another item now gives is overwritten by it, not removed.
    const remove = gone.map((d) => this.nameOf(d)).filter((n): n is string => n !== undefined && !want.has(n));
    await p.projectEnv(m, projectId, set, [...new Set(remove)]);
    for (const [row, fp] of prints) this.record(this.kept(row, m), m, projectTarget(projectId), row.version, fp, null);
    for (const d of gone) this.forget(d.itemId, m, d.target);
    if (send.length > 0 || gone.length > 0) this.used("deliver", m, projectId, undefined, send, gone.length);
  }

  private async toOrder(m: string, target: string, send: ItemRow[], gone: Delivery[], want: Map<string, ItemRow>): Promise<void> {
    const p = port(this.hub);
    const box = p.boxKey(m)!;
    const [projectId = "", order = ""] = target.slice("order:".length).split("/");
    const r = { machineId: m, projectId };
    for (const row of send) {
      const value = this.value(row);
      const sealed = Buffer.from(seal(box, Buffer.from(value))).toString("base64");
      let out: { fingerprint?: string; error?: string };
      try {
        out = await p.deliverSecret(m, { sink: `order:${m}:${order}`, sealed, secretKey: "vault.env", envName: row.envName, projectId });
        if (out.fingerprint === undefined) throw new Error(out.error ?? "the node kept nothing");
      } catch (e) {
        this.unsure(this.kept(row, m), m, target, row.version, fingerprintOf(value), (e as Error).message.slice(0, 300));
        throw e;
      }
      this.record(this.kept(row, m), m, target, row.version, out.fingerprint, null);
      orderEnvStore.save(this.hub.db.conn, r, order, {
        name: row.envName!,
        fingerprint: out.fingerprint,
        bytes: row.meta.bytes ?? 0,
        requestId: row.itemId,
        updatedAt: isoMs(this.hub.clock.now()),
      });
    }
    for (const d of gone) {
      const name = this.nameOf(d);
      if (name !== undefined && !want.has(name) && d.fingerprint) {
        // By each fingerprint on record: a delivery that failed may have left either value (`unsure`).
        for (const print of d.fingerprint.split(" ")) await p.orderEnvDrop(m, projectId, order, [name, print]);
        orderEnvStore.forgetOne(this.hub.db.conn, r, order, name);
      }
      this.forget(d.itemId, m, d.target);
    }
    if (send.length > 0 || gone.length > 0) this.used("deliver", m, projectId, order, send, gone.length);
  }

  /** Each sink's value to its node, its outcome recorded (a refusal is sent again next pass) and told to its lead. */
  private async toSink(m: string, target: string, send: ItemRow[], gone: Delivery[]): Promise<void> {
    const p = port(this.hub);
    const box = p.boxKey(m)!;
    for (const row of send) {
      const sink = row.meta.sink!;
      const sealed = Buffer.from(seal(box, Buffer.from(this.value(row)))).toString("base64");
      let out: { fingerprint?: string; error?: string };
      try {
        out = await p.deliverSecret(m, {
          sink: `${sink.kind}:${sink.machineId}:${sink.path}`,
          sealed,
          secretKey: sink.secretKey ?? "vault.env",
          ...(sink.envName !== undefined ? { envName: sink.envName } : {}),
        });
      } catch (e) {
        out = { error: `${m} did not answer: ${(e as Error).message}` };
      }
      if (out.fingerprint === undefined) {
        const why = (out.error ?? "the node kept nothing").slice(0, 300);
        console.warn(`vault: ${target} on ${m} not delivered: ${why}`);
        this.record(row.itemId, m, target, row.version, null, why);
        await sinkSettled(this.hub, row, { why });
        continue;
      }
      this.record(row.itemId, m, target, row.version, out.fingerprint, null);
      await sinkSettled(this.hub, row, { fingerprint: out.fingerprint });
    }
    // A sink's file stays where it was written: the node has no call to remove one.
    for (const d of gone) this.forget(d.itemId, m, d.target);
  }

  /** One `deliver` audit row per target and pass: the names sent, never their values. */
  private used(action: "deliver", m: string, projectId: string, order: string | undefined, sent: ItemRow[], removed: number): void {
    const v = vault(this.hub);
    for (const row of sent) {
      v.used({
        atMs: this.hub.clock.now(),
        itemId: row.itemId,
        action,
        outcome: "ok",
        machineId: m,
        projectId,
        ...(order !== undefined ? { workstreamId: order } : {}),
        data: { label: row.label, kind: row.kind, names: [row.envName!], host: m, ...(removed > 0 ? { count: removed } : {}) },
      });
    }
  }
}

export const deliveries = (hub: Hub) => hub.area("vault.deliveries", (h) => new Deliveries(h));

/** Keeps the `project_env` row of a project variable as the Rust hub reads it (one release). */
export function mirrorProjectRow(hub: Hub, row: ItemRow, value: string | undefined, removed: boolean): void {
  if (row.scope !== "project" || row.kind !== "env" || !row.envName || row.meta.sink) return;
  const r = { machineId: row.machineId!, projectId: row.projectId! };
  const at = isoMs(hub.clock.now());
  if (removed) projectSettings(hub).envApply(r, [], [row.envName], at);
  else if (row.meta.secret) projectSettings(hub).envApply(r, [{ name: row.envName, fingerprint: row.meta.fingerprint ?? "", bytes: row.meta.bytes ?? 0 }], [], at);
  else projectSettings(hub).envApply(r, [{ name: row.envName, value: value ?? "", bytes: row.meta.bytes ?? 0 }], [], at);
}

/** The vault variables a session of `r` (order `order`) starts with, by name: the order's over the project's. */
export function envRows(hub: Hub, r: ProjectRef, order: string | undefined): ItemRow[] {
  const all = new Map(projectSet(hub, r));
  if (order !== undefined) for (const [n, row] of orderSet(hub, r, order)) all.set(n, row);
  return [...all.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);
}

/** The variables reaching `r` that a session of it (order `order`) doesn't start with, kept for orders that name them: their names. */
export function notNamed(hub: Hub, r: ProjectRef, order: string | undefined): string[] {
  const winners = reaching(hub, r);
  const held = order === undefined ? new Map<string, ItemRow>() : orderSet(hub, r, order, winners);
  return [...winners.values()].filter((row) => namedOnly(row) && !held.has(row.envName!)).map((row) => row.envName!).sort();
}
