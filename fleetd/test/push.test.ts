import { afterAll, expect, test } from "bun:test";
import { openSealed, publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { approvalNotice, badge, Follow, payloadJson, PUSH_PAYLOAD_MAX, run, step, type PushPayload } from "../src/hub/push/index.ts";
import { boxKey } from "../src/hub/auth/box_key.ts";
import { chat } from "../src/hub/chat/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { people } from "../src/hub/people/store.ts";
import { refusal, testHub } from "./people-kit.ts";
import { tempHome } from "./helpers.ts";

/** A fake push relay: answers each push as `answer` says, and keeps what it got. Never the real relay. */
const got: { body: Record<string, string>; auth: string | null }[] = [];
let answer: (token: string) => Record<string, string> = () => ({ status: "sent" });
const relayServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as Record<string, string>;
    got.push({ body, auth: req.headers.get("authorization") });
    return Response.json(answer(body.token as string));
  },
});
const RELAY = `http://127.0.0.1:${relayServer.port}`;
const homes: (() => void)[] = [];
afterAll(() => {
  relayServer.stop(true);
  for (const done of homes) done();
});

function setup() {
  const home = tempHome();
  homes.push(home.done);
  const kit = testHub({ home: home.dir, url: "http://devbox:4790" });
  const owner = kit.device(undefined, people(kit.hub).list(false)[0]?.personId, "phone");
  return { ...kit, owner };
}

const phoneKey = () => {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  return { secret, pub: Buffer.from(publicKeyOf(secret)).toString("base64") };
};

test("a registered phone gets an alert sealed to it, with its badge, and the relay sees only ciphertext", async () => {
  const { hub, call, owner } = setup();
  const phone = phoneKey();
  const reg = await call<{ device: { deviceId: string }; relay: boolean }>(owner, "push_device_register", {
    platform: "ios",
    token: "tok-1",
    publicKey: phone.pub,
    name: "iPhone",
  });
  expect(reg.relay).toBe(true);
  await call(owner, "push_relay_set", { url: `${RELAY}/` });
  got.length = 0;
  events(hub).append({ at: "2026-11-08T10:00:00.000Z", type: "machine.offline", summary: "lab-a is down", attention: "loud" });
  events(hub).append({ at: "2026-11-08T10:00:01.000Z", type: "machine.online", summary: "nothing for a person" });
  const out = await step(hub, new Follow(RELAY), 0);
  expect(out.outcomes).toEqual([[reg.device.deviceId, { kind: "sent" }]]);
  expect(got.length).toBe(1);
  expect(got[0]?.body.token).toBe("tok-1");
  expect(got[0]?.body.platform).toBe("ios");
  expect(got[0]?.auth).toBeNull();
  const plain = openSealed(phone.secret, Buffer.from(got[0]?.body.ciphertext as string, "base64"));
  const payload = JSON.parse(new TextDecoder().decode(plain as Uint8Array)) as PushPayload;
  expect(payload).toMatchObject({ v: 1, kind: "alert", title: "fleetd", body: "lab-a is down", hub: "http://devbox:4790", badge: 0 });
  const listed = await call<{ devices: { lastSentAt?: string }[] }>(owner, "push_devices_list");
  expect(listed.devices[0]?.lastSentAt).toBeDefined();
});

