import type { Database } from "bun:sqlite";

export const tasksVersion = tableVersion("tasks", ["tasks"]);

/** Zero-trigger DB stamp covering every write on this connection (`total_changes()`) and external connections (`data_version`). */
export function dbStamp(conn: Database): string {
  return conn.query<{ v: string }, []>("SELECT total_changes() || ':' || data_version AS v FROM pragma_data_version").get()!.v;
}

export function tableVersion(name: string, tables: string[], when?: (table: string, op: "INSERT" | "UPDATE" | "DELETE") => string) {
  const installed = new WeakSet<Database>();
  const version = `${name}_version`;
  const triggers = tables.flatMap((table) =>
    (["INSERT", "UPDATE", "DELETE"] as const).map(
      (op) => `CREATE TEMP TRIGGER IF NOT EXISTS ${version}_${table}_${op} AFTER ${op} ON main.${table} ${when?.(table, op) ?? ""}
        BEGIN UPDATE ${version} SET token = random(); END;`,
    ),
  );
  return (conn: Database): string => {
    if (!installed.has(conn)) {
      conn.run(`CREATE TEMP TABLE IF NOT EXISTS ${version} (id INTEGER PRIMARY KEY, token INTEGER NOT NULL);
        INSERT OR IGNORE INTO ${version} VALUES (1, random());
        ${triggers.join("\n")}`);
      if (!conn.inTransaction) installed.add(conn);
    }
    return conn.query<{ signature: string }, []>(`SELECT token || ':' || data_version AS signature FROM temp.${version}, pragma_data_version`).all()[0]!.signature;
  };
}
