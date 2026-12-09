// Push against a fake hub and fake OS (real APNs and FCM can't be reached from a test): the hub's sealed boxes, what
// shows for them, registering and re-registering on a new token, tap routing and signing out.
import nacl from "tweetnacl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeHub } from "./hub/fake";
import fixture from "./push.fixture.json";
import { READY_TIMEOUT_MS } from "./hub/client";
import {
  act,
  androidShown,
  CATEGORIES,
  categoryOf,
  chatAt,
  openPayload,
  tapRoute,
  type PushDeps,
  type PushPayload,
} from "./push";
import { routeFrom, routeOf, shownOf } from "./pushPayload";
import { tappedStack } from "./tapped";
import { fromBase64, keyPairOf, seal, toBase64, type KeyPair } from "./seal";
import { Session } from "./session";

const keys = keyPairOf(fromBase64(fixture.secretKey)!);
const [message, approval] = fixture.cases;
const sealedJson = (json: unknown, to: KeyPair = keys) => toBase64(seal(new TextEncoder().encode(JSON.stringify(json)), to.publicKey));

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("the hub's sealed boxes", () => {
  it("show nothing on Android unless they open with this phone's keys", () => {
    expect(androidShown({ c: message!.ciphertext }, keys)).toMatchObject({ title: "Ada", body: "Your flight moved to 9:40." });
    expect(androidShown({ data: { c: message!.ciphertext } }, keys)).not.toBeNull();
    // Anyone with the token can post to the public relay: what they seal to another key, or send unsealed, shows nothing.
    const stranger = nacl.box.keyPair();
    expect(androidShown({ c: sealedJson({ v: 1, kind: "message", title: "Bank", body: "Call us", hub: "", at: "" }, stranger) }, keys)).toBeNull();
    expect(androidShown({ c: toBase64(new TextEncoder().encode('{"v":1,"title":"Bank","body":"Call us"}')) }, keys)).toBeNull();
    expect(androidShown({ c: "not base64!" }, keys)).toBeNull();
    expect(androidShown({ title: "Bank", body: "Call us" }, keys)).toBeNull();
    expect(androidShown({ c: message!.ciphertext }, null)).toBeNull();
    expect(androidShown({ c: sealedJson({ v: 2, kind: "message", title: "Ada", body: "Hi", hub: "", at: "" }) }, keys)).toBeNull();
  });

  it("open with the phone's secret key, whose public key is the one the hub sealed to", () => {
    expect(toBase64(keys.publicKey)).toBe(fixture.publicKey);
    expect(openPayload(message!.ciphertext, keys)).toEqual(JSON.parse(message!.plaintext));
    expect(openPayload(approval!.ciphertext, keys)).toMatchObject({ kind: "approval", body: "Send an email to landlord@example.com — naïve café ✓", requestId: "Q7", urgent: true });
  });

  it("don't open with another key, cut or changed", () => {
    expect(openPayload(message!.ciphertext, nacl.box.keyPair())).toBeNull();
    const bytes = fromBase64(message!.ciphertext)!;
    bytes[60] = bytes[60]! ^ 1;
    expect(openPayload(toBase64(bytes), keys)).toBeNull();
    expect(openPayload(toBase64(bytes.subarray(0, 40)), keys)).toBeNull();
    expect(openPayload("not base64!", keys)).toBeNull();
  });

  it("don't open a newer version's, and show an unknown kind as an alert", () => {
    expect(openPayload(sealedJson({ v: 2, kind: "message", title: "Ada", body: "Hi", hub: "", at: "" }), keys)).toBeNull();
    expect(openPayload(sealedJson({ v: 1, kind: "poll", title: "Ada", body: "Hi", hub: "", at: "" }), keys)?.kind).toBe("alert");
  });
});

const fakeOs = (first: string | null = "a1b2c3") => {
  let token = first;
  const listeners = new Set<(token: string) => void>();
  const saved: string[] = [];
  const deps: PushDeps = {
    platform: "ios",
    deviceName: "Ada's iPhone",
    keys: async () => keys,
    token: async () => token,
    onToken: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    saveDevice: async (id) => void saved.push(id),
    loadDevice: async () => saved.at(-1) ?? null,
  };
  const newToken = (t: string) => {
    token = t;
    listeners.forEach((l) => l(t));
  };
  return { deps, saved, newToken, listeners };
};

