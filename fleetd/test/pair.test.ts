import { expect, test } from "bun:test";
import { pairCodes, RedeemError, CODE_TTL_MS, INVITE_TTL_MS, MAC_CODE_TTL_MS } from "../src/hub/pair/codes.ts";
import { Limiter, bucket, macPair, pair, pairLook } from "../src/hub/pair/http.ts";
import { phoneHubUrl } from "../src/hub/pair/urls.ts";
import { clientOf } from "../src/hub/http/client.ts";
import type { RouteContext } from "../src/hub/http/route.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { eventsOf, refusal, testHub } from "./people-kit.ts";

const ctx = (hub: Hub, ip = "100.64.0.1") => ({ hub, ip, params: {} }) as unknown as RouteContext;
const post = (path: string, body: unknown, host = "devbox:4790", headers: Record<string, string> = {}) =>
  new Request(`http://${host}${path}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { host, ...headers } });

test("a code redeems once, keeps its role, and expires after fifteen minutes", () => {
  const { hub, clock } = testHub();
  const codes = pairCodes(hub);
  const minted = codes.create("laptop", "operate");
  const stored = hub.db.all<{ hash: string }>("SELECT hash FROM pair_codes")[0]?.hash;
  expect(stored).not.toBe(minted.code.replace("-", ""));
  expect(codes.redeem(minted.code.toLowerCase().replace("-", ""))).toEqual({ name: "laptop", role: "operate" });
  expect(() => codes.redeem(minted.code)).toThrow(RedeemError);
  const late = codes.create(undefined, "admin");
  clock.advance(CODE_TTL_MS);
  try {
    codes.redeem(late.code);
    throw new Error("redeemed");
  } catch (error) {
    expect((error as RedeemError).kind).toBe("expired");
  }
});

test("five failures in a minute block that address, an IPv6 /64 counts together", () => {
  const limiter = new Limiter();
  for (let at = 0; at < 5; at++) {
    expect(limiter.blocked("100.64.0.1", at * 1000)).toBe(false);
    limiter.failed("100.64.0.1", at * 1000);
  }
  expect(limiter.blocked("100.64.0.1", 5000)).toBe(true);
  expect(limiter.blocked("100.64.0.2", 5000)).toBe(false);
  expect(limiter.blocked("100.64.0.1", 60_000)).toBe(false);
  const v6 = new Limiter();
  for (let i = 0; i < 5; i++) v6.failed(`2001:db8:1:2::${(i + 1).toString(16)}`, 0);
  expect(v6.blocked("2001:db8:1:2:ffff::9", 0)).toBe(true);
  expect(v6.blocked("2001:db8:1:3::1", 0)).toBe(false);
  for (let i = 0; i < 5; i++) v6.failed("::ffff:100.64.0.9", 0);
  expect(v6.blocked("100.64.0.9", 0)).toBe(true);
  expect(bucket("::ffff:10.0.0.1")).toBe("10.0.0.1");
});

test("behind a proxy on the workspace's machine, wrong codes count against the client the proxy names, not against everyone", async () => {
  // As the install page sets it up: the workspace on loopback, told its address, a proxy in front on the same machine.
  const { hub } = testHub({ url: "https://fleet.example.com" });
  const wrong = async (forwarded: string | undefined, peer = "127.0.0.1", h = hub) =>
    ((await pair(post("/pair", { code: "AAAA-AAAA" }, "fleet.example.com", forwarded === undefined ? {} : { "x-forwarded-for": forwarded }), ctx(h, peer))) as Response).status;
  for (let i = 0; i < 5; i++) expect(await wrong("203.0.113.5")).toBe(401);
  expect(await wrong("203.0.113.5")).toBe(429);
  // Everyone else still pairs: a code of theirs is taken, and their own wrong ones count for them alone.
  expect(await wrong("198.51.100.7")).toBe(401);
  const minted = pairCodes(hub).create(undefined, "admin");
  const paired = (await pair(post("/pair", { code: minted.code }, "fleet.example.com", { "x-forwarded-for": "198.51.100.8" }), ctx(hub, "127.0.0.1"))) as Response;
  expect(paired.status).toBe(200);
  // Only the entry the proxy itself wrote counts, the last: what a client put before it names nobody.
  expect(await wrong("192.0.2.1, 203.0.113.5")).toBe(429);
  expect(await wrong("203.0.113.5, 192.0.2.44")).toBe(401);
  // What the header can't say counts as the peer, as before: no header, or something that isn't an address.
  const req = (forwarded?: string) => post("/pair", {}, "fleet.example.com", forwarded === undefined ? {} : { "x-forwarded-for": forwarded });
  expect([undefined, "", "unknown", "203.0.113.5:4711", "203.0.113.5, "].map((f) => clientOf(hub, req(f), "127.0.0.1"))).toEqual(Array(5).fill("127.0.0.1"));
  expect(["::1", "::ffff:127.0.0.1"].map((peer) => clientOf(hub, req("2001:db8::7"), peer))).toEqual(["2001:db8::7", "2001:db8::7"]);
  expect(clientOf(hub, req("203.0.113.5"), undefined)).toBeUndefined();
  // The Mac's code counts the same way.
  const mac = async (forwarded: string) =>
    ((await macPair(post("/pair/mac", { code: "000000" }, "fleet.example.com", { "x-forwarded-for": forwarded }), ctx(hub, "127.0.0.1"))) as Response).status;
  expect([await mac("203.0.113.5"), await mac("198.51.100.99")]).toEqual([429, 401]);
  // A request that didn't come through the proxy (its peer isn't this machine) counts as its peer, whatever it says.
  for (let i = 0; i < 5; i++) expect(await wrong(`192.0.2.${i}`, "100.64.0.9")).toBe(401);
  expect(await wrong("192.0.2.200", "100.64.0.9")).toBe(429);
  // So does every request to a workspace that isn't behind one: listening beyond this machine, or told no address.
  for (const direct of [testHub({ url: "http://devbox:4790", host: "0.0.0.0" }).hub, testHub().hub]) {
    for (let i = 0; i < 5; i++) expect(await wrong(`192.0.2.${i}`, "127.0.0.1", direct)).toBe(401);
    expect(await wrong("192.0.2.200", "127.0.0.1", direct)).toBe(429);
  }
});

test("POST /pair trades a code for a human key of the owner, says where the workspace is, and logs key.paired", async () => {
  const { hub } = testHub({ url: "http://devbox:4790" });
  const minted = pairCodes(hub).create(undefined, "admin");
  const res = (await pair(post("/pair", { code: minted.code, deviceName: " phone\u0007 " }), ctx(hub))) as Response;
  expect(res.status).toBe(200);
  const body = (await res.json()) as { key: string; hubUrl: string; hubName: string };
  expect(body.hubUrl).toBe("http://devbox:4790");
  expect(body.hubName).toStartWith("fleetd-");
  const caller = hub.auth.verify(body.key);
  expect(caller.kind).toBe("human");
  expect(caller.name).toBe("phone");
  expect(caller.person?.personId).toMatch(/^p_/);
  const [paired] = eventsOf(hub, "key.paired");
  expect(paired?.summary).toBe("phone paired with the workspace");
  expect(paired?.data).toEqual({ keyId: caller.keyId, deviceName: "phone", personId: caller.person?.personId, inviteId: null });

  const again = (await pair(post("/pair", { code: minted.code }), ctx(hub))) as Response;
  expect(again.status).toBe(401);
  expect(await again.json()).toEqual({
    code: "pair_code_invalid",
    message: "This pairing code was already used, or isn't one this workspace made.",
    fix: "Run `fleetd pair` on the workspace's machine for a new code, or ask whoever invited you for a new invite.",
  });
  const bad = (await pair(post("/pair", "{}"), ctx(hub))) as Response;
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { message: string }).message).toBe(
    'expected {"code": "XXXX-XXXX", "deviceName": "…"}: missing field `code`',
  );
  for (let i = 0; i < 4; i++) await pair(post("/pair", { code: "0000-0000" }), ctx(hub));
  const limited = (await pair(post("/pair", { code: "0000-0000" }), ctx(hub))) as Response;
  expect(limited.status).toBe(429);
});

test("an admin's Mac code trades once at /pair/mac for an enroll token, and refuses another computer first", async () => {
  const { hub, call, device } = testHub({ url: "http://devbox:4790" });
  const admin = device();
  const out = await call<{ code: string; machineId: string; hubUrl: string }>(admin, "mac_code_create", {});
  expect(out.code).toMatch(/^\d{6}$/);
  expect(out.machineId).toBe("mac");
  expect(out.hubUrl).toBe("http://devbox:4790");
  expect(await call(admin, "mac_code_status", { code: out.code })).toEqual({ state: "open" });

  hub.db.conn.run("INSERT INTO node_keys (machine_id, pub_key, fingerprint) VALUES ('mac', 'k', 'theirs')");
  const other = (await macPair(post("/pair/mac", { code: out.code, fingerprint: "ours" }), ctx(hub))) as Response;
  expect(other.status).toBe(409);
  expect(((await other.json()) as { code: string }).code).toBe("mac_other_computer");
  expect(await call(admin, "mac_code_status", { code: out.code })).toEqual({ state: "open" });

  const res = (await macPair(post("/pair/mac", { code: `${out.code.slice(0, 3)} ${out.code.slice(3)}`, fingerprint: "theirs" }), ctx(hub))) as Response;
  expect(res.status).toBe(200);
  const body = (await res.json()) as { machineId: string; token: string; existing: boolean; version: string };
  expect(body.machineId).toBe("mac");
  expect(body.token).toStartWith("fle_");
  // The join code it gets is one made for the agents' Mac.
  expect(hub.auth.nodes.madeForMac(body.token)).toBe(true);
  expect(hub.auth.nodes.madeForMac(hub.auth.nodes.createEnrollToken("builder", "test").token)).toBe(false);
  expect(body.existing).toBe(false);
  expect(await call(admin, "mac_code_status", { code: out.code })).toEqual({ state: "used" });
  expect((await refusal(call(device([{ role: "operate", machines: "*" }]), "mac_code_create", {}))).code).toBe("forbidden");
});

test("pairing reads at most 4 KiB of a body, its length told ahead or not", async () => {
  const { hub } = testHub();
  const padded = (code: string, size: number) => JSON.stringify({ code }).padEnd(size, " ");
  const streamed = (path: string, text: string) => {
    const bytes = new TextEncoder().encode(text);
    let read = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(to) {
        if (read >= bytes.byteLength) return to.close();
        to.enqueue(bytes.slice(read, (read += 1024)));
      },
    }, { highWaterMark: 0 });
    return { request: new Request(`http://devbox:4790${path}`, { method: "POST", body }), read: () => read };
  };
  for (const [path, route, code] of [
    ["/pair/look", pairLook, () => pairCodes(hub).create("laptop", "operate").code],
    ["/pair", pair, () => pairCodes(hub).create("laptop", "operate").code],
    ["/pair/mac", macPair, () => "000000"],
  ] as const) {
    const ask = async (request: Request) => (await route(request, ctx(hub))) as Response;
    const over = await ask(post(path, padded(code(), 4097)));
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ code: "invalid", message: expect.stringContaining("the body is over 4096 bytes") });
    const long = streamed(path, padded(code(), 64 * 1024));
    expect((await ask(long.request)).status).toBe(400);
    expect(long.read()).toBeLessThanOrEqual(6 * 1024);
    // One of 4 KiB is read: a right code is taken, a Mac's wrong one refused as wrong.
    expect((await ask(post(path, padded(code(), 4096)))).status).not.toBe(400);
  }
});

