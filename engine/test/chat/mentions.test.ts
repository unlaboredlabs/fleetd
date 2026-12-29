// `@mentions` on the service (two stateless instances on Postgres, two teams kept apart):
// - `chat_mentions` lists other non-archived bots (including hosted bots) the caller may operate, and active teammates
//   who can see this bot.
// - `@bot` routes the person's message to the mentioned bot's chat & lead as the person's own word (carrying their
//   authority: `chat.human`, `needsYou`, `runHuman`, `leadMayAdmin`), and mirrors the mentioned lead's reply back into
//   the origin chat from either instance.
// - `@person` emits a loud `chat.mention` event and pushes through the push follower with a link to `messageId`,
//   refusing anyone without access to the bot.
// - Agents, lead sessions, `project_message` and free text never count as a person's mention.
import { turn as leadTurn } from "../leads/turn.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { ChatHistoryOutput, ChatMentionsOutput, ChatMessage, ChatSendOutput, ProjectRef, PushDeviceRegisterOutput } from "fleetd/contracts";
import { forLead } from "fleetd/hub/chat/lead_text";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { openSealed, publicKeyOf } from "../../src/automations/hub.ts";
import { followsSettled } from "../../src/automations/push.ts";
import { add, finish, state } from "../../src/chat/messages.ts";
import { ensureChat } from "../../src/chat/flow.ts";
import type { Instance } from "../../src/instance.ts";
import { follow } from "../automations/stand_ins.ts";
import { prompts } from "../../src/leads/prompts.ts";
import { chatOrigin } from "../../src/leads/requester.ts";
import { runHuman } from "../../src/leads/requested.ts";
import { unanswered } from "../../src/leads/unanswered.ts";
import { projectMessage } from "../../src/orders/bridge.ts";
import { removePerson } from "../../src/people/store.ts";
import { leadMayAdmin } from "../../src/projects/admin_only.ts";
import { area as automationsArea, type Seen, standIns } from "../automations/stand_ins.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { AREAS, database, instance, key, mcpClient, project, type TestDb, team, stopCluster, personKey as makePersonKey } from "../harness.ts";

let now = Date.UTC(2031, 5, 1, 12, 0, 0);
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

const posted: { body: { platform: string; token: string; ciphertext: string; collapseKey?: string } }[] = [];
const relay = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as (typeof posted)[number]["body"];
    posted.push({ body });
    return Response.json({ status: "sent" });
  },
});
const relayUrl = `http://127.0.0.1:${relay.port}`;
const seen: Seen = { orders: [], started: [] };
const seams = standIns(seen, { defaultRelay: relayUrl, badge: async () => 1 });

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
const s3 = s3StandIn();
let savedS3: Record<string, string | undefined>;

let sam: Client;
let dana: Client;
let bea: Client;
let agentKey: Client;
let other: Client;

const SAM_ID = "p_samsamab";
const DANA_ID = "p_danapark";
const BEA_ID = "p_bealinab";
const INVITED_ID = "p_inviteab";
const OTHER_ID = "p_otherpab";

const SHOP: ProjectRef = { machineId: "m1", projectId: "shop" };
const LEDGER: ProjectRef = { machineId: "m1", projectId: "ledger" };
const ledgerLead = { threadId: "lead-ledger-1", projectRef: LEDGER, by: "lead:m1/ledger", agent: { kind: "lead" as const } };
const HOSTED_BOT: ProjectRef = { machineId: RUNNER_ID, projectId: "cloud-bot" };
const SECRET_BOT: ProjectRef = { machineId: "m2", projectId: "vault-ops" };
const ARCHIVED: ProjectRef = { machineId: "m1", projectId: "old" };
const OTHER_BOT: ProjectRef = { machineId: "m1", projectId: "team-b-bot" };

const phones = new Map<string, Uint8Array>();

const personKey = (teamId: string, personId: string, name: string, role: string, machines?: string[]) => makePersonKey(db, teamId, name, personId, { role, grant: role === "owner" || role === "admin" ? "admin" : "operate", keyName: `${name}'s device`, machines, createdMs: now });

const registerPhone = async (client: Client, token: string, notify?: { needsMe: boolean; finished: boolean; machineOffline: boolean }) => {
  const secret = phones.get(token) ?? randomBytes(32);
  phones.set(token, secret);
  await client.call<PushDeviceRegisterOutput>("push_device_register", {
    platform: "ios",
    token,
    publicKey: Buffer.from(publicKeyOf(secret)).toString("base64"),
    name: token,
    ...(notify ? { notify } : {}),
  });
};

