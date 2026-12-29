// Sockets that haven't shown their credential yet (src/waiting.ts), on two instances with every area: they count
// against no team; they wait under caps per
// address (an IPv6 /64) and per instance that a signed-in client never meets; and before the key nothing they send
// may be large, nor may any message after it be over the frame's own cap.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "fleetd/contracts";
import { FakeApp } from "fleetd/fakes/app";
import { FakeNode } from "fleetd/fakes/node";
import { type Instance } from "../src/instance.ts";
import { createEnrollToken, links } from "../src/link/area.ts";
import { MAX_WAITING_PER_ADDRESS, WAITING_FRAME_BYTES } from "../src/waiting.ts";
import { BASE_DOMAIN, CALLER_HEADER, database, instance, key, type TestDb, team, stopCluster } from "./harness.ts";
import { front } from "./link/front.ts";
import { rawSocket } from "./raw_socket.ts";

const clock = { at: Date.UTC(2031, 0, 6, 9), now: () => clock.at };

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: Record<string, { id: string; key: string }> = {};

beforeAll(async () => {
  db = await database();
  for (const [name, person] of [
    ["alpha", "p_aaaaaaaa"],
    ["beta", "p_bbbbbbbb"],
    ["gamma", "p_cccccccc"],
    ["delta", "p_dddddddd"],
  ] as const) {
    const id = await team(db, name);
    await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${id}, ${person}, ${name}, 'owner', 0)`;
    teams[name] = { id, key: await key(db, id, name, { role: "admin", human: true, person }) };
  }
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  await beat(one, two);
});
afterAll(() => stopCluster(db, one, two));

/** Each instance's beat, after which each has read what the other wrote at its own. */
async function beat(a: Instance, b: Instance): Promise<void> {
  await a.beat();
  await b.beat();
  await a.beat();
}

const appUrl = (port: number) => `ws://127.0.0.1:${port}/app`;
const linkUrl = (port: number) => `ws://127.0.0.1:${port}/node/link`;
/** An `/app` socket from `from`, with the key in the upgrade when given, as the phone sends it. */
const app = (port: number, name: string, from: string, secret?: string) =>
  new FakeApp(appUrl(port), { Host: `${name}.${BASE_DOMAIN}`, [CALLER_HEADER]: from, ...(secret ? { Authorization: `Bearer ${secret}` } : {}) });
/** A socket that is refused at the upgrade: its status and its answer. */
async function refused(port: number, path: string, name: string, from: string): Promise<{ status: number; body: string }> {
  const raw = await rawSocket(port, path, name, { [CALLER_HEADER]: from });
  raw.end();
  return { status: raw.status, body: raw.body };
}
/** A keyless `/node/link` socket from `from`, open once its challenge came. */
async function idleLink(port: number, name: string, from: string): Promise<WebSocket> {
  const ws = new WebSocket(linkUrl(port), { headers: { Host: `${name}.${BASE_DOMAIN}`, [CALLER_HEADER]: from } } as never);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("message", () => resolve(), { once: true });
    ws.addEventListener("close", (e) => reject(new Error(`closed ${e.code}`)), { once: true });
  });
  return ws;
}
async function closeAll(sockets: { close(): void; closed?: Promise<unknown> }[]): Promise<void> {
  for (const ws of sockets) ws.close();
  await Promise.all(sockets.map((ws) => ws.closed));
}

test("200 keyless machine links on one instance leave room for others: an app gets in on both and a machine still links", async () => {
  // Caps high enough to hold 200 waiting sockets, so this is the count's own test, not the caps'.
  const caps = { waiting: { perAddress: 1000, perPrefix: 1000, total: 1000 } };
  const a = await instance(db, "wide-a", { clock, ...caps });
  const b = await instance(db, "wide-b", { clock, ...caps });
  // Longer than the test may take: the sockets are held, not timed out.
  links(a.service).timings.helloMs = 60_000;
  const { id, key: secret } = teams.alpha as { id: string; key: string };
  const held: WebSocket[] = [];
  for (let i = 0; i < 200; i++) held.push(await idleLink(a.httpPort, "alpha", `198.51.100.${(i % 200) + 1}`));
  await beat(a, b);
  expect(a.service.openSockets().get(id)).toBeUndefined();

  // The phone's way in, the key in the upgrade: 101 and ready on both instances.
  const apps = [app(a.httpPort, "alpha", "203.0.113.1", secret), app(b.httpPort, "alpha", "203.0.113.2", secret)];
  for (const ws of apps) expect((await ws.tag("ready")).protocol).toBe(PROTOCOL_VERSION);
  // And a real machine links through the other one.
  const address = front("alpha", [b.httpPort]);
  const code = await b.service.db.transaction(id, (tx) => createEnrollToken(tx, clock, "m1"));
  const machine = new FakeNode(address.link, { machineId: "m1", enrollToken: code.token });
  await machine.tag("welcome");
  await beat(a, b);
  // Only what signed in counts: the two apps and the machine.
  expect((a.service.openSockets().get(id) ?? 0) + (b.service.openSockets().get(id) ?? 0)).toBe(3);

  for (const ws of held) ws.close();
  await closeAll([...apps, machine]);
  await address.stop();
  await Promise.all([a.stop(), b.stop()]);
});