test("wrong Mac codes close the open one at the tenth, and a new code revokes the old", () => {
  const { hub } = testHub();
  const codes = pairCodes(hub);
  const first = codes.createMac("mac");
  const second = codes.createMac("mac");
  expect(codes.macState(first.code === second.code ? "000000x" : first.code)).toBe(first.code === second.code ? undefined : "revoked");
  for (let i = 0; i < 10; i++) codes.failedMac();
  expect(codes.macState(second.code)).toBe("closed");
  expect(codes.openMac()).toBeUndefined();
  const third = codes.createMac("mac");
  expect(codes.openMac()?.machineId).toBe("mac");
  expect(codes.revokeMac(codes.openMac()?.id as string)).toBe("mac");
  expect(codes.macState(third.code)).toBe("revoked");
  const fourth = codes.createMac("mac");
  (hub.clock as unknown as { advance(ms: number): void }).advance(MAC_CODE_TTL_MS);
  expect(codes.macState(fourth.code)).toBe("expired");
});

test("phoneHubUrl returns configured or app URL directly without probing tailnet", async () => {
  const { hub: withUrl } = testHub({ url: "https://fleet.example.com/", host: "0.0.0.0" });
  expect(await phoneHubUrl(withUrl, undefined)).toBe("https://fleet.example.com");
  const { hub: anyHost } = testHub({ host: "0.0.0.0" });
  expect(await phoneHubUrl(anyHost, "http://100.64.0.9:4790/")).toBe("http://100.64.0.9:4790");
});

