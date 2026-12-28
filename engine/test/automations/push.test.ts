// Push on two instances: a person's phones registered through either, notifications sealed to them and posted to a
// stand-in relay once, however many instances hear the event, and a removed person's phones gone.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { PushDeviceRegisterOutput, PushDevicesListOutput, PushRelaySetOutput } from "fleetd/contracts";
import { openSealed, publicKeyOf, seal } from "../../src/automations/hub.ts";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { followsSettled } from "../../src/automations/push.ts";
import { removePerson } from "../../src/people/store.ts";
import type { Instance } from "../../src/instance.ts";
import { database, event, instance, key, mcpClient, project, type TestDb, team, stopCluster, personKey as makePersonKey } from "../harness.ts";
import type { Service } from "../../src/area.ts";
import { callsAs } from "../../src/plugs/own.ts";
import { boxPublicKey } from "../../src/vault/team_keys.ts";
import { area, follow, type Seen, standIns } from "./stand_ins.ts";

const clock = { now: () => Date.UTC(2025, 0, 6, 12, 0) };
type Refused = { refused: { code: string; message: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

/** What the stand-in relay was sent, and with which bearer. */
const posted: { body: { platform: string; token: string; ciphertext: string; collapseKey?: string }; auth: string | null }[] = [];
const relay = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as (typeof posted)[number]["body"];
    posted.push({ body, auth: request.headers.get("authorization") });
    return Response.json({ status: body.token === "gone" ? "dead" : "sent" });
  },
});
const relayUrl = `http://127.0.0.1:${relay.port}`;

const seen: Seen = { orders: [], started: [] };
const seams = standIns(seen, { defaultRelay: relayUrl, badge: async () => 2 });
let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let sam: Client;
let ana: Client;
let robot: Client;
let other: Client;
const phone = randomBytes(32);
const tablet = randomBytes(32);

/** A key of a person of the team, as pairing makes one. */
const personKey = (teamId: string, personId: string, role: string) => makePersonKey(db, teamId, personId, personId, { role, grant: "admin", createdMs: personId === "p_sam" ? 1 : 2 });

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas: [area(seen, { defaultRelay: relayUrl, badge: async () => 2 })] });
  two = await instance(db, "two", { clock, areas: [area(seen, { defaultRelay: relayUrl, badge: async () => 2 })] });
  // The stand-in relay is on loopback, which a served instance never reaches: these two reach it and nothing else.
  for (const on of [one, two]) fetchSeam(on.service).allow = (address) => address === "127.0.0.1";
  const ports = [one.httpPort, two.httpPort];
  sam = await mcpClient(ports, "a", await personKey(a, "p_sam", "owner"));
  ana = await mcpClient(ports, "a", await personKey(a, "p_ana", "member"));
  robot = await mcpClient(ports, "a", await key(db, a, "robot", { role: "admin" }));
  other = await mcpClient(ports, "b", await personKey(b, "p_bo", "owner"));
  await project(db, a, "m1", "p1");
  await db.admin`update projects set data = data || '{"title": "Ship the cloud"}' where team_id = ${a}`;
});
afterAll(async () => {
  await stopCluster(db, one, two);
  relay.stop(true);
});

const register = (client: Client, token: string, secret: Uint8Array, name = "Phone") =>
  client.call<PushDeviceRegisterOutput>("push_device_register", { platform: "ios", token, publicKey: Buffer.from(publicKeyOf(secret)).toString("base64"), name });
/**
 * Both instances follow the team at once, as both hear its notice; then whatever the notices started settles. A follow
 * an instance's own notice started may hold the team's lease, and then these find it held and leave it to that one:
 * each instance's are waited for, and the team followed once more.
 */
const both = async (teamId: string) => {
  for (let i = 0; i < 2; i++) {
    await Promise.all([follow(one.service, teamId, seams), follow(two.service, teamId, seams)]);
    await Promise.all([followsSettled(one.service), followsSettled(two.service)]);
  }
};

