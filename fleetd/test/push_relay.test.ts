// The push relay against fake APNs and FCM servers on this machine (keys made here): what it sends each, and how it
// answers a hub for what they say (crates/fleetd/src/push_relay/tests.rs's cases).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Apns, Fcm, Relay, router } from "../src/push_relay/index.ts";

const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const p8 = ec.privateKey.export({ format: "pem", type: "pkcs8" }).toString();

type Seen = { path: string; headers: Record<string, string>; body: string };
const seen: Seen[] = [];
let apnsAnswer: { status: number; reason?: string } = { status: 200 };
let fcmAnswer: { status: number; body?: unknown } = { status: 200 };
let tokenCalls = 0;
let tokenGate: Promise<void> | undefined;

const upstream = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    seen.push({ path: url.pathname, headers: Object.fromEntries(req.headers), body: await req.text() });
    if (url.pathname.startsWith("/3/device/")) {
      return apnsAnswer.reason === undefined
        ? new Response(null, { status: apnsAnswer.status })
        : Response.json({ reason: apnsAnswer.reason }, { status: apnsAnswer.status });
    }
    if (url.pathname === "/token") {
      tokenCalls++;
      if (tokenGate) await tokenGate;
      return Response.json({ access_token: "ya29.test", expires_in: 3600 });
    }
    return Response.json(fcmAnswer.body ?? {}, { status: fcmAnswer.status });
  },
});
const base = `http://127.0.0.1:${upstream.port}`;
const account = JSON.stringify({
  project_id: "fleetd-test",
  client_email: "relay@fleetd-test.iam.example",
  private_key: rsa.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  token_uri: `${base}/token`,
});

let relay: Relay;
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  relay = new Relay(Apns.create(p8, "KEY123", "TEAM456", "sh.fleetd.app", base), Fcm.create(account, base));
  const route = router(relay);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => route(req, s) });
});
afterAll(() => {
  server.stop(true);
  upstream.stop(true);
});

const at = () => `http://127.0.0.1:${server.port}`;
const push = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${at()}/v1/push`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const ios = (token = "a1b2c3", extra: object = {}) => ({ platform: "ios", token, ciphertext: "c2VhbGVk", ...extra });

describe("the push relay", () => {
  test("a push of only the icon's number shows and sounds nothing, and only an iPhone takes one", async () => {
    apnsAnswer = { status: 200 };
    seen.length = 0;
    const res = await push({ platform: "ios", token: "badgeonly", badge: 0 });
    expect(await res.json()).toEqual({ status: "sent" });
    expect(seen.length).toBe(1);
    expect(JSON.parse(seen[0]!.body)).toEqual({ aps: { badge: 0 } });
    expect(seen[0]!.headers).toMatchObject({ "apns-push-type": "alert", "apns-collapse-id": "badge" });
    for (const bad of [
      { platform: "ios", token: "badgeonly", badge: -1 },
      { platform: "ios", token: "badgeonly", badge: 1.5 },
      { platform: "ios", token: "badgeonly", badge: "3" },
      { platform: "android", token: "badgeonly", badge: 3 },
      { platform: "ios", token: "badgeonly" },
    ]) {
      expect((await push(bad)).status).toBe(400);
    }
    expect(seen.length).toBe(1);
  });

  test("an Android phone isn't woken for a push that shows nothing", async () => {
    const priority = async (extra: object) => {
      seen.length = 0;
      expect((await push({ platform: "android", token: "quietly", ciphertext: "c2VhbGVk", ...extra })).status).toBe(200);
      return (JSON.parse(seen.at(-1)!.body) as { message: { android: { priority: string } } }).message.android.priority;
    };
    expect(await priority({ quiet: true })).toBe("normal");
    expect(await priority({})).toBe("high");
    // Only a plain yes makes it quiet.
    expect(await priority({ quiet: "true" })).toBe("high");
  });

  test("one device gets at most 60 pushes a minute", async () => {
    apnsAnswer = { status: 200 };
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await push(ios("ratelimited"))).status;
    expect(last).toBe(429);
  });

  test("with a key, a push without it is refused", async () => {
    relay.key = "relay-secret";
    try {
      const res = await push(ios("k1"));
      expect(res.status).toBe(401);
      expect((await push(ios("k2"), { authorization: "Bearer relay-secret" })).status).toBe(200);
    } finally {
      relay.key = undefined;
    }
  });

  test("concurrent cold FCM pushes coalesce into one OAuth token exchange", async () => {
    const freshFcm = Fcm.create(account, base);
    tokenCalls = 0;
    let release!: () => void;
    tokenGate = new Promise<void>((r) => void (release = r));
    try {
      const pending = Array.from({ length: 10 }, (_, i) =>
        freshFcm.send({ platform: "android", token: `fcm-tok-${i}`, ciphertext: "c2VhbGVk" }),
      );
      // Let all 10 callers enter accessToken() before releasing the single /token response.
      await Promise.resolve();
      release();
      const results = await Promise.all(pending);
      expect(results.every((r) => r.kind === "sent")).toBe(true);
      expect(tokenCalls).toBe(1);
    } finally {
      tokenGate = undefined;
    }
  });

  test("APNs reuses one HTTP/2 connection across concurrent pushes and recovers after session close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-apns-h2-"));
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    const made = Bun.spawnSync([
      "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    ]);
    if (made.exitCode !== 0) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    const cert = readFileSync(certPath);
    const sessions = new Set<ServerHttp2Session>();
    let connections = 0;
    let streams = 0;
    const h2Server = createSecureServer({ key: readFileSync(keyPath), cert });
    h2Server.on("session", (s) => {
      connections++;
      sessions.add(s);
      s.on("close", () => sessions.delete(s));
    });
    h2Server.on("stream", (stream: ServerHttp2Stream) => {
      streams++;
      stream.on("data", () => {});
      stream.on("end", () => {
        stream.respond({ ":status": 200 });
        stream.end();
      });
    });
    await new Promise<void>((r) => h2Server.listen(0, "127.0.0.1", r));
    const port = (h2Server.address() as { port: number }).port;
    const apns = Apns.create(p8, "KEY123", "TEAM456", "sh.fleetd.app", `https://127.0.0.1:${port}`, cert);
    try {
      const batch = await Promise.all(
        Array.from({ length: 12 }, (_, i) => apns.send({ platform: "ios", token: `tok${i}`, ciphertext: "c2VhbGVk" })),
      );
      expect(batch.every((r) => r.kind === "sent")).toBe(true);
      expect(connections).toBe(1);
      expect(streams).toBe(12);

      // Simulate APNs closing the idle pooled session; the next push must transparently reconnect.
      for (const s of sessions) s.destroy();
      await new Promise((r) => setTimeout(r, 10));
      const afterDrop = await apns.send({ platform: "ios", token: "tok-after", ciphertext: "c2VhbGVk" });
      expect(afterDrop).toEqual({ kind: "sent" });
      expect(connections).toBe(2);
      expect(streams).toBe(13);
    } finally {
      apns.close();
      for (const s of sessions) s.destroy();
      await new Promise<void>((r) => h2Server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rate-limit window still enforces per-token cap past 10,000 tracked tokens", () => {
    const r = new Relay(undefined, undefined);
    for (let i = 0; i < 10_050; i++) expect(r.allowToken(`bulk-${i}`)).toBe(true);
    let allowed = 0;
    for (let i = 0; i < 65; i++) if (r.allowToken("hot-token")) allowed++;
    expect(allowed).toBe(60);
  });

});