test("an invite says who sent it, where to and as what before anyone joins, and burns nothing", async () => {
  const { hub, clock, device, call } = testHub();
  const owner = device();
  const look = async (code: string, ip?: string) => {
    const res = (await pairLook(post("/pair/look", { code }), ctx(hub, ip))) as Response;
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const by = (await call<{ people: { name: string }[] }>(owner, "people_list", {})).people[0]?.name as string;
  const max = await call<{ code: string; invite: { inviteId: string } }>(owner, "invite_create", { name: "Max", workspace: " Lantern Workshop " });
  const invite = { kind: "invite", person: "Max", role: "member", own: false, invitedBy: by, workspace: "Lantern Workshop" };
  expect(await look(max.code)).toEqual({ status: 200, body: { ...invite, state: "open" } });
  expect(await look(max.code.toLowerCase())).toEqual({ status: 200, body: { ...invite, state: "open" } });
  expect(((await pair(post("/pair", { code: max.code }), ctx(hub))) as Response).status).toBe(200);
  expect((await look(max.code)).body).toEqual({ ...invite, state: "used" });
  // An older app's invite carries no name for the workspace; one taken back, or past its week, says so.
  const nia = await call<{ code: string; invite: { inviteId: string } }>(owner, "invite_create", { name: "Nia", role: "admin" });
  expect((await look(nia.code)).body).toEqual({ kind: "invite", state: "open", person: "Nia", role: "admin", own: false, invitedBy: by });
  await call(owner, "invite_revoke", { inviteId: nia.invite.inviteId });
  expect((await look(nia.code)).body.state).toBe("revoked");
  const late = await call<{ code: string }>(owner, "invite_create", { name: "Ola" });
  clock.advance(INVITE_TTL_MS);
  expect((await look(late.code)).body.state).toBe("expired");
  // A code from `fleetd pair` is only a code, and one this workspace never made is a wrong one, five a minute.
  expect((await look(pairCodes(hub).create(undefined, "admin").code)).body).toEqual({ kind: "code" });
  for (let i = 0; i < 5; i++) expect((await look("AAAA-AAAA", "100.64.0.7")).status).toBe(401);
  expect((await look(late.code, "100.64.0.7")).status).toBe(429);
});
