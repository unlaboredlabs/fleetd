// A bot limited to chosen people in the @ list, in whom its messages and cards are for, and in another bot's reads.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { HumanRequest, PersonId, ProjectRef } from "fleetd/contracts";
import type { Call } from "../../src/area.ts";
import { botNamed, mayRead } from "../../src/artifacts/across.ts";
import { chatMentions, personCanSee, resolveMentions } from "../../src/chat/mentions.ts";
import { orderPerson, owner, requestFor, requestForMany } from "../../src/chat/whom.ts";
import { connect, type Db } from "../../src/db.ts";
import { sha256, verifyIn } from "../../src/keys/index.ts";
import { byBot, byPerson, bySystem, type Viewer, viewing } from "../../src/viewer.ts";
import { limit, person, ref } from "../app/sockets.ts";
import { database, project, team, type TestDb } from "../harness.ts";

const [OWNER, ANN, BOB, CAT] = ["p_oooooooo", "p_aaaaaaaa", "p_bbbbbbbb", "p_cccccccc"] as PersonId[] as [PersonId, PersonId, PersonId, PersonId];
const clock = { now: () => 1_000_000 };

let db: TestDb;
let service: Db;
let t: string;
const keys = new Map<string, string>();
/** The order of each bot, started by Cat. */
const orders = new Map<string, string>();
const as = <T>(viewer: Viewer, work: Parameters<typeof service.transaction<T>>[1]) => viewing(viewer, () => service.transaction(t, work));
const all = bySystem("this test");

beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 4, prepare: true });
  t = await team(db, "chat");
  for (const [id, role] of [[OWNER, "owner"], [ANN, "member"], [BOB, "member"], [CAT, "member"]] as const) keys.set(id, await person(db, t, id, role));
  for (const bot of ["open", "hr", "pay", "none"]) {
    const { workstreamId } = await project(db, t, "m1", bot);
    orders.set(bot, workstreamId);
    await as(all, (tx) => tx`update workstreams set data = data || ${{ startedBy: { personId: CAT, name: CAT } }}::jsonb where n = ${Number(workstreamId.slice(1))}`);
  }
  // `hr` is Bob's, then Ann's; `pay` Ann's and the owner's; `none` nobody's.
  await as(all, async (tx) => {
    await limit(tx, ref("hr"), [BOB, ANN]);
    await limit(tx, ref("pay"), [ANN, OWNER]);
    await limit(tx, ref("none"), []);
  });
});
afterAll(async () => {
  await service.close();
  await db.drop();
});

const caller = (id: string) => verifyIn(service, t, sha256(keys.get(id)!), 1, false);
const refusal = async (work: Promise<unknown>) => await work.then(() => "allowed", (error: Error & { code?: string }) => `${error.code}: ${error.message}`);

test("the @ list has a limited bot's own people, and no bot hidden from whoever asks", async () => {
  const list = async (id: PersonId, bot: string) => {
    const who = await caller(id);
    const { bots, people } = await as(byPerson(id), (tx) => chatMentions({ tx, caller: who } as Call, { projectRef: ref(bot) }));
    return { bots: bots.map((b) => b.projectId), people: people.map((p) => p.personId) };
  };
  expect(await list(CAT, "open")).toEqual({ bots: [], people: [ANN, BOB, CAT, OWNER] });
  expect(await list(BOB, "open")).toEqual({ bots: ["hr"], people: [ANN, BOB, CAT, OWNER] });
  expect(await list(ANN, "hr")).toEqual({ bots: ["open", "pay"], people: [ANN, BOB] });
  expect(await list(ANN, "pay")).toEqual({ bots: ["hr", "open"], people: [ANN, OWNER] });
  // Asked for a bot hidden from them, as for one that doesn't exist.
  expect((await refusal(list(CAT, "hr"))).replaceAll("hr", "nowhere")).toBe(await refusal(list(CAT, "nowhere")));
  expect(await refusal(list(CAT, "hr"))).toStartWith("not_found: ");
  const sees = (id: PersonId) => as(all, (tx) => Promise.all(["open", "hr", "pay", "none"].map((bot) => personCanSee(tx, id, ref(bot)))));
  expect([await sees(ANN), await sees(CAT), await sees(OWNER)]).toEqual([[true, true, true, false], [true, false, false, false], [true, false, true, false]]);
});

