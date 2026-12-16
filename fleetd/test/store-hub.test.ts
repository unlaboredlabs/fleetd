// The hub store (its machine tests; hub/projects/icon_tests.rs's derived icon).
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { HubDb } from "../src/hub/store/db.ts";
import { HubStore, MACHINE_KEEPS, MACHINE_TABLES } from "../src/hub/store/hub_store.ts";

type Column = { name: string; type: string; nullable: boolean };

const MACHINE_COLUMNS = ["machine_id", "checkout_machine_id", "from_machine_id", "to_machine_id", "origin_machine"];

/** Every table that names a machine, with its columns. */
function machineTables(c: Database): [string, Column[]][] {
  const tables = c.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  const out: [string, Column[]][] = [];
  for (const { name: t } of tables) {
    const columns = c
      .query<{ name: string; type: string; nullable: number }, []>(
        `SELECT name, type, "notnull" = 0 AND pk = 0 AS nullable FROM pragma_table_info('${t}')`,
      )
      .all()
      .map((r) => ({ name: r.name, type: r.type, nullable: Boolean(r.nullable) }));
    if (columns.some((col) => MACHINE_COLUMNS.includes(col.name))) out.push([t, columns]);
  }
  return out;
}

/** A row of `machine`'s in each of `tables`, under project `p-shared` and thread `t-shared`. */
function seedMachine(c: Database, tables: [string, Column[]][], machine: string, n: number): void {
  for (const [t, columns] of tables) {
    if (t === "vault_items") {
      // Its checks hold each scope to its ids: a project's variable.
      c.run(
        `INSERT INTO vault_items (item_id, kind, scope, machine_id, project_id, env_name, label, meta, sealed, key_id,
           version, created_ms, created_by, updated_ms, updated_by)
         VALUES (?, 'env', 'project', ?, 'p-shared', 'X', 'X', '{}', x'00', 'k1', 1, ?, 's', ?, 's')`,
        [`V-${machine}`, machine, n, n],
      );
      continue;
    }
    const values = columns.map(({ name, type, nullable }) => {
      if (["project_id", "checkout_project_id", "from_project_id", "to_project_id"].includes(name)) return "'p-shared'";
      if (name === "thread_id" || name === "origin_thread") return "'t-shared'";
      if (name.includes("machine")) return `'${machine}'`;
      if (nullable) return "NULL";
      if (name === "kind" && type.includes("TEXT")) return "'plain'";
      if (t === "ai_picks" && name === "part") return "'agents'";
      if (t === "model_free_jobs" && name === "state") return "'running'";
      if (["data", "items", "refs", "projects", "workstreams"].includes(name)) return "'{}'";
      if (type.includes("INT") || type.includes("REAL")) return String(n);
      return `'${machine}-${name}'`;
    });
    c.run(`INSERT INTO ${t} (${columns.map((col) => col.name).join(", ")}) VALUES (${values.join(", ")})`);
  }
}

function machineRows(c: Database, tables: [string, Column[]][], t: string, machine: string): number {
  const columns = tables.find(([name]) => name === t)?.[1] ?? [];
  const column = ["machine_id", "from_machine_id", "origin_machine"].find((col) => columns.some((x) => x.name === col));
  return c.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM ${t} WHERE ${column} = ?`).get(machine)?.n ?? 0;
}

const tableList = (list: readonly string[]) => list as readonly string[];

test("removing a machine forgets its rows and leaves another's with the same bot ids", () => {
  const db = HubDb.memory();
  const store = new HubStore(db);
  const tables = machineTables(db.conn);
  for (const [t, columns] of tables) {
    const byId = columns.some((col) => col.name === "machine_id");
    const ownRule = ["repos", "project_asks", "session_places", "slot_claims", "vault_items"].includes(t);
    expect(tableList(MACHINE_TABLES).includes(t) || tableList(MACHINE_KEEPS).includes(t) || ownRule).toBe(true);
    expect(byId || ownRule).toBe(true);
  }
  seedMachine(db.conn, tables, "devbox", 1);
  seedMachine(db.conn, tables, "worker", 2);

  expect(store.machineRemove("worker")).toBeGreaterThan(0);
  for (const [t] of tables) {
    expect([t, machineRows(db.conn, tables, t, "devbox")]).toEqual([t, 1]);
    expect([t, machineRows(db.conn, tables, t, "worker")]).toEqual([t, tableList(MACHINE_KEEPS).includes(t) ? 1 : 0]);
  }
  // Run again, as over what an older remove left behind, it finds nothing more.
  expect(store.machineRemove("worker")).toBe(0);
});

