// `bun run.ts <what> <folder>`: a fleetd that has only its database, as a process of its own, for a test to kill, to run as
// root or to run on a small disk. It says one line of JSON per thing it did.
import { readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import { build } from "../../src/self_hosted/postgres_program.ts";
import { type Database, startDatabase } from "../../src/self_hosted/database.ts";

const [what, dir] = process.argv.slice(2) as [string, string];
const say = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);
const start = () => startDatabase(dir, console.error, build());

const refused = async (work: Promise<unknown>): Promise<string | undefined> => {
  try {
    await work;
  } catch (error) {
    return (error as { errno?: string }).errno ?? (error as Error).message;
  }
};

/** Starts, then writes a row at a time and says each one's number once it is confirmed. */
async function write() {
  const db = await start();
  const sql = new SQL({ url: db.url, max: 1 });
  await sql`create table if not exists kept (n bigserial primary key)`;
  // Nothing here needs `db` from now on: the folder has to stay held all the same.
  setInterval(() => Bun.gc(true), 20);
  say({ up: readFileSync(join(dir, "data/postmaster.pid"), "utf8").split("\n")[0] });
  for (;;) say((await sql<{ n: string }[]>`insert into kept default values returning n`)[0]!.n);
}

/** Fills the disk under a running database, then starts on the full one, and frees it. */
async function full() {
  const filler = join(dir, "filler");
  const fill = () => {
    const { bavail, bsize } = statfsSync(dir);
    writeFileSync(filler, Buffer.alloc(bavail * bsize));
  };
  const rows = async (db: Database) => {
    const sql = new SQL({ url: db.url, max: 1 });
    try {
      return Number((await sql<{ n: string }[]>`select count(*) as n from big`)[0]!.n);
    } finally {
      await sql.close();
    }
  };
  let db = await start();
  const well = db.trouble();
  const sql = new SQL({ url: db.url, max: 1 });
  await sql`create table big (t text)`;
  await sql`insert into big select repeat('x', 1000) from generate_series(1, 100)`;
  fill();
  const write = await refused(sql`insert into big select repeat('x', 1000) from generate_series(1, 1000)`);
  say({ well, write, read: await rows(db), trouble: db.trouble() });
  rmSync(filler);
  await sql`insert into big values ('y')`;
  say({ after: db.trouble(), read: await rows(db) });
  await sql.close();
  await db.stop();
  fill();
  say({ start: await refused(start()) });
  rmSync(filler);
  db = await start();
  say({ again: await rows(db) });
  await db.stop();
}

if (what === "write") await write();
else if (what === "full") await full();
else if (what === "start") say({ start: await refused(start()) });