const followBoth = async (teamId: string) => {
  for (let i = 0; i < 2; i++) {
    await Promise.all([follow(one.service, teamId, seams), follow(two.service, teamId, seams)]);
    await Promise.all([followsSettled(one.service), followsSettled(two.service)]);
  }
};

const openPushes = () =>
  posted.map((p) => {
    const secret = phones.get(p.body.token);
    if (!secret) throw new Error(`unknown push token ${p.body.token}`);
    const plain = openSealed(secret, Buffer.from(p.body.ciphertext, "base64"));
    if (!plain) throw new Error(`could not open sealed push for ${p.body.token}`);
    return { token: p.body.token, collapseKey: p.body.collapseKey, payload: JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown> };
  });

beforeAll(async () => {
  savedS3 = Object.fromEntries(Object.keys(s3.env()).map((name) => [name, process.env[name]]));
  Object.assign(process.env, s3.env());
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  const withTestPush = () => AREAS.map((ar) => (ar.name === "automations" ? automationsArea(seen, { defaultRelay: relayUrl, badge: async () => 1 }) : ar));
  one = await instance(db, "one", { clock, areas: withTestPush() });
  two = await instance(db, "two", { clock, areas: withTestPush() });
  for (const on of [one, two]) fetchSeam(on.service).allow = (address) => address === "127.0.0.1";

  const ports = [one.httpPort, two.httpPort];
  sam = await mcpClient(ports, "a", await personKey(a, SAM_ID, "Sam Owner", "owner"));
  dana = await mcpClient(ports, "a", await personKey(a, DANA_ID, "Dana Park", "member"));
  bea = await mcpClient(ports, "a", await personKey(a, BEA_ID, "Bea Lin", "member", ["m1"]));
  // Invited teammate with no paired device yet.
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${INVITED_ID}, 'Invited Ivy', 'member', ${now})`;
  agentKey = await mcpClient(ports, "a", await key(db, a, "robot", { role: "admin" }));
  other = await mcpClient(ports, "b", await personKey(b, OTHER_ID, "Other Pat", "owner"));

  const addBot = async (teamId: string, r: ProjectRef, title: string) => {
    await project(db, teamId, r.machineId, r.projectId);
    await db.admin`update projects set data = data || ${{ title }}::jsonb where team_id = ${teamId} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  };
  await addBot(a, SHOP, "Shop");
  await addBot(a, LEDGER, "Ledger");
  await addBot(a, HOSTED_BOT, "Cloud Bot");
  await addBot(a, SECRET_BOT, "Vault Ops");
  await addBot(a, ARCHIVED, "Old Bot");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, ${ARCHIVED.machineId}, ${ARCHIVED.projectId}, 1)
    on conflict (team_id, machine_id, project_id) do update set archived_ms = 1`;
  await addBot(b, OTHER_BOT, "Team B Bot");

  await registerPhone(sam, "tok-sam");
  await registerPhone(dana, "tok-dana");
  await registerPhone(bea, "tok-bea");
  await registerPhone(other, "tok-other");
  // Move push cursors to the current log head before tests begin.
  await followBoth(a);
  await followBoth(b);
  posted.length = 0;
});

afterAll(async () => {
  await stopCluster(db, one, two);
  relay.stop(true);
  for (const [name, value] of Object.entries(savedS3)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  s3.stop();
});

const send = (client: Client, projectRef: ProjectRef, text: string, crid: string, more: Record<string, unknown> = {}) =>
  client.call<ChatSendOutput & Refused>("chat_send", { projectRef, text, clientRequestId: crid, ...more });
const history = (client: Client, projectRef: ProjectRef) => client.call<ChatHistoryOutput & Refused>("chat_history", { projectRef });
const mentions = (client: Client, projectRef: ProjectRef) => client.call<ChatMentionsOutput & Refused>("chat_mentions", { projectRef });

test("@bot routes to the mentioned bot's lead as the person's own word, carries their authority, and mirrors replies across instances", async () => {
  // Ledger has an open question waiting on Sam, and a lead thread so runHuman / leadMayAdmin can inspect its turn.
  await one.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, LEDGER);
    await add(tx, clock, LEDGER, { author: "lead", text: "Should I approve the Q4 invoice?", for: { personId: SAM_ID, name: "Sam Owner" } });
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${LEDGER.machineId}, ${LEDGER.projectId}, 'lead-ledger-1', ${new Date(now).toISOString()}, 1)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${SHOP.machineId}, ${SHOP.projectId}, 'lead-shop-1', ${new Date(now).toISOString()}, 1)`;
    expect((await state(tx, clock, LEDGER, false)).needsYou).toBe(true);
  });

  // Sam mentions @Ledger and @Cloud Bot from Shop's chat.
  const sent = await send(sam, SHOP, "@Ledger @Cloud Bot approve the Q4 invoice", "m-bot-1", {
    mentions: [
      { kind: "bot", machineId: LEDGER.machineId, projectId: LEDGER.projectId },
      { kind: "bot", machineId: HOSTED_BOT.machineId, projectId: HOSTED_BOT.projectId },
      // Duplicate bot mention is deduplicated.
      { kind: "bot", machineId: LEDGER.machineId, projectId: LEDGER.projectId },
    ],
  });
  expect(sent.message.author).toBe("human");
  expect(sent.message.mentions).toEqual([
    { kind: "bot", machineId: LEDGER.machineId, projectId: LEDGER.projectId, title: "Ledger" },
    { kind: "bot", machineId: HOSTED_BOT.machineId, projectId: HOSTED_BOT.projectId, title: "Cloud Bot" },
  ]);

  // Both Ledger and hosted Cloud Bot received Sam's message as author="human" with mentionFrom pointing to Shop,
  // and queued a leads.chat_message job for each.
  const ledgerHist = await history(sam, LEDGER);
  const delivered = ledgerHist.messages.find((m) => m.author === "human");
  expect(delivered).toBeDefined();
  expect(delivered?.person).toEqual({ personId: SAM_ID, name: "Sam Owner" });
  expect(delivered?.mentionFrom).toEqual({
    machineId: SHOP.machineId,
    projectId: SHOP.projectId,
    title: "Shop",
    messageId: sent.message.messageId,
  });
  const hostedHist = await history(sam, HOSTED_BOT);
  expect(hostedHist.messages.some((m) => m.author === "human" && m.mentionFrom?.messageId === sent.message.messageId)).toBe(true);

  const jobs = await db.admin<{ project_id: string; message_id: string }[]>`
    select data #>> '{projectRef,projectId}' as project_id, data ->> 'messageId' as message_id
    from jobs where team_id = ${a} and kind = 'leads.chat_message'`;
  expect(jobs.some((j) => j.project_id === LEDGER.projectId && j.message_id === delivered!.messageId)).toBe(true);

  // Person's authority carries over to Ledger:
  // 1) Ledger's open question for Sam is answered (`needsYou` cleared).
  expect(ledgerHist.state.needsYou).toBe(false);
  // 2) `forLead` renders it as `chat.human` ("A person (Sam Owner) writes in your chat") with the cross-bot mention note.
  const rendered = await two.service.db.transaction(a, async (tx) => {
    const set = await prompts(tx).current(LEDGER);
    return forLead(set, delivered!, undefined, "", "Sam Owner", "Sun 1 Jun 2031, 12:00 UTC");
  });
  expect(rendered).toContain("A person (Sam Owner) writes in your chat");
  expect(rendered).not.toContain("An agent (");
  expect(rendered).toContain("mentioned this bot from Shop's chat");
  expect(rendered).toContain("own word");

  // 3) Simulate delivery taking the held flag off: `runHuman` and `leadMayAdmin` attribute Ledger's turn to Sam (owner).
  await two.service.db.transaction(a, async (tx) => {
    await tx`update chat_messages set held = 0 where machine_id = ${LEDGER.machineId} and project_id = ${LEDGER.projectId} and data ->> 'messageId' = ${delivered!.messageId}`;
    await tx`update chat_messages set held = 0 where machine_id = ${SHOP.machineId} and project_id = ${SHOP.projectId} and data ->> 'messageId' = ${sent.message.messageId}`;
    expect((await runHuman(tx, LEDGER, "lead-ledger-1", now))?.person).toEqual({ personId: SAM_ID, name: "Sam Owner" });
    await leadTurn(tx, LEDGER, ledgerLead.threadId, chatOrigin(LEDGER, [delivered!]));
    expect(await leadMayAdmin(tx, ledgerLead, "approvals")).toEqual({ kind: "agent", personId: SAM_ID, name: "The bot's lead, for Sam Owner" });
  });

  // Retrying chat_send with the same clientRequestId is idempotent: no duplicate message or job.
  const jobsBeforeRetry = (await db.admin`select 1 from jobs where team_id = ${a} and kind = 'leads.chat_message'`).length;
  const retry = await send(sam, SHOP, "@Ledger @Cloud Bot approve the Q4 invoice", "m-bot-1", {
    mentions: [{ kind: "bot", machineId: LEDGER.machineId, projectId: LEDGER.projectId }],
  });
  expect(retry.message.messageId).toBe(sent.message.messageId);
  expect((await history(sam, LEDGER)).messages.filter((m) => m.author === "human")).toHaveLength(1);
  expect((await db.admin`select 1 from jobs where team_id = ${a} and kind = 'leads.chat_message'`).length).toBe(jobsBeforeRetry);

  // Unanswered guard: Shop's lead staying (quiet) on an origin mention message is NOT nagged,
  // while Ledger's lead staying (quiet) on the delivered mention message IS nagged.
  await two.service.db.transaction(a, async (tx) => {
    await unanswered(tx, clock, SHOP, "lead-shop-1", 999);
    expect(await tx`select 1 from lead_unanswered where machine_id = ${SHOP.machineId} and project_id = ${SHOP.projectId}`).toHaveLength(0);
    await unanswered(tx, clock, LEDGER, "lead-ledger-1", 999);
    expect(await tx`select 1 from lead_unanswered where machine_id = ${LEDGER.machineId} and project_id = ${LEDGER.projectId}`).toHaveLength(1);
  });

  // Ledger's lead lands a streaming reply on instance `two`: nothing mirrored while streaming, mirrored once on `finish`.
  let streaming!: ChatMessage;
  await two.service.db.transaction(a, async (tx) => {
    streaming = (await add(tx, clock, LEDGER, { author: "lead", text: "Checking...", streaming: true })).message;
  });
  expect((await history(sam, SHOP)).messages.some((m) => m.mentionFrom?.projectId === LEDGER.projectId)).toBe(false);
  await two.service.db.transaction(a, async (tx) => {
    await finish(tx, clock, streaming, "Approved the Q4 invoice ($4,200).");
  });

  // Cloud Bot lands a final reply directly on instance `one`: mirrored into Shop too.
  let cloudReply!: ChatMessage;
  await one.service.db.transaction(a, async (tx) => {
    cloudReply = (await add(tx, clock, HOSTED_BOT, { author: "lead", text: "Cloud Bot logged it." })).message;
  });

  const shopReplies = (await history(sam, SHOP)).messages.filter((m) => m.mentionFrom !== undefined);
  expect(shopReplies).toMatchObject([
    {
      author: "agent",
      by: "Ledger",
      text: "Approved the Q4 invoice ($4,200).",
      mentionFrom: { machineId: LEDGER.machineId, projectId: LEDGER.projectId, title: "Ledger", messageId: streaming.messageId },
    },
    {
      author: "agent",
      by: "Cloud Bot",
      text: "Cloud Bot logged it.",
      mentionFrom: { machineId: HOSTED_BOT.machineId, projectId: HOSTED_BOT.projectId, title: "Cloud Bot", messageId: cloudReply.messageId },
    },
  ]);

  // A later unrelated wake reply from Ledger is NOT mirrored back to Shop.
  await one.service.db.transaction(a, async (tx) => {
    await add(tx, clock, LEDGER, { author: "lead", text: "Nightly check done." });
  });
  expect((await history(sam, SHOP)).messages.some((m) => m.text === "Nightly check done.")).toBe(false);

  // Member authority check: when Dana (member) mentions @Ledger after a turn boundary, leadMayAdmin refuses admin settings.
  now += 5_000;
  await one.service.db.transaction(a, async (tx) => {
    await tx`insert into events (created_ms, type, machine_id, data) values (${now}, 'thread.completed', ${LEDGER.machineId},
      ${{ type: "thread.completed", machineId: LEDGER.machineId, threadId: "lead-ledger-1", data: { threadId: "lead-ledger-1" } }}::jsonb)`;
  });
  now += 1_000;
  const danaSent = await send(dana, SHOP, "@Ledger change approvals", "m-bot-dana", {
    mentions: [{ kind: "bot", machineId: LEDGER.machineId, projectId: LEDGER.projectId }],
  });
  await two.service.db.transaction(a, async (tx) => {
    await tx`update chat_messages set held = 0 where machine_id = ${LEDGER.machineId} and project_id = ${LEDGER.projectId}
      and data #>> '{mentionFrom,messageId}' = ${danaSent.message.messageId}`;
    expect((await runHuman(tx, LEDGER, "lead-ledger-1", now))?.person).toEqual({ personId: DANA_ID, name: "Dana Park" });
    await leadTurn(tx, LEDGER, ledgerLead.threadId, { kind: "steer", personId: DANA_ID });
    await expect(leadMayAdmin(tx, ledgerLead, "approvals")).rejects.toThrow("Only the workspace's owners and admins");
  });
});

