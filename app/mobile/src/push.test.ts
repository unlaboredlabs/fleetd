// Push against a fake hub and fake OS (real APNs and FCM can't be reached from a test): the hub's sealed boxes, what
// shows for them, registering and re-registering on a new token, tap routing and signing out.
import nacl from "tweetnacl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeHub } from "./hub/fake";
import fixture from "./push.fixture.json";
import { HubClient, READY_TIMEOUT_MS } from "./hub/client";
import { act, androidShown, CATEGORIES, categoryOf, openPayload, withHub, type PushDeps, type PushPayload } from "./push";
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

  it("carry the icon's number alone to an Android phone, with nothing to show", () => {
    expect(androidShown({ c: sealedJson({ v: 1, kind: "badge", title: "", body: "", hub: "", badge: 0, at: "" }) }, keys)).toMatchObject({ badge: 0, payload: { kind: "badge" } });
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

  it("send a reply as the member the workspace names on that link, and as before when it names none", async () => {
    for (const me of ["p_samsamsa", undefined]) {
      const hub = fakeHub();
      const out = act({ t: "reply", key: "devbox/app", text: "on it" }, push, { hub: "http://devbox:4790", key: "fld_phone", transport: hub.transport }, () => "c1");
      hub.ready(undefined, me);
      await flush();
      const input = (calls(hub, "chat_send")[0] as { input: Record<string, unknown> }).input;
      expect(input).toMatchObject({ text: "on it", clientRequestId: "c1" });
      expect(input["by"]).toBe(me);
      hub.answer("chat_send", {});
      await flush();
      hub.answer("push_badge", { badge: 0 });
      expect(await out).toEqual({ followUp: null, badge: 0 });
    }
  });

  it("reuses a live app HubClient without opening a second socket", async () => {
    const hub = fakeHub();
    const client = new HubClient({ hub: "http://devbox:4790", key: "fld_phone", transport: hub.transport, emit: () => undefined });
    client.start();
    hub.ready();
    expect(hub.links).toHaveLength(1);

    const out = act(
      { t: "approve", requestId: "Q3", route },
      push,
      { hub: "http://devbox:4790", key: "fld_phone", transport: hub.transport, liveClient: () => client, chats: () => ({ muted: [{ machineId: "devbox", projectId: "ada" }], unread: [] }) },
      () => "c1",
    );
    await flush();
    expect(hub.links).toHaveLength(1);
    hub.answer("approval_answer", { request: { requestId: "Q3", state: "approved" } });
    await flush();
    // The number it asks for is this phone's: without the chats muted here.
    expect(calls(hub, "push_badge")).toMatchObject([{ input: { chats: { muted: [{ machineId: "devbox", projectId: "ada" }], unread: [] } } }]);
    hub.answer("push_badge", { badge: 1 });
    expect(await out).toEqual({ followUp: { title: "app", body: "Approved: Push the fix: git push", route }, badge: 1 });
    client.stop();
  });

  it("closes its background socket once finished so nothing keeps reconnecting", async () => {
    vi.useFakeTimers();
    try {
      const hub = fakeHub();
      const link = { hub: "http://devbox:4790", key: "fld_phone", transport: hub.transport };
      const out = withHub(link, (c) => c.call("push_badge", {}));
      await flush();
      hub.ready();
      await flush();
      hub.answer("push_badge", { badge: 3 });
      expect(await out).toEqual({ ok: true, value: { ok: true, output: { badge: 3 } } });
      expect(hub.links).toHaveLength(1);
      // Even if a disconnect arrives later and time passes, the stopped client never dials again.
      expect(hub.links[0]?.closed).toBe(true);
      hub.links[0]?.close(1006);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(hub.links).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
