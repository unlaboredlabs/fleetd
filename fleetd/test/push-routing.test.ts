// Questions, cards and their pushes reach the person they are for (threads-design, "Needs-you is per person"): on a
// hub with two people, the order's starter or the person the lead was answering, not whoever wrote last.
import { afterAll, expect, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { accounts } from "../src/hub/claude_accounts/tools.ts";
import { chat } from "../src/hub/chat/index.ts";
import { showRequest } from "../src/hub/chat/flow.ts";
import { people } from "../src/hub/people/store.ts";
import { Follow, step } from "../src/hub/push/index.ts";
import { events } from "../src/hub/store/events.ts";
import { openSealed, publicKeyOf } from "../src/shared/sealed_box.ts";
import type { ChatMessage, PersonRef } from "../src/shared/contracts.ts";
import { tempHome } from "./helpers.ts";
import { testHub } from "./people-kit.ts";

/** A fake push relay that keeps what it got. Never the real relay. */
const got: { token: string; ciphertext: string }[] = [];
const relayServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    got.push((await req.json()) as { token: string; ciphertext: string });
    return Response.json({ status: "sent" });
  },
});
const RELAY = `http://127.0.0.1:${relayServer.port}`;
const homes: (() => void)[] = [];
afterAll(() => {
  relayServer.stop(true);
  for (const done of homes) done();
});

const r = { machineId: "devbox", projectId: "p1" };

/** A hub with Sam (its owner) and Dana, each with a phone, a lead for project p1, and Dana's order W3. */
async function rig() {
  const home = tempHome();
  homes.push(home.done);
  const kit = testHub({ home: home.dir, url: "http://devbox:4790" });
  const { hub, call, device } = kit;
  const owner = people(hub).list(false)[0]!;
  const sam: PersonRef = { personId: owner.personId, name: owner.name };
  const d = people(hub).create("Dana Park", "member");
  const dana: PersonRef = { personId: d.personId, name: d.name };
  const phones = new Map<string, Uint8Array>();
  for (const [who, token] of [[sam, "tok-sam"], [dana, "tok-dana"]] as const) {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    phones.set(token, secret);
    await call(device(undefined, who.personId, "phone"), "push_device_register", {
      platform: "ios",
      token,
      publicKey: Buffer.from(publicKeyOf(secret)).toString("base64"),
      name: "iPhone",
    });
  }
  await call(device(undefined, sam.personId), "push_relay_set", { url: RELAY });
  const c = hub.db.conn;
  c.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'p1', 'lead-1', 'x', 1)");
  c.run("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (3, 'devbox', 'p1', 'open', ?1)", [
    JSON.stringify({ workstreamId: "W3", projectRef: r, title: "Search speed", source: { channel: "lead" }, startedBy: dana }),
  ]);
  const t0 = kit.clock.now();
  // The lead's run before this one ended at t0.
  c.run("INSERT INTO events (created_ms, type, machine_id, data) VALUES (?1, 'thread.completed', 'devbox', ?2)", [
    t0,
    JSON.stringify({ type: "thread.completed", machineId: "devbox", threadId: "lead-1", data: { threadId: "lead-1" } }),
  ]);
  const write = (who: PersonRef, text: string, ms: number, replyTo?: string) =>
    chat(hub).add(r, { author: "human", text, person: who, delivery: "queued", createdMs: ms, ...(replyTo ? { replyTo: { messageId: replyTo, part: 0 } } : {}) })
      .message;
  /** Who each push since the last call went to, by phone, with what it said. */
  const pushed = async (cursor: number) => {
    got.length = 0;
    await step(hub, new Follow(RELAY), cursor);
    return got.map((g) => {
      const plain = openSealed(phones.get(g.token)!, Buffer.from(g.ciphertext, "base64"))!;
      const p = JSON.parse(new TextDecoder().decode(plain)) as { kind: string; body: string };
      return [g.token, p.kind, p.body];
    });
  };
  return { ...kit, sam, dana, t0, write, pushed };
}

test("the lead's question goes to the person it answered, and waits on her though someone else wrote last", async () => {
  const { hub, sam, dana, t0, write, pushed } = await rig();
  const cursor = events(hub).head();
  write(dana, "Search feels slow on my phone, can you look?", t0 + 1000);
  write(sam, "Add a price filter to search too", t0 + 1500);
  const question = chat(hub).add(r, { author: "lead", text: "Resize them on upload, or lazy-load them?", createdMs: t0 + 3000 }).message;
  expect(question.for).toEqual(dana);
  // Sam wrote last, about something else: the question still waits, and only on Dana.
  write(sam, "And keep the filter in the link", t0 + 4000);
  expect(chat(hub).state(r, false)).toMatchObject({ needsYou: true, needsYouFor: [dana.personId] });
  expect(await pushed(cursor)).toEqual([["tok-dana", "message", "Resize them on upload, or lazy-load them?"]]);
  // Her answer clears it; so would anyone's reply to the bubble.
  write(dana, "Resize", t0 + 5000);
  expect(chat(hub).state(r, false).needsYou).toBe(false);
});

