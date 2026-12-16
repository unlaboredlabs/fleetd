// The team's tailnet inside a hosted box (src/node/sandbox/tailnet_box.ts, box.ts): what counts as the tailnet's, the
// guest's capture (a SOCKS listener the TUN feeds, the box's DNS at its own address) against a stand-in node, and the
// node's Box carrying each connection and lookup the guest opens on to the gateway's hooks. No Tailscale, no TUN and no
// root here: the capture's system half (TUN, routes, resolv.conf) is only checked as the scripts it runs.
import { afterAll, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { Box } from "../../src/node/sandbox/box.ts";
import { GUEST_PROTOCOL } from "../../src/node/sandbox/guest.ts";
import { Mux, pair } from "../../src/node/sandbox/mux.ts";
import { BoxTailnet } from "../../src/node/sandbox/tailnet_box.ts";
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

const query = Buffer.from("\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x06devbox\x08tail1234\x02ts\x03net\x00\x00\x01\x00\x01", "latin1");

async function capture(holdMs = 2_000) {
  const link = () => new Mux(pair()[0], { control() {}, open: () => undefined, closed() {} });
  const original = link();
  let mux = original;
  const tcp = Promise.withResolvers<Duplex>();
  const dns = Promise.withResolvers<void>();
  const clients: Socket[] = [];
  const udp = createSocket("udp4");
  const opened: string[] = [];
  const tailnet = new BoxTailnet({
    noSystem: true,
    holdMs,
    socksPort: 0,
    dnsAddr: "127.0.0.1",
    dnsPort: 0,
    root: async () => ({ code: 0, out: "" }),
    open(target, local) {
      if ("tailnetDns" in target) dns.resolve();
      else tcp.resolve(local);
      if (mux.closed) return undefined;
      const channel = opened.length + 2;
      mux.open(channel, target, local);
      if ("tailnetDns" in target) {
        opened.push(target.tailnetDns.name);
        if (mux !== original) {
          const answer = Buffer.from(query);
          answer.writeUInt16BE(0, 0);
          answer.writeUInt16BE(0x8180, 2);
          local.end(answer);
        }
      } else {
        opened.push("dial");
        if (mux !== original) queueMicrotask(() => tailnet.dialed(channel, undefined));
      }
      return channel;
    },
  });
  await tailnet.set("tail1234.ts.net");
  return {
    original,
    opened,
    tailnet,
    tcp: tcp.promise,
    dns: dns.promise,
    replace() {
      mux.close("link lost");
      mux = link();
      tailnet.attached();
    },
    dial() {
      const client = connect({ host: "127.0.0.1", port: tailnet.socksPort!, allowHalfOpen: true });
      clients.push(client);
      return socksClient(client);
    },
    async lookup() {
      const answer = once(udp, "message");
      udp.send(query, tailnet.dnsPort!, "127.0.0.1");
      return (await answer)[0] as Buffer;
    },
    async close() {
      for (const client of clients) client.destroy();
      udp.close();
      mux.close("test over");
      await tailnet.set(null);
    },
  };
}

function socksClient(client: Socket) {
  const ended = once(client, "end");
  const reply = Promise.withResolvers<number>();
  let bytes = Buffer.alloc(0);
  client.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    if (bytes.length >= 12) reply.resolve(bytes[3]!);
  });
  client.write(Buffer.from([5, 1, 0, 5, 1, 0, 1, 100, 101, 102, 103, 0, 80]));
  return { client, ended, reply: reply.promise };
}

test.each(["missing", "lost"])("a %s guest link holds MagicDNS and unacknowledged SOCKS opens for its replacement", async (when) => {
  const box = await capture();
  try {
    if (when === "missing") box.original.close("link lost");
    const dial = box.dial();
    const answer = box.lookup();
    await Promise.all([box.tcp, box.dns]);
    box.replace();
    expect(await dial.reply).toBe(0);
    expect((await answer).readUInt32BE()).toBe(0x12348180);
    expect(box.opened.slice(-2).sort()).toEqual(["devbox.tail1234.ts.net", "dial"]);
  } finally {
    await box.close();
  }
});

test.each(["missing", "lost"])("a %s link without a replacement fails MagicDNS and SOCKS at the hold deadline", async (when) => {
  const box = await capture(60);
  try {
    if (when === "missing") box.original.close("link lost");
    const start = performance.now();
    const dial = box.dial();
    const answer = box.lookup();
    await Promise.all([box.tcp, box.dns]);
    box.original.close("link lost");
    const attempts = box.opened.length;
    const replied = dial.reply.then((code) => ({ code, elapsed: performance.now() - start }));
    expect((await answer).readUInt32BE()).toBe(0x12348182);
    expect(performance.now() - start).toBeGreaterThanOrEqual(50);
    expect((await replied).elapsed).toBeGreaterThanOrEqual(50);
    expect((await replied).code).toBe(when === "missing" ? 1 : 4);
    await dial.ended;
    box.replace();
    await Promise.resolve();
    expect(box.opened).toHaveLength(attempts);
  } finally {
    await box.close();
  }
});

test("a planned handoff parks that dial and new ones until the replacement attaches", async () => {
  const box = await capture();
  try {
    const first = box.dial();
    await box.tcp;
    box.tailnet.dialed(2, "the box bridge is handing off");
    const second = box.dial();
    await once(second.client, "data");
    expect(box.opened).toEqual(["dial"]);
    box.replace();
    expect(await Promise.all([first.reply, second.reply])).toEqual([0, 0]);
    expect(box.opened).toHaveLength(3);
  } finally {
    await box.close();
  }
});

test("an expired handoff releases the old link and a normal refusal is final", async () => {
  const box = await capture(60);
  try {
    const held = box.dial();
    await box.tcp;
    box.tailnet.dialed(2, "the box bridge is handing off");
    expect(await held.reply).toBe(4);
    const refused = box.dial();
    await once(refused.client, "data");
    expect(box.opened).toEqual(["dial", "dial"]);
    box.tailnet.dialed(3, "connection refused");
    box.replace();
    expect(await refused.reply).toBe(5);
    expect(box.opened).toHaveLength(2);
  } finally {
    await box.close();
  }
});

test.each(["as", "after"])("a guest link lost %s the node acknowledges a dial closes it without replay", async (when) => {
  const box = await capture();
  try {
    const dial = box.dial();
    await box.tcp;
    box.tailnet.dialed(2, undefined);
    if (when === "after") expect(await dial.reply).toBe(0);
    box.replace();
    if (when === "as") expect(await dial.reply).toBe(4);
    await dial.ended;
    expect(box.opened).toEqual(["dial"]);
  } finally {
    await box.close();
  }
});

test("a normal channel half-close leaves the SOCKS client free to send", async () => {
  const box = await capture();
  try {
    const dial = box.dial();
    const channel = await box.tcp;
    box.tailnet.dialed(2, undefined);
    expect(await dial.reply).toBe(0);
    channel.end();
    await dial.ended;
    const data = once(channel, "data");
    dial.client.end("last");
    expect((await data)[0].toString()).toBe("last");
  } finally {
    await box.close();
  }
});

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