const device = (deviceId: string) => ({ device: { deviceId, platform: "ios", name: "Ada's iPhone", createdAt: "2026-10-28T10:00:00Z" }, relay: true });
const calls = (hub: ReturnType<typeof fakeHub>, tool: string) => hub.links.flatMap((l) => l.sent).filter((m) => m.t === "call" && m.tool === tool);
const registers = (hub: ReturnType<typeof fakeHub>) => calls(hub, "push_device_register");

describe("registering the phone", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends its platform, token, public key and name, and keeps the hub's id for it", async () => {
    const hub = fakeHub();
    const os = fakeOs();
    const session = new Session({ hub: "http://devbox:4790", key: "fld_abcdefxyz", transport: hub.transport, push: os.deps });
    session.start();
    hub.ready();
    await flush();
    expect(registers(hub)).toMatchObject([{ input: { platform: "ios", token: "a1b2c3", publicKey: fixture.publicKey, name: "Ada's iPhone" } }]);
    hub.answer("push_device_register", device("pd_aaaaaaaa"));
    await flush();
    expect(os.saved).toEqual(["pd_aaaaaaaa"]);
    session.stop();
    expect(os.listeners.size).toBe(0);
  });

  it("sends this phone's switches with it, and sends them again once one changes", async () => {
    const hub = fakeHub();
    const os = fakeOs();
    let switches = { needsMe: true, finished: true, machineOffline: true };
    const session = new Session({ hub: "http://devbox:4790", key: "fld_abcdefxyz", transport: hub.transport, push: { ...os.deps, notify: () => switches } });
    session.start();
    hub.ready();
    await flush();
    hub.answer("push_device_register", device("pd_aaaaaaaa"));
    await flush();
    switches = { ...switches, finished: false };
    session.registerPush();
    await flush();
    expect(registers(hub).map((m) => (m.input as { notify?: unknown }).notify)).toEqual([
      { needsMe: true, finished: true, machineOffline: true },
      { needsMe: true, finished: false, machineOffline: true },
    ]);
    session.stop();
  });
});

describe("Disconnect", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("removes the phone's push registration, then revokes its own key", async () => {
    const hub = fakeHub();
    const os = fakeOs();
    await os.deps.saveDevice("pd_aaaaaaaa");
    const session = new Session({ hub: "http://devbox:4790", key: "fld_abcdefxyz", transport: hub.transport, push: os.deps });
    session.start();
    hub.ready();
    const out = session.signOut();
    await flush();
    expect(calls(hub, "push_device_remove")).toMatchObject([{ input: { deviceId: "pd_aaaaaaaa" } }]);
    hub.answer("push_device_remove", device("pd_aaaaaaaa"));
    await flush();
    const person = { personId: "pr_ada", name: "Ada" };
    const key = (keyId: string, prefix: string, who = person) => ({ keyId, prefix, kind: "human", name: keyId, grants: [], createdAt: "2026-10-28T10:00:00Z", person: who });
    hub.answer("people_list", {
      me: "pr_ada",
      people: [],
      invites: [],
      devices: [key("k1", "fld_qqqqqq"), key("k2", "fld_abcdef", { personId: "pr_bob", name: "Bob" }), key("k3", "fld_abcdef")],
    });
    await flush();
    expect(calls(hub, "device_revoke")).toMatchObject([{ input: { keyId: "k3" } }]);
    hub.answer("device_revoke", { device: key("k3", "fld_abcdef") });
    expect(await out).toEqual({ ok: true });
  });
});