test("phones are a person's own: registered on one instance, listed on the other, refused to an agent's key", async () => {
  const made = await register(sam, "token-sam", phone);
  expect(made).toMatchObject({ device: { platform: "ios", name: "Phone", createdAt: "2025-01-06T12:00:00.000Z" }, relay: true });
  expect(made.device.deviceId).toMatch(/^pd_[a-z2-7]{8}$/);
  expect((await sam.call<PushDevicesListOutput>("push_devices_list")).devices).toEqual([made.device]);
  expect((await ana.call<PushDevicesListOutput>("push_devices_list")).devices).toEqual([]);
  expect((await robot.call<Refused>("push_devices_list")).refused.code).toBe("forbidden");
  // Another person's device is no device of yours; another team's no device at all.
  expect((await ana.call<Refused>("push_device_remove", { deviceId: made.device.deviceId })).refused.code).toBe("not_found");
  expect((await other.call<Refused>("push_device_remove", { deviceId: made.device.deviceId })).refused.code).toBe("not_found");
  expect((await other.call<PushDevicesListOutput>("push_devices_list")).devices).toEqual([]);
  expect(await sam.call<{ badge: number }>("push_badge")).toEqual({ badge: 2 });
  // Its notification switches (the hub's push_devices.notify): none kept, so every one is on.
  expect(await db.admin`select notify from push_devices where team_id = ${a} and device_id = ${made.device.deviceId}`).toEqual([{ notify: null }]);
});

test("a notification is sealed to each phone and posted once, though both instances hear its event", async () => {
  await register(sam, "token-sam-2", tablet, "Tablet");
  await both(a);
  posted.length = 0;
  await event(db, a, "workstream.state", { at: "2025-01-06T12:00:00.000Z", type: "workstream.state", machineId: "m1", projectId: "p1", summary: "W1 stopped", data: { state: "stopped" } });
  await both(a);
  expect(posted.map((p) => p.body.token).sort()).toEqual(["token-sam", "token-sam-2"]);
  expect(posted.every((p) => p.auth === null)).toBe(true);
  const opened = JSON.parse(new TextDecoder().decode(openSealed(phone, Buffer.from(posted.find((p) => p.body.token === "token-sam")?.body.ciphertext as string, "base64")) as Uint8Array));
  // No more than the hub's payload: what kind, the project's title, the summary, where, when, the badge.
  expect(opened).toEqual({ v: 1, kind: "order", title: "Ship the cloud", body: "W1 stopped", hub: "https://a.fleetd.test", machineId: "m1", projectId: "p1", badge: 2, at: "2025-01-06T12:00:00.000Z" });
  // Nothing more for the same event, from either instance.
  await both(a);
  expect(posted.length).toBe(2);
  // Another team's events reach none of these phones.
  await event(db, b, "workstream.state", { at: "2025-01-06T12:00:00.000Z", type: "workstream.state", machineId: "m1", projectId: "p1", summary: "W1 stopped", data: { state: "stopped" } });
  await both(b);
  expect(posted.length).toBe(2);
});