test("the relay's key is sealed to the hub, sent as a bearer, and the default relay refuses a key or plain http", async () => {
  const { hub, call, owner, agent } = setup();
  await call(owner, "push_device_register", { platform: "ios", token: "t", publicKey: phoneKey().pub, name: "p" });
  const sealed = Buffer.from(seal(publicKeyOf(boxKey(hub)), new TextEncoder().encode("relay-secret\n"))).toString("base64");
  expect(await call(owner, "push_relay_set", { url: RELAY, key: sealed })).toEqual({ default: false, key: true, url: RELAY });
  got.length = 0;
  events(hub).append({ at: "2026-11-08T10:00:00.000Z", type: "machine.offline", summary: "x", attention: "loud" });
  await step(hub, new Follow(RELAY), 0);
  expect(got[0]?.auth).toBe("Bearer relay-secret");
  expect((await refusal(call(owner, "push_relay_set", { url: "http://push.fleetd.sh" }))).message).toBe(
    "https://push.fleetd.sh takes pushes over https, without a key.",
  );
  expect((await refusal(call(owner, "push_relay_set", { url: "ftp://x" }))).message).toBe("ftp://x isn't an http(s) URL.");
  expect(await call(owner, "push_relay_set", { url: "https://push.fleetd.sh" })).toEqual({ default: true, key: false, url: "https://push.fleetd.sh" });
  expect(await call(owner, "push_relay_set", { url: "" })).toEqual({ default: false, key: false });
  expect((await call<{ relay: boolean }>(owner, "push_devices_list")).relay).toBe(false);
  expect((await refusal(call(agent(), "push_devices_list"))).code).toBe("forbidden");
});

test("an approval is approved from the notification only when the body is its whole command", () => {
  const base = { requestId: "Q1", projectRef: { machineId: "m", projectId: "p" }, state: "open", createdAt: "x", text: "Deploy it." };
  const gated = (argv: string[], cls = "normal") =>
    approvalNotice({ ...base, kind: "gated_run", gated: { argv, class: cls, reason: "r", timeoutSec: 60 } } as never);
  expect(gated(["git", "push"])).toEqual(["Deploy it: git push", "approve"]);
  expect(gated(["rm", "-rf", "x"], "irreversible")).toEqual(["Deploy it: rm -rf x", "review"]);
  expect(gated(["echo", "a\u202Eb"])[1]).toBe("review");
  expect(gated(["echo", "two words"])).toEqual(['Deploy it: echo "two words"', "approve"]);
  expect(approvalNotice({ ...base, kind: "secret" } as never)).toEqual(["Deploy it", undefined]);
  const long = payloadJson({ v: 1, kind: "approval", title: "t", body: "x ".repeat(3000), hub: "h", category: "approve", at: "a" });
  const parsed = JSON.parse(new TextDecoder().decode(long)) as PushPayload;
  expect(long.length).toBeLessThanOrEqual(PUSH_PAYLOAD_MAX);
  expect(parsed.category).toBe("review");
  expect(parsed.body.endsWith("…")).toBe(true);
});

