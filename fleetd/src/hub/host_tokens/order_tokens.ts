// What the hub keeps of the tokens it handed to orders, never a token itself: when each ends and whether the agents
// hold one that works, per checkout, order and access. GitHub's (github_app/sessions.ts) and GitCafe's and Origin's
// (./index.ts) are tables of their own that differ in one column.
import type { MachineId, ProjectRef, RepoId, WorkstreamId } from "../../shared/contracts.ts";
import type { RepoAccess } from "../../shared/repo_access.ts";
import type { Hub } from "../api/hub.ts";
import * as seams from "../train/seams.ts";

/** An order's delivered token, as every host's table keeps it. */
export type KeptToken = {
  /** The order's project. */
  r: ProjectRef;
  order: WorkstreamId;
  checkout: ProjectRef;
  /** What it may do: a writer's, or one for the order's agents that only read or review. */
  access: RepoAccess;
  repoId?: RepoId;
  expiresMs: number;
  marginMs: number;
  /** The agents hold none that works: none came yet, theirs ended unrenewed, or it was taken back. */
  blocked: boolean;
};

export type At = Pick<KeptToken, "checkout" | "order" | "access">;
/** One token's place: its checkout, order and access. */
export const placeOf = (at: At) => `${seams.refKey(at.checkout)}\u0000${at.order}\u0000${at.access}`;
/** Under `warned`: what the order's lead was last told about its tokens at a checkout, so its two tokens say it once. */
export const toldKey = (at: At) => `${seams.refKey(at.checkout)}\u0000${at.order}\u0000told`;

type Row = {
  machine_id: string;
  project_id: string;
  workstream_id: string;
  checkout_machine_id: string;
  checkout_project_id: string;
  access: RepoAccess;
  repo_id: string | null;
  own: string | null;
  expires_ms: number;
  margin_ms: number;
  blocked: number;
};

type Tables<Own> = {
  /** The table an access's records are rows of. */
  tables: Record<RepoAccess, string>;
  /** The column only these tables have, and its value to and from a record. */
  column: "host" | "person_id";
  toRow(kept: Own): string | null;
  fromRow(value: string | null): Own;
  /** How the log names these tokens, and what it may say of why one failed. */
  name: string;
  why(message: string): string;
  /** What was last logged per checkout, order and trouble. */
  warned(hub: Hub): Map<string, string>;
};

const AT = "workstream_id = ? AND checkout_machine_id = ? AND checkout_project_id = ?";

export class OrderTokens<Own> {
  constructor(private readonly at: Tables<Own>) {}

  /** Logs that `what` failed for the order's token at `at`, once per change of why; undefined: a try that worked. */
  warnOnce(hub: Hub, at: At, what: string, e: string | undefined): void {
    const warned = this.at.warned(hub);
    const key = `${placeOf(at)}\u0000${what}`;
    if (e === undefined) {
      warned.delete(key);
    } else if (warned.get(key) !== e) {
      console.warn(`${this.at.name}: ${what}: ${this.at.why(e)} (order ${at.order})`);
      warned.set(key, e);
    }
  }

  keep(hub: Hub, k: KeptToken & Own): void {
    const { tables, column } = this.at;
    hub.db.conn
      .query(
        `INSERT INTO ${tables[k.access]} (machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id,
           repo_id, ${column}, expires_ms, margin_ms, blocked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workstream_id, checkout_machine_id, checkout_project_id) DO UPDATE SET
           repo_id = excluded.repo_id, ${column} = excluded.${column}, expires_ms = excluded.expires_ms,
           margin_ms = excluded.margin_ms, blocked = excluded.blocked`,
      )
      .run(
        k.r.machineId,
        k.r.projectId,
        k.order,
        k.checkout.machineId,
        k.checkout.projectId,
        k.repoId ?? null,
        this.at.toRow(k),
        k.expiresMs,
        k.marginMs,
        k.blocked ? 1 : 0,
      );
  }

  forget(hub: Hub, at: At): void {
    const prefix = `${placeOf(at)}\u0000`;
    const warned = this.at.warned(hub);
    for (const key of [...warned.keys()]) if (key.startsWith(prefix)) warned.delete(key);
    warned.delete(toldKey(at));
    try {
      hub.db.conn.query(`DELETE FROM ${this.at.tables[at.access]} WHERE ${AT}`).run(at.order, at.checkout.machineId, at.checkout.projectId);
    } catch (error) {
      console.warn(`${this.at.name}: the order's token not forgotten: ${error} (order ${at.order})`);
    }
  }

  /** Every order's delivered token (or only those on `machine`, or of `order` there). */
  kept(hub: Hub, machine?: MachineId, order?: WorkstreamId): (KeptToken & Own)[] {
    const on = [
      ...(machine === undefined ? [] : [["checkout_machine_id = ?", machine]]),
      ...(order === undefined ? [] : [["workstream_id = ?", order]]),
    ];
    const where = on.length ? `WHERE ${on.map(([sql]) => sql).join(" AND ")}` : "";
    const values = on.map(([, value]) => value!);
    // Each order's writer's before its read one.
    return hub.db.conn
      .query<Row, string[]>(
        `${this.#select("write")} ${where} UNION ALL ${this.#select("read")} ${where}
         ORDER BY workstream_id, checkout_machine_id, checkout_project_id, access DESC`,
      )
      .all(...values, ...values)
      .map((row) => this.#kept(row));
  }

  keptAt(hub: Hub, at: At): (KeptToken & Own) | undefined {
    const row = hub.db.conn
      .query<Row, [string, string, string]>(`${this.#select(at.access)} WHERE ${AT}`)
      .get(at.order, at.checkout.machineId, at.checkout.projectId);
    return row ? this.#kept(row) : undefined;
  }

  #select(access: RepoAccess): string {
    return `SELECT machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, repo_id,
      ${this.at.column} AS own, expires_ms, margin_ms, blocked, '${access}' AS access FROM ${this.at.tables[access]}`;
  }

  #kept(row: Row): KeptToken & Own {
    return {
      r: { machineId: row.machine_id, projectId: row.project_id },
      order: row.workstream_id,
      checkout: { machineId: row.checkout_machine_id, projectId: row.checkout_project_id },
      access: row.access,
      ...this.at.fromRow(row.own),
      expiresMs: row.expires_ms,
      marginMs: row.margin_ms,
      blocked: row.blocked !== 0,
      ...(row.repo_id === null ? {} : { repoId: row.repo_id }),
    };
  }
}
