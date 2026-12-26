// The `migrate` command: applies the migrations as the role that owns the tables, never the service's. Migrations
// only add (a table, a nullable or defaulted column, an index), so the instances already running keep working
// while the new ones start; what a release no longer needs is dropped by a later one.
import type { SQL } from "bun";
import type { Migration } from "./area.ts";
import { applyMigrations, type Start } from "./migrate_apply.ts";

export { SERVICE_ROLE, scramVerifier } from "./migrate_apply.ts";

/** `migrations` applied, an empty database starting from `start` when there is one (./migrate_apply.ts). */
export const migrate = (url: string, serviceUrl: string | undefined, migrations: readonly Migration[], lock?: string, start?: Start): Promise<string[]> =>
  applyMigrations(url, migrations, serviceUrl, lock, start);

/**
 * The ones of `migrations` that the database doesn't have: an instance refuses to start on any. Only a
 * missing table (42P01) means none was applied; a database that can't be reached or read fails as itself.
 */
export async function pending(sql: SQL, migrations: readonly Migration[]): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`select name from schema_migrations`.catch((error) => {
    if ((error as { errno?: unknown }).errno === "42P01") return [];
    throw error;
  });
  const applied = new Set(rows.map((row) => row.name));
  return migrations.map((m) => m.name).filter((name) => !applied.has(name));
}