test("naming a hidden bot, or a person who isn't on a limited one, is refused as before", async () => {
  const say = async (id: PersonId, bot: string, mention: unknown) => {
    const who = await caller(id);
    return await refusal(as(byPerson(id), (tx) => resolveMentions(tx, who, ref(bot), "human", id, [mention as never])));
  };
  const hidden = await say(CAT, "open", { kind: "bot", ...ref("hr") });
  expect(hidden).toBe("not_found: No bot hr on m1.");
  expect(await say(CAT, "open", { kind: "bot", ...ref("gone") })).toBe(hidden.replace("hr", "gone"));
  expect(await say(BOB, "open", { kind: "bot", ...ref("hr") })).toBe("allowed");
  expect(await say(ANN, "hr", { kind: "person", personId: CAT })).toStartWith("forbidden: ");
  expect(await say(ANN, "hr", { kind: "person", personId: BOB })).toBe("allowed");
});

test("a limited bot asks only its own people: the owner when they are on it, else who was put on it first", async () => {
  const one = (r?: ProjectRef) => as(all, async (tx) => (await owner(tx, r))?.personId);
  expect([await one(), await one(ref("open")), await one(ref("hr")), await one(ref("pay")), await one(ref("none"))]).toEqual([OWNER, OWNER, BOB, OWNER, undefined]);
  // Cat started an order on each: hers only where she may see it.
  const expected = { open: CAT, hr: BOB, pay: OWNER, none: undefined };
  for (const [bot, who] of Object.entries(expected)) expect(await as(all, async (tx) => (await orderPerson(tx, orders.get(bot)!))?.personId)).toBe(who as never);
  const request = (bot: string, order: boolean) => ({ requestId: `${bot}-${order}`, projectRef: ref(bot), createdAt: new Date(1000).toISOString(), ...(order ? { workstreamId: orders.get(bot) } : {}) }) as HumanRequest;
  const requests = Object.keys(expected).flatMap((bot) => [request(bot, true), request(bot, false)]);
  const many = await as(all, (tx) => requestForMany(tx, clock, requests));
  for (const r of requests) expect(many.get(r.requestId)?.personId).toBe((await as(all, (tx) => requestFor(tx, clock, r)))?.personId as never);
  expect(requests.map((r) => many.get(r.requestId)?.personId)).toEqual([CAT, OWNER, BOB, BOB, OWNER, OWNER, undefined, undefined]);
  await as(all, (tx) => limit(tx, ref("hr"), [BOB, ANN, CAT]));
  expect(await as(all, async (tx) => (await orderPerson(tx, orders.get("hr")!))?.personId)).toBe(CAT);
  await as(all, (tx) => limit(tx, ref("hr"), [BOB, ANN]));
});

test("a bot reads another's things only when all of its people are on it, and is told of no other", async () => {
  const named = (from: string, name: string) => refusal(as(byBot(ref(from)), (tx) => botNamed(tx, name)));
  const read = (from: string, source: string) => refusal(as(byBot(ref(from)), (tx) => mayRead(tx, ref(from), ref(source))));
  for (const [ask, missing] of [[named, "gone"], [read, "gone"]] as const) {
    const none = `not_found: No bot ${missing} in this workspace.`;
    expect(await ask("open", "hr")).toBe(none.replace(missing, "hr"));
    expect(await ask("pay", "hr")).toBe(none.replace(missing, "hr"));
    expect(await ask("hr", "open")).toBe("allowed");
  }
  expect(await named("open", "gone")).toBe("not_found: No bot gone in this workspace.");
  await as(all, (tx) => limit(tx, ref("pay"), [ANN]));
  expect(await read("pay", "hr")).toBe("allowed");
});