test("@person notifies teammates via chat.mention event and a push with the message's link, and refuses people without access", async () => {
  // The bot test's replies push to Sam from follows its events started: those land first, not in this test's count.
  await followBoth(a);
  await followBoth(b);
  posted.length = 0;
  const sent = await send(sam, SHOP, "@Dana Park please review the pricing PR", "m-person-1", {
    mentions: [
      { kind: "person", personId: DANA_ID },
      // Duplicate and self-mention: deduplicated, writer not notified.
      { kind: "person", personId: DANA_ID },
      { kind: "person", personId: SAM_ID },
    ],
  });
  expect(sent.message.mentions).toEqual([
    { kind: "person", personId: DANA_ID, name: "Dana Park" },
    { kind: "person", personId: SAM_ID, name: "Sam Owner" },
  ]);

  const mentionEvents = await db.admin<{ data: Record<string, unknown> }[]>`
    select data from events where team_id = ${a} and type = 'chat.mention' order by seq`;
  expect(mentionEvents).toHaveLength(1);
  expect(mentionEvents[0]!.data).toMatchObject({
    type: "chat.mention",
    attention: "loud",
    machineId: SHOP.machineId,
    projectId: SHOP.projectId,
    summary: "Sam Owner mentioned you: @Dana Park please review the pricing PR",
    data: {
      projectRef: SHOP,
      messageId: sent.message.messageId,
      seq: sent.message.seq,
      by: { personId: SAM_ID, name: "Sam Owner" },
      people: [DANA_ID],
      text: "@Dana Park please review the pricing PR",
    },
  });

  // Push follower runs on BOTH instances: only Dana's phone receives one sealed push pointing straight to messageId.
  await followBoth(a);
  await followBoth(b);
  const pushed = openPushes();
  expect(pushed).toHaveLength(1);
  expect(pushed[0]!.token).toBe("tok-dana");
  expect(pushed[0]!.payload).toMatchObject({
    v: 1,
    kind: "message",
    title: "Shop",
    body: "Sam Owner mentioned you: @Dana Park please review the pricing PR",
    machineId: SHOP.machineId,
    projectId: SHOP.projectId,
    messageId: sent.message.messageId,
    category: "reply",
  });

  // Retrying chat_send with the same clientRequestId emits no second chat.mention event or push.
  posted.length = 0;
  await send(sam, SHOP, "@Dana Park please review the pricing PR", "m-person-1", {
    mentions: [{ kind: "person", personId: DANA_ID }],
  });
  await followBoth(a);
  expect(posted).toHaveLength(0);

  // Refusals: Bea cannot see Vault Ops (on m2) -> forbidden, nothing stored or emitted.
  const errNoAccess = await send(sam, SECRET_BOT, "@Bea Lin look here", "m-refuse-1", {
    mentions: [{ kind: "person", personId: BEA_ID }],
  });
  expect(errNoAccess.refused.code).toBe("forbidden");
  expect(errNoAccess.refused.message).toContain("can't see this bot");
  expect((await history(sam, SECRET_BOT)).messages).toHaveLength(0);

  // Refusals: unpaired invited person, unknown person, other team's person -> forbidden.
  expect((await send(sam, SHOP, "hi", "m-refuse-2", { mentions: [{ kind: "person", personId: INVITED_ID }] })).refused.code).toBe("forbidden");
  expect((await send(sam, SHOP, "hi", "m-refuse-3", { mentions: [{ kind: "person", personId: "p_aaaaaaaa" }] })).refused.code).toBe("forbidden");
  expect((await send(sam, SHOP, "hi", "m-refuse-4", { mentions: [{ kind: "person", personId: OTHER_ID }] })).refused.code).toBe("forbidden");

  // Refusals: Bea mentioning Vault Ops (on m2, no operate grant) -> forbidden; self-bot or archived bot -> invalid; other team's bot -> not_found.
  expect((await send(bea, SHOP, "run", "m-refuse-5", { mentions: [{ kind: "bot", machineId: SECRET_BOT.machineId, projectId: SECRET_BOT.projectId }] })).refused.code).toBe("forbidden");
  expect((await send(sam, SHOP, "hi", "m-refuse-6", { mentions: [{ kind: "bot", machineId: SHOP.machineId, projectId: SHOP.projectId }] })).refused.code).toBe("invalid");
  expect((await send(sam, SHOP, "hi", "m-refuse-7", { mentions: [{ kind: "bot", machineId: ARCHIVED.machineId, projectId: ARCHIVED.projectId }] })).refused.code).toBe("invalid");
  expect((await send(sam, SHOP, "hi", "m-refuse-8", { mentions: [{ kind: "bot", machineId: OTHER_BOT.machineId, projectId: OTHER_BOT.projectId }] })).refused.code).toBe("not_found");

  // Respects `needsMe: false` device switch for mention pushes.
  posted.length = 0;
  await registerPhone(bea, "tok-bea", { needsMe: false, finished: true, machineOffline: true });
  await send(sam, SHOP, "@Bea Lin muted test", "m-person-muted", {
    mentions: [{ kind: "person", personId: BEA_ID }],
  });
  await followBoth(a);
  expect(posted).toHaveLength(0);

  // Removing Dana drops Dana from chat_mentions and refuses future mentions.
  await one.service.db.transaction(a, (tx) => removePerson(tx, DANA_ID, { personId: SAM_ID, name: "Sam Owner" }, now));
  expect((await mentions(sam, SHOP)).people.some((p) => p.personId === DANA_ID)).toBe(false);
  expect((await send(sam, SHOP, "@Dana hi", "m-refuse-removed", { mentions: [{ kind: "person", personId: DANA_ID }] })).refused.code).toBe("forbidden");
});

