// Deleting a bot and the tables that name one (project_lead/erase.ts, store/hub_store.ts): every table with a
// `machine_id` and a `project_id` is one the delete clears or one it keeps, named with why, and a row of the bot in
// each goes or stays as its list says, while another bot on the machine and the bot of that id on another machine keep
// every row.
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { BOT_KEEPS, ERASED, eraseIn } from "../src/hub/project_lead/erase.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { FORGOTTEN, HubStore } from "../src/hub/store/hub_store.ts";

/** What the store drops with the bot beside FORGOTTEN: its repos, by a statement of their own (`repos.removeProject`). */
const WITH_THE_BOT = ["repos"];
const CLEARED = new Set<string>([...ERASED, ...FORGOTTEN, ...WITH_THE_BOT]);
const KEPT = new Set<string>(BOT_KEEPS);

type Column = { name: string; type: string; nullable: boolean };

/** Every table with a `machine_id` and a `project_id`, with its columns. */
function botTables(c: Database): [string, Column[]][] {
  const out: [string, Column[]][] = [];
  for (const { name } of c.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()) {
    const columns = c
      .query<{ name: string; type: string; nullable: number }, []>(`SELECT name, type, "notnull" = 0 AND pk = 0 AS nullable FROM pragma_table_info('${name}')`)
      .all()
      .map((r) => ({ name: r.name, type: r.type, nullable: Boolean(r.nullable) }));
    if (columns.some((x) => x.name === "machine_id") && columns.some((x) => x.name === "project_id")) out.push([name, columns]);
  }
  return out;
}

/** One row of bot `m`/`p` in each table, its order W`n` and its session `t-<m>-<p>`. */
function seed(c: Database, tables: [string, Column[]][], m: string, p: string, n: number): void {
  for (const [table, columns] of tables) {
    if (table === "vault_items") {
      c.run(
        `INSERT INTO vault_items (item_id, kind, scope, machine_id, project_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by)
         VALUES (?, 'env', 'project', ?, ?, 'TOKEN', 'TOKEN', '{}', x'00', 'k1', 1, 0, 'p_aaaaaaaa', 0, 'p_aaaaaaaa')`,
        [`V${n}`, m, p],
      );
      continue;
    }
    const values = columns.map(({ name, type, nullable }) => {
      if (name === "project_id") return `'${p}'`;
      if (name === "machine_id") return `'${m}'`;
      if (name === "thread_id" || name === "origin_thread") return `'t-${m}-${p}'`;
      if (name === "workstream_id") return `'W${n}'`;
      if (nullable) return "NULL";
      if (name === "kind" && type.includes("TEXT")) return "'plain'";
      if (table === "ai_picks" && name === "part") return "'agents'";
      if (table === "model_free_jobs" && name === "state") return "'running'";
      if (["data", "items", "refs", "projects", "workstreams"].includes(name)) return "'{}'";
      if (type.includes("INT") || type.includes("REAL")) return String(n);
      return `'${m}-${p}-${name}'`;
    });
    c.run(`INSERT INTO ${table} (${columns.map((x) => x.name).join(", ")}) VALUES (${values.join(", ")})`);
  }
}

const rows = (c: Database, table: string, m: string, p: string) =>
  c.query<{ n: number }, [string, string]>(`SELECT count(*) AS n FROM ${table} WHERE machine_id = ? AND project_id = ?`).get(m, p)!.n;

test("every table with a machine and a bot column is one a delete clears or one it keeps, named with why", () => {
  const tables = botTables(HubDb.memory().conn).map(([table]) => table);
  expect(tables.length).toBeGreaterThan(60);
  expect(tables.filter((table) => !CLEARED.has(table) && !KEPT.has(table))).toEqual([]);
  expect(tables.filter((table) => CLEARED.has(table) && KEPT.has(table))).toEqual([]);
  // A list names no table that isn't there, nor one that names no bot.
  expect([...KEPT].filter((table) => !tables.includes(table))).toEqual([]);
});

for (const how of ["its node removed it", "its machine no longer has it"]) {
  test(`a deleted bot's row goes from each table the delete clears and stays in each it keeps, and no other bot loses one (${how})`, () => {
    const db = HubDb.memory();
    const store = new HubStore(db);
    const tables = botTables(db.conn);
    seed(db.conn, tables, "devbox", "p1", 1);
    seed(db.conn, tables, "devbox", "p2", 2);
    seed(db.conn, tables, "worker", "p1", 3);
    const names = tables.map(([table]) => table);
    for (const [m, p] of [["devbox", "p1"], ["devbox", "p2"], ["worker", "p1"]] as const) {
      expect(names.filter((table) => rows(db.conn, table, m, p) !== 1)).toEqual([]);
    }

    const r = { machineId: "devbox", projectId: "p1" };
    if (how === "its node removed it") {
      store.projectRemove(r);
      eraseIn(db, "", r);
    } else {
      eraseIn(db, "", r);
      store.machineProjectForget(r);
    }

    // The hour digests are built again from the spans that stay. Where the hub no longer has the bot's machine, its
    // trains go with the machine's rows (`machineProjectForget`).
    const gone = how === "its node removed it" ? ["time_digests"] : ["time_digests", "trains", "train_watches"];
    expect(names.filter((table) => rows(db.conn, table, "devbox", "p1") > 0).sort()).toEqual([...KEPT].filter((table) => !gone.includes(table)).sort());
    const others = names.filter((table) => table !== "time_digests");
    expect(others.filter((table) => rows(db.conn, table, "devbox", "p2") !== 1)).toEqual([]);
    expect(others.filter((table) => rows(db.conn, table, "worker", "p1") !== 1)).toEqual([]);
  });
}
