// What an instance that isn't alone (src/instance.ts `Options.alone`), as each of several is, asks of Postgres from its start
// to the end of its stop: test/start_statements.txt, written before that option was added. Whoever changes a start or a
// stop on purpose deletes the file: the next run writes it anew, and fails once.
import { expect, test } from "bun:test";
import type { Socket } from "bun";
import { area as decisions } from "../src/decisions/area.ts";
import { start } from "../src/instance.ts";
import { config, database, MIGRATIONS } from "./harness.ts";

/** Stands between an instance and Postgres on `url`; `said` is every statement that passed. */
function recorder(url: string) {
  const to = new URL(url);
  const said: string[] = [];
  type Side = { other?: Socket<Side>; early: Buffer[]; begun: boolean; rest: Buffer };
  /** The client's messages: a start without a type, then each a type, a length and its body. */
  function read(side: Side, chunk: Buffer): void {
    side.rest = Buffer.concat([side.rest, chunk]);
    for (;;) {
      const head = side.begun ? 1 : 0;
      if (side.rest.length < head + 4) return;
      const end = head + side.rest.readUInt32BE(head);
      if (side.rest.length < end) return;
      const [type, body] = [String.fromCharCode(side.rest[0] as number), side.rest.subarray(head + 4, end)];
      if (!side.begun) side.begun = body.readUInt32BE(0) === 196_608;
      else if (type === "Q") said.push(body.subarray(0, -1).toString());
      else if (type === "P") said.push(body.toString().split("\0")[1] as string);
      side.rest = side.rest.subarray(end);
    }
  }
  const server = Bun.listen<Side>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(client) {
        client.data = { early: [], begun: false, rest: Buffer.alloc(0) };
        const other = await Bun.connect<Side>({
          hostname: to.hostname,
          port: Number(to.port),
          socket: { data: (_, chunk) => void client.write(chunk), close: () => void client.end() },
        });
        for (const chunk of client.data.early) other.write(chunk);
        client.data.other = other;
      },
      data(client, chunk) {
        read(client.data, chunk);
        if (client.data.other) client.data.other.write(chunk);
        else client.data.early.push(Buffer.from(chunk));
      },
      close: (client) => void client.data.other?.end(),
    },
  });
  const here = new URL(url);
  here.host = `127.0.0.1:${server.port}`;
  return { url: here.href, said, stop: () => server.stop(true) };
}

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
