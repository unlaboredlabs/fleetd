// Applying migrations, given as a list: what the `migrate` subcommand runs (./migrate.ts, with the binary's own) and
// what a restore of a backup runs with a checkout's migrations folder. It imports only bun and node:.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { SQL } from "bun";

/** A migration as the areas list it (src/area.ts `Migration`): its file's name without .sql, and its text. */
type Migration = { readonly name: string; readonly sql: string };

/** Files that make in one go what the migrations they cover made, one after another, on an empty database. */
export type Start = { readonly files: readonly Migration[]; readonly covers: readonly Migration[] };

export const SERVICE_ROLE = "fleetd_service";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** What Postgres stores for a password, made here so the password itself never reaches a statement or a log. */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  const salted = pbkdf2Sync(password.normalize("NFKC"), salt, 4096, 32, "sha256");
  const hmac = (text: string) => createHmac("sha256", salted).update(text).digest();
  const stored = createHash("sha256").update(hmac("Client Key")).digest();
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored.toString("base64")}:${hmac("Server Key").toString("base64")}`;
}

/** A migration's first line that says it runs in steps, each alone and outside a transaction (`stepsOf`). */
const IN_STEPS = /^--\s*fleetd-migrate:\s*steps\s*$/m;

/**
 * The steps of a migration that runs in steps: what Postgres refuses inside a transaction (`CREATE INDEX
 * CONCURRENTLY`, a `DO` block that commits as it goes, so a backfill of a big table never holds its rows in one long
 * transaction). Its first line is `-- fleetd-migrate: steps`, and each step starts at a line `-- step`. Each step runs
 * alone, in a statement of its own, and is recorded as applied only once the last one ended: a try that stopped
 * midway runs every step again, so each must be safe to run twice (`IF NOT EXISTS`, `CREATE OR REPLACE`, a backfill of
 * what is still empty, an index dropped first). Undefined for a migration of one transaction, as every other is.
 */
export function stepsOf(text: string): string[] | undefined {
  if (!IN_STEPS.test(text.split("\n", 1)[0] ?? "")) return undefined;
  const parts = text.split(/^--\s*step\b[^\n]*$/m);
  const head = (parts.shift() ?? "").replace(/--[^\n]*/g, "").trim();
  if (head !== "") throw new Error("a migration in steps has no statement before its first `-- step` line");
  const steps = parts.map((p) => p.trim()).filter((p) => p.replace(/--[^\n]*/g, "").trim() !== "");
  if (steps.length === 0) throw new Error("a migration in steps has no step");
  return steps;
}

/**
 * Applies what isn't applied yet, in the order of the names, and answers its names: one that sorts before an
 * applied one (its branch merged later) is missing like any other. With the service's own URL, also sets the service role's
 * password to that URL's, so the role needs no step by hand. `lock` names what those at work on one database take turns by.
 *
 * With a `start`, a database with no migration at all runs its files instead of what they cover, all in one
 * transaction, and records both as applied. One with any never runs them: it gets what it lacks of `migrations` as
 * ever, and once it has all that they cover the files are recorded too. So every database ends with the same names.
 */
export async function applyMigrations(url: string, migrations: readonly Migration[], serviceUrl?: string, lock = "fleetd migrate", start?: Start): Promise<string[]> {
  const sql = new SQL({ url, max: 1 });
  const db = await sql.reserve();
  try {
    // Two hosts deploying at once: the second waits here, then finds nothing left. The lock ends with the session.
    await db`select pg_advisory_lock(hashtext(${lock}))`;
    // A migration changes the rows of every bot, a limited one's too: it has no viewer to say which are hidden.
    // Nor is any too slow: a step that waits for busy tables counts as one statement, however often it commits.
    await db`select set_config('fleetd.hidden', '{}', false), set_config('statement_timeout', '0', false)`;
    await db.unsafe("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const applied = new Map<string, string>();
    for (const row of await db<{ name: string; sha256: string }[]>`select name, sha256 from schema_migrations`) applied.set(row.name, row.sha256);
    const done: string[] = [];
    const record = async ({ name, sql: text }: Migration) => {
      const sum = sha256(text);
      await db`insert into schema_migrations (name, sha256) values (${name}, ${sum})`;
      applied.set(name, sum);
    };
    if (start && applied.size === 0) {
      await db.unsafe("BEGIN");
      try {
        for (const file of start.files) await db.unsafe(file.sql).simple();
        for (const of of [...start.files, ...start.covers]) await record(of);
        await db.unsafe("COMMIT");
      } catch (error) {
        await db.unsafe("ROLLBACK");
        throw error;
      }
      done.push(...start.files.map((file) => file.name));
    }
    const started = start?.files.filter((file) => applied.has(file.name)) ?? [];
    for (const migration of [...started, ...migrations]) {
      const { name, sql: text } = migration;
      const sum = sha256(text);
      const was = applied.get(name);
      if (was === sum) continue;
      if (was) throw new Error(`migration ${name} changed after it was applied: add a new one instead`);
      const steps = stepsOf(text);
      if (steps) {
        for (const step of steps) await db.unsafe(step).simple();
        await record(migration);
        done.push(name);
        continue;
      }
      await db.unsafe("BEGIN");
      try {
        await db.unsafe(text).simple();
        await record(migration);
        await db.unsafe("COMMIT");
      } catch (error) {
        await db.unsafe("ROLLBACK");
        throw error;
      }
      done.push(name);
    }
    if (start?.covers.every((of) => applied.has(of.name))) for (const file of start.files) if (!applied.has(file.name)) await record(file);
    if (serviceUrl) {
      const service = new URL(serviceUrl);
      // A pooler may want `<role>.<suffix>` as the user: the role is the part before the dot.
      if (decodeURIComponent(service.username).split(".")[0] !== SERVICE_ROLE) throw new Error(`DATABASE_URL's user must be ${SERVICE_ROLE}`);
      await db.unsafe(`ALTER ROLE ${SERVICE_ROLE} PASSWORD '${scramVerifier(decodeURIComponent(service.password))}'`);
    }
    return done;
  } finally {
    db.release();
    await sql.close();
  }
}