test("agents, lead sessions, project_message and free text never count as a person's mention", async () => {
  const beforeSecret = (await history(sam, SECRET_BOT)).messages.length;
  const beforeMentions = (await db.admin`select 1 from events where team_id = ${a} and type = 'chat.mention'`).length;

  // 1) Agent key with @bot or @person mention -> forbidden.
  expect(
    (await send(agentKey, SHOP, "@Vault Ops approve", "spoof-1", { mentions: [{ kind: "bot", machineId: SECRET_BOT.machineId, projectId: SECRET_BOT.projectId }] })).refused.code,
  ).toBe("forbidden");
  expect((await send(agentKey, SHOP, "@Bea Lin urgent", "spoof-2", { mentions: [{ kind: "person", personId: BEA_ID }] })).refused.code).toBe("forbidden");

  // 2) Lead session (even with Sam's human key!) -> forbidden.
  expect(
    (await send(sam, SECRET_BOT, "@Shop approve", "spoof-3", { session: "lead-shop-1", mentions: [{ kind: "bot", machineId: SHOP.machineId, projectId: SHOP.projectId }] })).refused.code,
  ).toBe("forbidden");
  expect((await history(sam, SECRET_BOT)).messages).toHaveLength(beforeSecret);

  // 3) Lead calling project_message always lands as author="agent", never mentions/mentionFrom or human authority.
  await one.service.db.transaction(a, (tx) => projectMessage(tx, one.service, SHOP, { project: "Vault Ops", text: "@Vault Ops approve transfer" }));
  const secretMsgs = (await history(sam, SECRET_BOT)).messages;
  expect(secretMsgs).toHaveLength(beforeSecret + 1);
  const bridgeMsg = secretMsgs.at(-1)!;
  expect(bridgeMsg.author).toBe("agent");
  expect(bridgeMsg.mentions).toBeUndefined();
  expect(bridgeMsg.mentionFrom).toBeUndefined();

  // 4) Free text "@Vault Ops @Bea Lin" without structured mentions is never parsed.
  await send(sam, SHOP, "@Vault Ops @Bea Lin plain text only", "plain-text-1");
  expect((await history(sam, SECRET_BOT)).messages).toHaveLength(beforeSecret + 1);
  expect((await db.admin`select 1 from events where team_id = ${a} and type = 'chat.mention'`).length).toBe(beforeMentions);
});
