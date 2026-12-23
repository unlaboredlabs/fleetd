// The endpoints a person added and their models (`ai_connections`, `ai_connection_models`). The key is never here: only
// that there is one, and which machines hold it.
import type { Database } from "bun:sqlite";
import type { AiConnectionKind, AiConnectionPrice, AiConnectionProblem, AiModel, ClaudeSealedOn, Effort, PersonRef } from "../../shared/contracts.ts";
import { companyConnection, connectionCompany, connectionModel, connectionModelName, type KeyHeader, type ListedModel } from "../../shared/connections.ts";
import { type ConnectionModelRow, type ConnectionRow, modelNameOf, pickable } from "./rules.ts";

/** An endpoint with where its key is. */
export type Connection = ConnectionRow & { sealedOn: ClaudeSealedOn[]; updatedAt: string };

type Raw = {
  id: string; name: string; address: string; kinds: string; key_header: string; has_key: number; sealed_on: string;
  tested_at: string; updated_at: string;
  problem_kind: string | null; problem_text: string | null; problem_since: string | null; problem_until: string | null;
};
type RawModel = { id: string; facts: string; typed: number; gone: number; enabled: number; context: number | null; efforts: string | null };

const MODEL = "id, facts, typed, gone, enabled, context, efforts";

const modelOf = (r: RawModel): ConnectionModelRow => ({
  id: r.id,
  facts: JSON.parse(r.facts) as ListedModel,
  typed: r.typed === 1,
  gone: r.gone === 1,
  enabled: r.enabled === 1,
  ...(r.context === null ? {} : { context: r.context }),
  ...(r.efforts === null ? {} : { efforts: JSON.parse(r.efforts) as Effort[] }),
});

/** The name of the endpoint `company` (`@k3f9x2ab`) or its usage key (`@k3f9x2ab:local`) is; undefined for any other. */
export function endpointName(db: Database, company: string | undefined): string | undefined {
  const id = company === undefined ? undefined : companyConnection(company.replace(/:local$/u, ""));
  return id === undefined ? undefined : (new ConnectionStore(db).get(id)?.name ?? "a removed endpoint");
}

export class ConnectionStore {
  constructor(private readonly db: Database) {}

  /** What Usage calls `model` and prices it at; undefined when it is no added endpoint's, or its endpoint was removed. */
  usageOf(model: string): { company: string; companyName: string; modelName: string; price?: AiConnectionPrice } | undefined {
    const on = connectionModel(model);
    const c = on && this.get(on.connectionId);
    if (!on || !c) return undefined;
    const m = this.model(c.id, on.model);
    const price = m?.facts.price;
    return { company: connectionCompany(c.id), companyName: c.name, modelName: m ? modelNameOf(m) : on.model, ...(price === undefined ? {} : { price }) };
  }

  /** `sealedOn` without machines removed since. */
  private read(r: Raw): Connection {
    const machines = new Set(this.db.query<{ machine_id: string }, []>("SELECT machine_id FROM machines").all().map((m) => m.machine_id));
    return {
      id: r.id,
      name: r.name,
      address: r.address,
      kinds: JSON.parse(r.kinds) as AiConnectionKind[],
      keyHeader: r.key_header === "x-api-key" ? "x-api-key" : "bearer",
      hasKey: r.has_key === 1,
      sealedOn: (JSON.parse(r.sealed_on) as ClaudeSealedOn[]).filter((s) => machines.has(s.machineId)),
      testedAt: r.tested_at,
      updatedAt: r.updated_at,
      ...(r.problem_kind === null
        ? {}
        : { problem: { kind: r.problem_kind, text: r.problem_text ?? "", since: r.problem_since ?? r.updated_at, ...(r.problem_until === null ? {} : { until: r.problem_until }) } }),
    };
  }

  /** Every endpoint, by name. */
  all(): Connection[] {
    return this.db.query<Raw, []>("SELECT * FROM ai_connections ORDER BY name COLLATE NOCASE, id").all().map((r) => this.read(r));
  }

  get(id: string): Connection | undefined {
    const row = this.db.query<Raw, [string]>("SELECT * FROM ai_connections WHERE id = ?").get(id);
    return row === null ? undefined : this.read(row);
  }

  put(c: Omit<Connection, "problem">, by: PersonRef): void {
    this.db
      .query(
        `INSERT INTO ai_connections (id, name, address, kinds, key_header, has_key, sealed_on, tested_at, created_at, updated_at, updated_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10)
         ON CONFLICT (id) DO UPDATE SET name = ?2, address = ?3, kinds = ?4, key_header = ?5, has_key = ?6, sealed_on = ?7, tested_at = ?8, updated_at = ?9, updated_by = ?10`,
      )
      .run(c.id, c.name, c.address, JSON.stringify(c.kinds), c.keyHeader, c.hasKey ? 1 : 0, JSON.stringify(c.sealedOn), c.testedAt, c.updatedAt, JSON.stringify(by));
  }

