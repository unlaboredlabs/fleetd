// The push relay against fake APNs and FCM servers on this machine (keys made here): what it sends each, and how it
// answers a hub for what they say (crates/fleetd/src/push_relay/tests.rs's cases).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { Apns, Fcm, Relay, router } from "../src/push_relay/index.ts";

const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const p8 = ec.privateKey.export({ format: "pem", type: "pkcs8" }).toString();

type Seen = { path: string; headers: Record<string, string>; body: string };
const seen: Seen[] = [];
let apnsAnswer: { status: number; reason?: string } = { status: 200 };
let fcmAnswer: { status: number; body?: unknown } = { status: 200 };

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
    if (url.pathname === "/token") return Response.json({ access_token: "ya29.test", expires_in: 3600 });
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

});