test("keyless /app sockets wait per address (a /64 for IPv6) and per instance, never per team, and a key always gets in", async () => {
  const { key: secret } = teams.gamma as { key: string };
  const held: FakeApp[] = [];
  // Idle sockets from one address: MAX_WAITING_PER_ADDRESS wait, the rest are refused.
  for (let i = 0; i < MAX_WAITING_PER_ADDRESS; i++) {
    const ws = app(one.httpPort, "gamma", "198.51.100.30");
    await ws.opened;
    held.push(ws);
  }
  for (let i = 0; i < 4; i++) {
    const no = await refused(one.httpPort, "/app", "gamma", "198.51.100.30");
    expect(no.status).toBe(429);
    expect(JSON.parse(no.body)).toMatchObject({ code: "failed", message: "Too many sockets from this address are waiting for their key." });
  }
  // The desktop's way in, from another address: no key in the upgrade, an auth frame after it.
  const desktop = app(one.httpPort, "gamma", "203.0.113.30");
  await desktop.send({ t: "auth", key: secret });
  expect((await desktop.tag("ready")).protocol).toBe(PROTOCOL_VERSION);
  // From the full address too, with the key in the upgrade.
  const phone = app(one.httpPort, "gamma", "198.51.100.30", secret);
  await phone.tag("ready");
  // A waiting socket that signs in gives its place back.
  await (held[0] as FakeApp).send({ t: "auth", key: secret });
  await (held[0] as FakeApp).tag("ready");
  const next = app(one.httpPort, "gamma", "198.51.100.30");
  await next.opened;
  held.push(next);
  expect((await refused(one.httpPort, "/app", "gamma", "198.51.100.30")).status).toBe(429);

  // IPv6 counts by /64: another address in it shares the place, the next /64 doesn't.
  for (let i = 1; i <= MAX_WAITING_PER_ADDRESS; i++) {
    const ws = app(one.httpPort, "gamma", `2001:db8:1:2::${i}`);
    await ws.opened;
    held.push(ws);
  }
  expect((await refused(one.httpPort, "/app", "gamma", "2001:db8:1:2:ffff::9")).status).toBe(429);
  const other = app(one.httpPort, "gamma", "2001:db8:1:3::1");
  await other.opened;
  held.push(other);

  // A few more addresses at their cap, IPv4 and IPv6 /64s, hold far fewer places than the instance has: another
  // team's machine still links, and its app still signs in after the upgrade.
  for (const prefix of ["192.0.2.1", "192.0.2.2", "2001:db8:5:1::", "2001:db8:5:2::"]) {
    for (let i = 1; i <= MAX_WAITING_PER_ADDRESS; i++) {
      const ws = app(one.httpPort, "gamma", prefix.endsWith("::") ? `${prefix}${i}` : prefix);
      await ws.opened;
      held.push(ws);
    }
  }
  const { id: deltaId, key: deltaKey } = teams.delta as { id: string; key: string };
  const address = front("delta", [one.httpPort]);
  const code = await one.service.db.transaction(deltaId, (tx) => createEnrollToken(tx, clock, "m3"));
  const machine = new FakeNode(address.link, { machineId: "m3", enrollToken: code.token });
  await machine.tag("welcome");
  const theirs = app(one.httpPort, "delta", "203.0.113.31");
  await theirs.send({ t: "auth", key: deltaKey });
  await theirs.tag("ready");
  await closeAll([...held, desktop, phone, machine, theirs]);
  await address.stop();
});

test("the cap in all holds across addresses and routes, and never refuses a key in the upgrade", async () => {
  const { key: secret } = teams.gamma as { key: string };
  const small = await instance(db, "small", { clock, waiting: { perAddress: 2, perPrefix: 4, total: 4 } });
  const held = [];
  for (const from of ["192.0.2.10", "192.0.2.11"]) for (let i = 0; i < 2; i++) held.push(await idleLink(small.httpPort, "delta", from));
  const full = await refused(small.httpPort, "/app", "gamma", "192.0.2.12");
  expect(full.status).toBe(429);
  expect(JSON.parse(full.body)).toMatchObject({ message: "Too many sockets are waiting for their key on this instance." });
  const late = app(small.httpPort, "gamma", "192.0.2.12", secret);
  await late.tag("ready");
  for (const ws of held) ws.close();
  await closeAll([late]);
  await small.stop();
});

/** This process's resident memory, after a collection. */
function rss(): number {
  Bun.gc(true);
  return process.memoryUsage().rss;
}

test("before its key a socket sends nothing large, and a message over the limit is closed at its header", async () => {
  // A message over the frame's limit is refused at its header, on any socket, before its bytes are taken.
  const before = rss();
  const huge = await rawSocket(one.httpPort, "/node/link", "delta", { [CALLER_HEADER]: "198.51.100.40" });
  expect(huge.status).toBe(101);
  void huge.frame(100 << 20, new Uint8Array(1 << 20), 100);
  // Bun drops the connection at once (1006), with no close frame.
  expect([1006, 1009]).toContain((await huge.closed).code);
  expect(rss() - before).toBeLessThan(32 << 20);

  // One complete message over WAITING_FRAME_BYTES before the hello or the key closes the socket unread: no 4000
  // after a parse, no error frame on a socket left open.
  for (const path of ["/node/link", "/app"]) {
    const big = await rawSocket(one.httpPort, path, "delta", { [CALLER_HEADER]: "198.51.100.41" });
    await big.frame(1 << 20, new Uint8Array(1 << 20));
    expect(await big.closed).toEqual({ code: 1009, reason: "too big before the key" });
    expect(big.texts.filter((t) => t.includes('"error"'))).toEqual([]);
  }
  // A hello's size still passes: the link answers it (here 4000, a hello of nothing).
  const small = await rawSocket(one.httpPort, "/node/link", "delta", { [CALLER_HEADER]: "198.51.100.41" });
  await small.frame(WAITING_FRAME_BYTES, new Uint8Array(WAITING_FRAME_BYTES).fill(0x20));
  expect((await small.closed).code).toBe(4000);
});