test("concurrent step() preserves outcome order, dead-majority protection, and drops dead devices across events", async () => {
  const { hub, call, owner, device } = setup();
  const ownerId = people(hub).list(false)[0]!.personId;
  const member = people(hub).create("Sam", "member");
  const memberDev = device([{ role: "operate", machines: "*" }], member.personId, "sam-phone");
  const project = { machineId: "devbox", projectId: "bot-1" };
  store(hub).projectsUpsertMany("devbox", [
    { machineId: "devbox", projectId: "bot-1", title: "Bot 1", workspaceRoot: "/srv/bot-1", lastActivityAt: "2026-11-08T10:00:00.000Z" } as never,
  ]);
  await call(owner, "push_relay_set", { url: RELAY });

  const ownerDevs: string[] = [];
  const memberDevs: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await call<{ device: { deviceId: string } }>(owner, "push_device_register", {
      platform: "ios",
      token: `o-tok-${i}`,
      publicKey: phoneKey().pub,
      name: `Owner ${i}`,
    });
    ownerDevs.push(r.device.deviceId);
    const m = await call<{ device: { deviceId: string } }>(memberDev, "push_device_register", {
      platform: "ios",
      token: `m-tok-${i}`,
      publicKey: phoneKey().pub,
      name: `Member ${i}`,
    });
    memberDevs.push(m.device.deviceId);
  }

  // Event 1: owner loses 1 of 3 (dropped + skipped on event 2); member loses 2 of 3 (majority dead -> kept as failed).
  got.length = 0;
  const prevAnswer = answer;
  answer = (token) => {
    if (token === "o-tok-2" || token === "m-tok-0" || token === "m-tok-1") return { status: "dead" };
    return { status: "sent" };
  };
  try {
    const startCursor = events(hub).head();
    for (const seq of [1, 2]) {
      events(hub).append({
        at: `2026-11-08T10:00:0${seq}.000Z`,
        type: "chat.mention",
        machineId: project.machineId,
        projectId: project.projectId,
        summary: `Mention ${seq}`,
        data: {
          projectRef: project,
          seq,
          messageId: `mention-${seq}`,
          people: [ownerId, member.personId],
          by: "Alex",
          text: `Ping ${seq}`,
        },
      });
    }
    const out = await step(hub, new Follow(RELAY), startCursor);
    expect(out.outcomes.map(([id, o]) => [id, o.kind])).toEqual([
      // Event 1: owner (3 devs, dev2 dead) then member (3 devs, 2/3 majority dead -> all dead turned into failed)
      [ownerDevs[0]!, "sent"],
      [ownerDevs[1]!, "sent"],
      [ownerDevs[2]!, "dead"],
      [memberDevs[0]!, "failed"],
      [memberDevs[1]!, "failed"],
      [memberDevs[2]!, "sent"],
      // Event 2: owner's dead dev2 skipped (only 2 active devs), member still has all 3 devs
      [ownerDevs[0]!, "sent"],
      [ownerDevs[1]!, "sent"],
      [memberDevs[0]!, "failed"],
      [memberDevs[1]!, "failed"],
      [memberDevs[2]!, "sent"],
    ]);
    const ownerRemaining = await call<{ devices: { deviceId: string }[] }>(owner, "push_devices_list");
    const memberRemaining = await call<{ devices: { deviceId: string }[] }>(memberDev, "push_devices_list");
    expect(ownerRemaining.devices.map((d) => d.deviceId).sort()).toEqual([ownerDevs[0]!, ownerDevs[1]!].sort());
    expect(memberRemaining.devices.length).toBe(3);
  } finally {
    answer = prevAnswer;
  }
});

test("badge() tracks open chat questions and invalidates when answered, and run() fast-paths non-pushable events", async () => {
  const { hub, call, owner } = setup();
  const ownerId = people(hub).list(false)[0]!.personId;
  const project = { machineId: "devbox", projectId: "bot-q" };
  store(hub).projectsUpsertMany("devbox", [
    { machineId: "devbox", projectId: "bot-q", title: "Bot Q", workspaceRoot: "/srv/bot-q", lastActivityAt: "2026-11-08T10:00:00.000Z" } as never,
  ]);
  expect(badge(hub, ownerId)).toBe(0);
  chat(hub).add(project, { author: "lead", text: "Hi." });
  chat(hub).add(project, { author: "lead", text: "Should we proceed?", for: { personId: ownerId, name: "Owner" } });
  expect(badge(hub, ownerId)).toBe(1);
  chat(hub).add(project, { author: "human", text: "Yes", person: { personId: ownerId, name: "Owner" } });
  expect(badge(hub, ownerId)).toBe(0);

  await call(owner, "push_device_register", { platform: "ios", token: "live-tok", publicKey: phoneKey().pub, name: "Live" });
  await call(owner, "push_relay_set", { url: RELAY });
  got.length = 0;
  run(hub, new Follow(RELAY));
  for (let i = 0; i < 5; i++) {
    events(hub).append({ at: `2026-11-08T10:01:0${i}.000Z`, type: "machine.online", summary: `noop ${i}` });
  }
  events(hub).append({ at: "2026-11-08T10:01:09.000Z", type: "machine.offline", summary: "devbox down", attention: "loud" });
  for (let i = 0; i < 50 && got.length === 0; i++) await Bun.sleep(5);
  hub.shutdown.abort();
  expect(got.length).toBe(1);
  expect(got[0]?.body.token).toBe("live-tok");
});
