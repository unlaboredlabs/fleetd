// What an instance says to Postgres, as it passes on the wire.
import type { Socket } from "bun";

/** Stands between an instance and Postgres on `url`; `said` is every statement that passed, `values` each run's values. */
export function recorder(url: string) {
  const to = new URL(url);
  const said: string[] = [];
  const values: string[] = [];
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
      else if (type === "B") values.push(body.toString("latin1"));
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
  return { url: here.href, said, values, stop: () => server.stop(true) };
}
