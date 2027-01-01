import "../../fleetd/scripts/reuse/mark_preload.ts";
import { afterAll } from "bun:test";
import { testEnv } from "./env.ts";

// A test has the environment it is given and nothing of the shell's.
const allowed = testEnv("runner");
for (const name of Object.keys(process.env)) if (!Object.hasOwn(allowed, name)) delete process.env[name];

// With no TEST_DATABASE_URL (a plain `bun test`), the tests' Postgres is started here (../scripts/testdb.ts) and stopped
// when they end. Under `--parallel` this runs once per file, so there the server is started around the run.
if (!process.env.TEST_DATABASE_URL) {
  if (process.env.BUN_TEST_WORKER_ID) throw new Error("`bun test --parallel` starts no Postgres of its own: run it as `bun scripts/testdb.ts -- bun test --parallel=4`");
  const { up } = await import("../scripts/testdb.ts");
  const db = await up();
  Object.assign(process.env, db.env);
  afterAll(db.stop);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      db.stop();
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }
} else if (!process.env.TEST_POOLERS) {
  // A database of the caller's own, with no testdb.ts around the run: this process has its poolers watched itself.
  const { watchedPoolers } = await import("../scripts/testdb.ts");
  Object.assign(process.env, watchedPoolers());
}
