// `bun alone.ts <folder>`: an engine alone on a database of its own, as self-hosted fleetd is, for a test to stop or kill.
// One area of it does work a test can catch under way: jobs, a call and a socket. It says one line of JSON per thing it did.
import { randomBytes } from "node:crypto";
import { type Area, outsideJob } from "../../src/area.ts";
import { start } from "../../src/instance.ts";
import { migrate, SERVICE_ROLE } from "../../src/migrate.ts";
import { startDatabase } from "../../src/self_hosted/database.ts";
import { build } from "../../src/self_hosted/postgres_program.ts";
import { AREAS, config, MIGRATIONS, type TestDb } from "../harness.ts";

const ms = (job: { data: unknown }) => (job.data as { ms: number }).ms;
const slow: Area = {
  name: "slow",
  jobs: {
    // Loses a count should two ever run at once.
    "slow.count": async ({ tx }, job) => {
      const [row] = await tx<{ n: number }[]>`select n from counted`;
      await tx`select pg_sleep(${ms(job) / 1000})`;
      await tx`update counted set n = ${(row as { n: number }).n + 1}`;
    },
    // Each run is a row, made when it begins and marked when it ends.
    "slow.outside": outsideJob(
      async ({ service }, job) => {
        const [run] = await service.db.sql<{ n: number }[]>`insert into outside_runs default values returning n`;
        await Bun.sleep(ms(job));
        await service.db.sql`update outside_runs set ended = true where n = ${(run as { n: number }).n}`;
      },
      { key: () => "slow" },
    ),
  },
  routes: [
    { method: "POST", path: "/slow", auth: "key", handle: async ({ url }) => (await Bun.sleep(Number(url.searchParams.get("ms"))), new Response("done")) },
    { method: "GET", path: "/slow/socket", auth: "key", socket: { open: () => {}, message: () => {}, close: () => {} } },
  ],
};

const say = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);
const took = async <T>(work: Promise<T>): Promise<[T, number]> => {
  const at = performance.now();
  return [await work, Math.round(performance.now() - at)];
};

try {
  const [db, databaseMs] = await took(startDatabase(process.argv[2] as string, console.error, build()));
  const service = new URL(db.url);
  [service.username, service.password] = [SERVICE_ROLE, randomBytes(24).toString("hex")];
  await migrate(db.url, service.href, MIGRATIONS);
  const urls = { pooledUrl: service.href, directUrl: service.href } as TestDb;
  // A `leave` that never ends: whoever is alone doesn't wait for it.
  const [engine, engineMs] = await took(start(config(urls, "one"), { areas: [...AREAS, slow], migrations: MIGRATIONS, alone: true, leave: () => new Promise(() => {}) }));
  process.on("SIGTERM", async () => {
    const [, stopMs] = await took(engine.stop());
    await db.stop();
    say({ stopMs });
    process.exit(0);
  });
  say({ url: db.url, port: engine.httpPort, databaseMs, engineMs });
} catch (error) {
  say({ refused: (error as Error).message });
  process.exit(1);
}
