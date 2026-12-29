// What an instance that isn't alone (src/instance.ts `Options.alone`), as each of several is, asks of Postgres from its start
// to the end of its stop: test/start_statements.txt, written before that option was added. Whoever changes a start or a
// stop on purpose deletes the file: the next run writes it anew, and fails once.
import { expect, test } from "bun:test";
import { area as decisions } from "../src/decisions/area.ts";
import { start } from "../src/instance.ts";
import { config, database, MIGRATIONS } from "./harness.ts";
import { recorder } from "./recorder.ts";

test("a start and a stop of an instance that isn't alone ask what they asked before that was an option", async () => {
  const db = await database();
  const between = recorder(db.directUrl);
  try {
    // Unprepared, so a statement asked twice is seen twice.
    const one = await start(config({ ...db, directUrl: between.url, pooledUrl: between.url }, "one", { prepare: false }), { areas: [decisions], migrations: MIGRATIONS, timers: false });
    await one.beat();
    await one.stop();
    // Several connections ask at once: which comes first differs from run to run, what is asked doesn't.
    const said = between.said.map((statement) => statement.replace(/\s+/g, " ").trim()).sort();
    const file = `${import.meta.dir}/start_statements.txt`;
    if (!(await Bun.file(file).exists())) {
      await Bun.write(file, `${said.join("\n")}\n`);
      throw new Error(`${file} was missing and is written now: read it, then run this again`);
    }
    expect(said).toEqual((await Bun.file(file).text()).trimEnd().split("\n"));
  } finally {
    between.stop();
    await db.drop();
  }
});
