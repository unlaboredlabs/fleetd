// One conversation of a coding program with a stand-in model, from outside its machine: an agent is made, its driver is
// given what was saved, the person's messages are said one after another, and what it saved is what comes back.
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { FakeKeeper, FakeRecord } from "../../../../../test/fake-managed.ts";
import type { Begun, Target } from "../../../../shared/managed/machine.ts";
import { linked } from "../../guest/link.ts";
import { workInBox } from "../../pair.ts";
import { driven, lines, until } from "../joined.ts";
import { service } from "../service.ts";
import { must } from "../walls.ts";
import type { Row } from "./rows.ts";

type Talk = { agent: string; make: number; sessionId: string; port: number; saw: { conversation: Buffer; asked: string[] }; says: string[] };

export async function talk(stream: Duplex, row: Row, { agent, make, sessionId, port, saw, says }: Talk): Promise<void> {
  const pair = { agent, make };
  const s = service(stream, (target: Target, channel) => {
    if (target.to !== "model") return void channel.destroy();
    const to = connect(port, "127.0.0.1");
    channel.pipe(to).pipe(channel);
    for (const end of [channel, to]) end.on("error", () => (channel.destroy(), to.destroy()));
  });
  try {
    must((await s.ask({ ask: "make", ...pair, program: row.program, disk: `disk-${agent}` })) === true, `the making of ${agent}`);
    const record = new FakeRecord(`disk-${agent}`);
    const keeper = new FakeKeeper(record);
    keeper.join(linked(s.open({ ...pair, to: "hands" })));
    await until(60_000, "the helper has made the folder as the record begins it", () => record.lot > 0 && record.us === record.lot);
    driven(s.open({ ...pair, to: "driver" }), keeper, saw);
    const session = s.open({ ...pair, to: "session" });
    const next = lines(session);
    session.write(`${JSON.stringify({ start: row.start(workInBox(agent), sessionId) })}\n`);
    const begun = JSON.parse((await next()) ?? `{"error":"the session ended with nothing said"}`) as Begun;
    must("joined" in begun && begun.joined === false, `the program's start: ${JSON.stringify(begun)}`);
    for (const [n, text] of says.entries()) {
      // The program saves a message under its run's id, so no two of a conversation may share one.
      session.write(`${JSON.stringify({ command: { Send: { run_id: `run-${make}-${n}`, mode: "plain", text } } })}\n`);
      for (let ended: { outcome: Record<string, unknown> } | undefined; !ended; ) {
        const line = await next();
        must(line !== undefined, `the session ended before it answered: ${text}`);
        const { seq, event } = JSON.parse(line) as { seq: number; event: { RunEnded?: { outcome: Record<string, unknown> } } | string };
        session.write(`${JSON.stringify({ ack: seq })}\n`);
        if (typeof event === "object") ended = event.RunEnded;
        must(!ended || ended.outcome.Completed, `the answer to ${text}: ${JSON.stringify(ended)}`);
      }
    }
    session.write(`${JSON.stringify({ command: { Shutdown: { grace: { secs: 5, nanos: 0 } } } })}\n`);
    // It stays until every event of it was heard, the one that says it has stopped too.
    for (let line = await next(); line !== undefined; line = await next()) session.write(`${JSON.stringify({ ack: (JSON.parse(line) as { seq: number }).seq })}\n`);
  } finally {
    await Promise.race([s.ask({ ask: "end", ...pair }).catch(() => {}), Bun.sleep(30_000)]);
    s.cut();
  }
}