test("the relay's key is kept sealed to the team and sent as its bearer; pushes turn off and back on", async () => {
  // Sealed to the team's box key, as `fleetd push-relay set` does with hub_info's boxPubKey.
  const box = await one.service.db.transaction(a, (tx) => boxPublicKey({ tx, service: one.service }));
  const sealed = Buffer.from(seal(new Uint8Array(Buffer.from(box, "base64")), new TextEncoder().encode("relay-key-1\n"))).toString("base64");
  expect((await ana.call<Refused>("push_relay_set", { url: relayUrl, key: sealed })).refused.code).toBe("forbidden");
  expect(await sam.call<PushRelaySetOutput>("push_relay_set", { url: relayUrl, key: sealed })).toEqual({ default: false, key: true, url: relayUrl });
  const [row] = await db.admin<{ key_sealed: string }[]>`select key_sealed from push_relay where team_id = ${a}`;
  expect(row?.key_sealed).not.toContain("relay-key-1");
  expect(row?.key_sealed).not.toBe(sealed);
  expect((await sam.call<Refused>("push_relay_set", { url: relayUrl, key: Buffer.from("not sealed").toString("base64") })).refused.code).toBe("invalid");
  posted.length = 0;
  await event(db, a, "workstream.state", { at: "2025-01-06T12:00:00.000Z", type: "workstream.state", machineId: "m1", projectId: "p1", summary: "W2 stopped", data: { state: "stopped" } });
  await both(a);
  expect(posted.map((p) => p.auth)).toEqual(["Bearer relay-key-1", "Bearer relay-key-1"]);
  // Off: nothing is posted, and phones are told so.
  expect(await sam.call<PushRelaySetOutput>("push_relay_set", { url: "" })).toEqual({ default: false, key: false });
  expect((await sam.call<PushDevicesListOutput>("push_devices_list")).relay).toBe(false);
  posted.length = 0;
  await event(db, a, "workstream.state", { at: "2025-01-06T12:00:00.000Z", type: "workstream.state", machineId: "m1", projectId: "p1", summary: "W3 stopped", data: { state: "stopped" } });
  await both(a);
  expect(posted).toEqual([]);
  await sam.call("push_relay_set", { url: relayUrl });
});

test("a removed person's phones go with them", async () => {
  await register(ana, "token-ana", randomBytes(32));
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    // The people area's removal, which runs every area's forgetting in its transaction.
    await removePerson(tx as never, "p_ana", undefined, clock.now());
  });
  expect(await db.admin`select 1 from push_devices where team_id = ${a} and person_id = 'p_ana'`).toEqual([]);
  expect((await db.admin`select 1 from push_devices where team_id = ${a}`).length).toBe(2);
});

test("a relay inside the service's network is refused, by address or by the name it resolves to", async () => {
  for (const on of [one, two]) fetchSeam(on.service).resolve = async (host) => (host === "relay.inside.test" ? ["10.0.0.5"] : host === "localhost" ? ["::1"] : ["127.0.0.1"]);
  const named = await sam.call<Refused>("push_relay_set", { url: "https://user:pass@push.example.test" });
  expect(named.refused).toMatchObject({ code: "invalid", message: "A relay address carries no user name or password." });
  for (const url of ["http://10.0.0.1:4795", "http://169.254.169.254", "http://[fd00:ec2::254]", "http://localhost:4795", "https://relay.inside.test"]) {
    const refused = await sam.call<Refused>("push_relay_set", { url });
    expect(refused.refused?.code).toBe("invalid");
    expect(refused.refused?.message).toContain("is a private or internal address");
  }
  expect(await sam.call<PushRelaySetOutput>("push_relay_set", { url: relayUrl })).toEqual({ default: false, key: false, url: relayUrl });
});

test("a relay inside the network takes pushes only where the start says so", async () => {
  // As the service runs: nothing private is let through.
  const kept = [one, two].map((on) => ({ ...fetchSeam(on.service) }));
  const as = new Map([one, two].map((on) => [on.service, Object.create(on.service) as Service]));
  for (const on of [one, two]) Object.assign(fetchSeam(on.service), { allow: undefined, resolve: undefined });
  for (const own of as.values()) fetchSeam(own).allow = () => true;
  const set = () => sam.call<PushRelaySetOutput & Partial<Refused>>("push_relay_set", { url: relayUrl });
  try {
    expect((await set()).refused?.message).toContain("is a private or internal address");
    callsAs.fill((service) => as.get(service)!);
    expect((await set()).url).toBe(relayUrl);
    posted.length = 0;
    await event(db, a, "workstream.state", { at: "2025-01-06T12:00:00.000Z", type: "workstream.state", machineId: "m1", projectId: "p1", summary: "W4 stopped", data: { state: "stopped" } });
    await both(a);
    expect(posted.map((p) => p.body.token).sort()).toEqual(["token-sam", "token-sam-2"]);
  } finally {
    callsAs.fill((service) => service);
    for (const [i, on] of [one, two].entries()) Object.assign(fetchSeam(on.service), { allow: undefined, resolve: undefined }, kept[i]);
  }
});