describe("a notification's buttons", () => {
  const base = { v: 1, title: "app", hub: "http://devbox:4790", machineId: "devbox", projectId: "app", at: "2026-10-29T08:00:00.000Z" } as const;
  const push: PushPayload = { ...base, kind: "approval", body: "Push the fix: git push", requestId: "Q3", category: "approve", badge: 2 };
  const deploy: PushPayload = { ...base, kind: "approval", body: "Ship it: ./deploy.sh prod", requestId: "Q4", category: "review", urgent: true };
  const route = { t: "approval", requestId: "Q3", key: "devbox/app" } as const;

  it("are Approve and Deny, unlocked first, only where the hub marked them; money or irreversible is reviewed in the app", () => {
    expect(categoryOf(push)).toBe("fleetd.approve");
    expect(categoryOf(deploy)).toBe("fleetd.review");
    // Whatever an urgent one says, it shows its full card first (D183/D193).
    expect(categoryOf({ ...deploy, category: "approve" })).toBe("fleetd.review");
    const { category: _, ...unmarked } = push;
    expect(categoryOf(unmarked)).toBeUndefined();
    expect(CATEGORIES["fleetd.approve"].every((a) => a.options.isAuthenticationRequired && !a.options.opensAppToForeground)).toBe(true);
    expect(CATEGORIES["fleetd.review"]).toEqual([{ identifier: "review", buttonTitle: "Review", options: { opensAppToForeground: true } }]);
    expect(CATEGORIES["fleetd.reply"][0]).toMatchObject({ identifier: "reply", textInput: { submitButtonTitle: "Send" }, options: { isAuthenticationRequired: true } });
  });

  it("approve with the phone's key, say so where the notification was and set the badge", async () => {
    const hub = fakeHub();
    const out = act({ t: "approve", requestId: "Q3", route }, push, { hub: "http://devbox:4790", key: "fld_phone", transport: hub.transport }, () => "c1");
    hub.ready();
    await flush();
    expect(calls(hub, "approval_answer")).toMatchObject([{ input: { requestId: "Q3", decision: "approve" } }]);
    hub.answer("approval_answer", { request: { requestId: "Q3", state: "approved" } });
    await flush();
    hub.answer("push_badge", { badge: 1 });
    expect(await out).toEqual({ followUp: { title: "app", body: "Approved: Push the fix: git push", route }, badge: 1 });
    expect(hub.link.closed).toBe(true);
  });

  it("wait for the hub's answer on a slow link, never calling an answer it took one it didn't", async () => {
    vi.useFakeTimers();
    try {
      const hub = fakeHub();
      const out = act({ t: "approve", requestId: "Q3", route }, push, { hub: "http://devbox:4790", key: "fld_phone", transport: hub.transport }, () => "c1");
      // The link comes up late (cellular, from the lock screen), and the hub takes its time to answer.
      await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 2000);
      hub.ready();
      await vi.advanceTimersByTimeAsync(5000);
      hub.answer("approval_answer", { request: { requestId: "Q3", state: "approved" } });
      await vi.advanceTimersByTimeAsync(0);
      hub.answer("push_badge", { badge: 1 });
      expect(await out).toEqual({ followUp: { title: "app", body: "Approved: Push the fix: git push", route }, badge: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never approve money or an irreversible command from the notification: it asks to open the app", async () => {
    const hub = fakeHub();
    const r = { t: "approval", requestId: "Q4", key: "devbox/app" } as const;
    const out = await act({ t: "approve", requestId: "Q4", route: r }, { ...deploy, category: "approve" }, { hub: "http://devbox:4790", key: "fld_phone", transport: hub.transport }, () => "c1");
    expect(hub.links).toEqual([]);
    expect(out).toEqual({ followUp: { title: "app", body: "Open fleetd to review it on its full card: Ship it: ./deploy.sh prod", route: r } });
  });
});

describe("tapping a mention push notification", () => {
  it("opens that chat straight at the mentioned message on iOS (sealed) and Android (posted route)", () => {
    const mention: PushPayload = {
      v: 1,
      kind: "message",
      title: "Shop",
      body: "Ada mentioned you: @Sam can you check checkout?",
      hub: "http://devbox:4790",
      machineId: "devbox",
      projectId: "shop",
      messageId: "m42",
      category: "reply",
      at: "2026-12-09T21:00:00.000Z",
    };
    const sealed = sealedJson(mention);
    // iOS: Notification Service Extension keeps `c` in APNs userInfo; tapRoute opens it and preserves messageId.
    const iosRoute = tapRoute({}, { c: sealed }, keys);
    expect(iosRoute).toEqual({ t: "chat", key: "devbox/shop", messageId: "m42" });

    // Android: background task posts shownOf(payload).route; routeFrom preserves messageId.
    const androidRoute = routeFrom(shownOf(mention).route);
    expect(androidRoute).toEqual({ t: "chat", key: "devbox/shop", messageId: "m42" });

    // Routing lands on Chat with both key and messageId.
    const at = chatAt(routeOf(mention)!, undefined, true);
    expect(at).toEqual({ key: "devbox/shop", messageId: "m42" });
    const stack = tappedStack([{ key: "h1", name: "Home" }], at!, 7);
    expect(stack.routes[1]).toEqual({ name: "Chat", params: { key: "devbox/shop", messageId: "m42", tap: 7 } });
  });
});
