// The team's tailnet inside a hosted box (src/node/sandbox/tailnet_box.ts, box.ts): what counts as the tailnet's, the
// guest's capture (a SOCKS listener the TUN feeds, the box's DNS at its own address) against a stand-in node, and the
// node's Box carrying each connection and lookup the guest opens on to the gateway's hooks. No Tailscale, no TUN and no
// root here: the capture's system half (TUN, routes, resolv.conf) is only checked as the scripts it runs.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { Box } from "../../src/node/sandbox/box.ts";
import { GUEST_PROTOCOL } from "../../src/node/sandbox/guest.ts";
import { Mux } from "../../src/node/sandbox/mux.ts";
import { leadChannel, type LeadSocketHooks } from "../../src/node/lead/index.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-tailnet-box-"));
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
  rmSync(root, { recursive: true, force: true });
});

const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out: ${what}`)))]);

async function echoServer(host = "127.0.0.1"): Promise<number> {
  const s = createServer((c) => c.pipe(c));
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, host, () => r()));
  return (s.address() as { port: number }).port;
}

let played = 0;
/** The node's Box against a guest the test plays: a Mux on the other end of a unix socket. */
async function boxWithPlayedGuest(hooks?: { dial: (h: string, p: number) => Promise<Duplex>; dns: (n: string, t: number) => Promise<Uint8Array> }) {
  const sock = join(root, `played-${++played}.sock`);
  const words: Record<string, unknown>[] = [];
  const asked: Record<string, unknown>[] = [];
  let guest!: Mux;
  const ready = new Promise<void>((resolve) => {
    const server = createServer((s) => {
      guest = new Mux(s, {
        control: (m) => {
          if (m.op === "tailnetDialed") return void words.push(m);
          asked.push(m);
          guest.control({ id: m.id, ok: m.op === "tailnet" ? `on (${String(m.suffix)})` : null });
        },
        open: () => undefined,
        closed: () => {},
      });
      guest.control({ op: "hello", protocol: GUEST_PROTOCOL, host: null });
      resolve();
    });
    servers.push(server);
    server.listen(sock);
  });
  const box = await Box.open({
    session: "s-tail",
    dial: () => new Promise<Duplex>((r) => {
      const c: Socket = connect(sock, () => r(c));
    }),
    nodeSock: join(root, `never-${played}.sock`),
    tcp: [],
    lead: (s) => leadChannel(s, {} as LeadSocketHooks),
    ...(hooks ? { tailnet: hooks } : {}),
  });
  await ready;
  return { box, guest, words, asked };
}

test("the node's Box carries the guest's tailnet connections and lookups to the gateway, and tells the guest how each dial went", async () => {
  const echo = await echoServer();
  const dialled: string[] = [];
  const { box, guest, words, asked } = await boxWithPlayedGuest({
    dial: async (h, p) => {
      dialled.push(`${h}:${p}`);
      if (h === "100.64.0.9") throw new Error("connect ECONNREFUSED 100.64.0.9:22");
      return connect({ host: "127.0.0.1", port: echo });
    },
    dns: async (n, t) => new Uint8Array(Buffer.from(`${n}/${t}`)),
  });
  expect(await box.tailnet("tail1234.ts.net")).toBe("on (tail1234.ts.net)");
  expect(asked.find((m) => m.op === "tailnet")).toMatchObject({ op: "tailnet", suffix: "tail1234.ts.net" });

  const conn = new PassThrough();
  const got: Buffer[] = [];
  const end = new Duplex({
    read() {},
    write(chunk, _e, cb) {
      got.push(chunk as Buffer);
      cb();
    },
  });
  guest.open(5, { tailnet: { host: "100.101.102.103", port: 8317 } }, end);
  await within(
    (async () => {
      while (!words.some((w) => w.channel === 5)) await Bun.sleep(10);
    })(),
    5_000,
    "the word",
  );
  expect(words.find((w) => w.channel === 5)).toEqual({ op: "tailnetDialed", channel: 5 });
  end.push(Buffer.from("ping"));
  await within(
    (async () => {
      while (Buffer.concat(got).toString() !== "ping") await Bun.sleep(10);
    })(),
    5_000,
    "the echo",
  );
  conn.destroy();

  guest.open(6, { tailnet: { host: "100.64.0.9", port: 22 } }, new PassThrough());
  await within(
    (async () => {
      while (!words.some((w) => w.channel === 6)) await Bun.sleep(10);
    })(),
    5_000,
    "the refusal",
  );
  expect(words.find((w) => w.channel === 6)).toEqual({ op: "tailnetDialed", channel: 6, error: "connect ECONNREFUSED 100.64.0.9:22" });
  expect(dialled).toEqual(["100.101.102.103:8317", "100.64.0.9:22"]);

  const dnsEnd = new PassThrough();
  const answered = new Promise<string>((resolve) => {
    const parts: Buffer[] = [];
    dnsEnd.on("data", (d: Buffer) => parts.push(d));
    dnsEnd.on("end", () => resolve(Buffer.concat(parts).toString()));
  });
  guest.open(7, { tailnetDns: { name: "devbox.tail1234.ts.net", type: 28 } }, dnsEnd);
  expect(await within(answered, 5_000, "the lookup")).toBe("devbox.tail1234.ts.net/28");
  box.close();
}, 20_000);