  /** Where the key is, as a machine that joined gets it. */
  putSealedOn(id: string, on: ClaudeSealedOn[]): void {
    this.db.query("UPDATE ai_connections SET sealed_on = ? WHERE id = ?").run(JSON.stringify(on), id);
  }

  /** What is wrong with it now, or nothing. */
  putProblem(id: string, p: AiConnectionProblem | undefined): void {
    this.db
      .query("UPDATE ai_connections SET problem_kind = ?, problem_text = ?, problem_since = ?, problem_until = ? WHERE id = ?")
      .run(p?.kind ?? null, p?.text ?? null, p?.since ?? null, p?.until ?? null, id);
  }

  remove(id: string): void {
    this.db.query("DELETE FROM ai_connection_models WHERE connection_id = ?").run(id);
    this.db.query("DELETE FROM ai_connections WHERE id = ?").run(id);
  }

  /** All its models: those on first, then as the endpoint lists them. */
  models(id: string): ConnectionModelRow[] {
    return this.db.query<RawModel, [string]>(`SELECT ${MODEL} FROM ai_connection_models WHERE connection_id = ? ORDER BY enabled DESC, rowid`).all(id).map(modelOf);
  }

  /** The ones its card shows: on, typed or changed by a person. */
  kept(id: string): ConnectionModelRow[] {
    return this.db
      .query<RawModel, [string]>(
        `SELECT ${MODEL} FROM ai_connection_models WHERE connection_id = ? AND (enabled = 1 OR typed = 1 OR gone = 1 OR context IS NOT NULL OR efforts IS NOT NULL) ORDER BY enabled DESC, rowid`,
      )
      .all(id)
      .map(modelOf);
  }

  /** How many the endpoint lists. */
  listed(id: string): number {
    return this.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM ai_connection_models WHERE connection_id = ? AND typed = 0 AND gone = 0").get(id)!.n;
  }

  model(id: string, model: string): ConnectionModelRow | undefined {
    const row = this.db.query<RawModel, [string, string]>(`SELECT ${MODEL} FROM ai_connection_models WHERE connection_id = ? AND id = ?`).get(id, model);
    return row === null ? undefined : modelOf(row);
  }

  /** Its models as `rows` has them, and no others. */
  putModels(id: string, rows: readonly ConnectionModelRow[], at: string): void {
    this.db.query("DELETE FROM ai_connection_models WHERE connection_id = ?").run(id);
    for (const r of rows) this.putModel(id, r, at);
  }

  putModel(id: string, r: ConnectionModelRow, at: string): void {
    this.db
      .query(
        `INSERT INTO ai_connection_models (connection_id, id, facts, typed, gone, enabled, context, efforts, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (connection_id, id) DO UPDATE SET facts = excluded.facts, typed = excluded.typed, gone = excluded.gone, enabled = excluded.enabled,
           context = excluded.context, efforts = excluded.efforts, updated_at = excluded.updated_at`,
      )
      .run(id, r.id, JSON.stringify(r.facts), r.typed ? 1 : 0, r.gone ? 1 : 0, r.enabled ? 1 : 0, r.context ?? null, r.efforts === undefined ? null : JSON.stringify(r.efforts), at);
  }

  removeModel(id: string, model: string): void {
    this.db.query("DELETE FROM ai_connection_models WHERE connection_id = ? AND id = ?").run(id, model);
  }

  /** The endpoint and the model a pick or a profile names; undefined when either is gone. */
  named(name: string): { connection: Connection; model: ConnectionModelRow } | undefined {
    const on = connectionModel(name);
    const connection = on === undefined ? undefined : this.get(on.connectionId);
    const model = on === undefined || connection === undefined ? undefined : this.model(on.connectionId, on.model);
    return connection === undefined || model === undefined ? undefined : { connection, model };
  }

  /** Whether a pick's model is still there: one on a built-in provider always is. */
  has(name: string): boolean {
    const on = connectionModel(name);
    return on === undefined || this.db.query("SELECT 1 FROM ai_connection_models WHERE connection_id = ? AND id = ?").get(on.connectionId, on.model) !== null;
  }

  /** The models switched on, for the pickers, a spawn, the lead's Models list and Auto: by endpoint, then in its list's
   * order. `refused`: what a run said of a model, by its name. */
  on(refused: ReadonlyMap<string, string> = new Map()): AiModel[] {
    return this.db
      .query<RawModel & { cid: string; cname: string }, []>(
        `SELECT c.id AS cid, c.name AS cname, m.id, m.facts, m.typed, m.gone, m.enabled, m.context, m.efforts
         FROM ai_connection_models m JOIN ai_connections c ON c.id = m.connection_id WHERE m.enabled = 1 ORDER BY c.name COLLATE NOCASE, c.id, m.rowid`,
      )
      .all()
      .map((r) => pickable({ id: r.cid, name: r.cname }, modelOf(r), refused.get(connectionModelName(r.cid, r.id))));
  }
}
