// The node's tables on a database in the test's hands, with no thread behind it: what `Storage` takes from NodeStore.
import type { Database } from "bun:sqlite";
import type { Ledger } from "../../src/node/sessions/store.ts";
import { STORAGE_SCHEMA } from "../../src/node/storage_schema.ts";

export function ledgerOn(db: Database): Ledger {
  db.run(STORAGE_SCHEMA);
  return {
    query: db.query.bind(db),
    run: (sql, params = []) => db.query(sql).run(...params),
    transaction: (fn) => db.transaction(fn),
    outputs: async (root) => db.query<{ files: Uint8Array<ArrayBuffer> }, [string]>("SELECT files FROM storage_outputs WHERE root = ?").get(root)?.files,
    keepOutputs: (root, files) => void db.run("INSERT OR REPLACE INTO storage_outputs VALUES (?, ?)", [root, files]),
    shrink: () => {},
  };
}