test("removing a person hands what waited on them to the owner, and forgets their Claude subscription", async () => {
  const { hub, call, device, sam, dana, t0, write } = await rig();
  write(dana, "Search feels slow, can you look?", t0 + 1000);
  const question = chat(hub).add(r, { author: "lead", text: "Resize them on upload, or lazy-load them?", createdMs: t0 + 2000 }).message;
  const request = approvals(hub).create({
    projectRef: r,
    workstreamId: "W3",
    kind: "approval",
    text: "Backfill the image sizes",
    gated: { argv: ["bin/resize-images", "--all"], cwd: "/srv/shop", class: "irreversible", reason: "Backfill the image sizes", timeoutSec: 600 },
    at: new Date(t0 + 3000).toISOString(),
    atMs: t0 + 3000,
  });
  await showRequest(hub, request.requestId);
  accounts(hub).putSubscription(dana.personId, { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], connectedAt: "2026-11-08T10:00:00.000Z" });
  expect(chat(hub).state(r, false)).toMatchObject({ needsYouFor: [dana.personId], openItems: [{ for: dana.personId }] });

  await call(device(undefined, sam.personId), "person_remove", { personId: dana.personId });
  expect(chat(hub).bySource(r, `item:${request.requestId}`)?.for).toEqual(sam);
  expect(chat(hub).page(r, undefined, undefined, 50).messages.find((m) => m.messageId === question.messageId)?.for).toEqual(sam);
  expect(chat(hub).state(r, false)).toMatchObject({ needsYou: true, needsYouFor: [sam.personId], openItems: [{ for: sam.personId }] });
  // No persistent system line is added to chat; Activity records the reassignment instead.
  expect(chat(hub).page(r, undefined, undefined, 50).messages.filter((m) => m.author === "system")).toEqual([]);
  const activity = events(hub)
    .page(0, ["chat.activity"])
    .events.map((e) => e.data as { label: string; detail?: string });
  expect(activity).toContainEqual(
    expect.objectContaining({
      label: `Reassigned Dana Park's waiting work to ${sam.name}`,
      detail: `Dana Park was removed from the workspace, so what waited on them waits on ${sam.name} now.`,
    }),
  );
  expect(accounts(hub).subscription(dana.personId)).toBeUndefined();
  // A new card of her order goes to the owner too.
  const later = approvals(hub).create({
    projectRef: r,
    workstreamId: "W3",
    kind: "approval",
    text: "Purge the CDN",
    gated: { argv: ["bin/purge"], cwd: "/srv/shop", class: "irreversible", reason: "Purge the CDN", timeoutSec: 600 },
    at: new Date(t0 + 9000).toISOString(),
    atMs: t0 + 9000,
  });
  await showRequest(hub, later.requestId);
  expect(chat(hub).bySource(r, `item:${later.requestId}`)?.for).toEqual(sam);
});

test("with several people an answered approval stays in the chat with who answered it; alone it leaves", async () => {
  const { hub, call, device, sam, dana, t0, write } = await rig();
  write(dana, "Resize the old images", t0 + 1000);
  const ask = async (ms: number) => {
    const request = approvals(hub).create({
      projectRef: r,
      workstreamId: "W3",
      kind: "approval",
      text: "Backfill the image sizes",
      gated: { argv: ["bin/resize-images", "--all"], cwd: "/srv/shop", class: "irreversible", reason: "Backfill the image sizes", timeoutSec: 600 },
      at: new Date(ms).toISOString(),
      atMs: ms,
    });
    await showRequest(hub, request.requestId);
    return request.requestId;
  };
  /** The card as an app that opens now reads it. */
  const card = async (requestId: string) => {
    const { messages } = (await call(device(undefined, dana.personId), "chat_history", { projectRef: r, limit: 50 })) as { messages: ChatMessage[] };
    return messages.find((m) => m.item?.requestId === requestId)?.item;
  };
  const first = await ask(t0 + 2000);
  // It waits on Dana, whose order it is, and Sam may answer all the same.
  expect(chat(hub).state(r, false).openItems).toMatchObject([{ kind: "command_approval", for: dana.personId }]);
  await call(device(undefined, sam.personId), "approval_answer", { requestId: first, decision: "deny" });
  await showRequest(hub, first);
  expect(await card(first)).toMatchObject({ state: "denied", byPerson: sam });
  // Dana leaves: Sam alone knows who answered, and the card goes as it always did.
  await call(device(undefined, sam.personId), "person_remove", { personId: dana.personId });
  const second = await ask(t0 + 4000);
  await call(device(undefined, sam.personId), "approval_answer", { requestId: second, decision: "deny" });
  await showRequest(hub, second);
  const { messages } = (await call(device(undefined, sam.personId), "chat_history", { projectRef: r, limit: 50 })) as { messages: ChatMessage[] };
  expect(messages.some((m) => m.item?.requestId === second)).toBe(false);
});

test("the news of a message too long to carry still says whose it is, and the lead's done goes to who asked alone", async () => {
  const { hub, sam, dana, t0, write, pushed } = await rig();
  const cursor = events(hub).head();
  write(dana, "x".repeat(200_000), t0 + 1000);
  const news = events(hub).projectPage(r, undefined, ["chat.message"], false, 5).events.map((e) => e.data as { message?: unknown; personId?: string });
  expect(news[0]).toMatchObject({ personId: dana.personId });
  expect(news[0]?.message).toBeUndefined();
  chat(hub).add(r, { author: "lead", text: "The images are resized.", createdMs: t0 + 2000 });
  write(sam, "Now the filter", t0 + 3000);
  expect((await pushed(cursor)).map(([phone]) => phone)).toEqual(["tok-dana"]);
});
