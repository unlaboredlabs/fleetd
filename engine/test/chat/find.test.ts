import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import type { ChatMessage } from "fleetd/contracts";
import { parseWords } from "fleetd/hub/chat/find_rules";
import { ACROSS_WINDOW, chatToken, find, findAcross, type Search } from "../../src/chat/find.ts";
import { add, ensure, type NewMessage, page } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";

const at = (minute: number) => Date.UTC(2031, 4, 6, 7, 0) + minute * 60_000;
let now = at(0);
const clock = { now: () => now };


let db: TestDb;
let one: Instance;
let a: string;
let b: string;
let p1: { machineId: string; projectId: string };


/** Messages landed in `r`'s chat of `teamId`, each a minute after the last. */
async function land(teamId: string, r: typeof p1, messages: (Partial<NewMessage> & { text: string })[]): Promise<ChatMessage[]> {
  return await one.service.db.transaction(teamId, async (tx) => {
    await ensure(tx, clock, r, async () => []);
    const out: ChatMessage[] = [];
    for (const m of messages) {
      now += 60_000;
      out.push((await add(tx, clock, r, { author: "lead", createdMs: now, ...m })).message);
    }
    return out;
  });
}


beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock });
  p1 = (await project(db, a, "m1", "p1", "Ship")).projectRef;
  await project(db, b, "m1", "p1", "Team b's own");
  await land(a, p1, [{ text: "The Zürich déploiement checklist lives here" }]);
  await land(b, p1, [{ text: "Team b deploys Zürich on friday" }]);
});
afterAll(() => stopCluster(db, one));

test("search counts and pages ignore stale words and pins of closed cards and hidden system messages", async () => {
  const ref = (await project(db, a, "m1", "cards")).projectRef;
  const since = now;
  const changes = [{}, { item: { state: "closed" } }, { author: "system" }, {}, { vaultImport: {} }, { item: {} }, {}];
  const landed = await land(a, ref, changes.map(() => ({ text: "launch" })));
  const until = now + 1;
  await one.service.db.transaction(a, async (tx) => {
    for (const [index, change] of changes.entries()) {
      await tx`update chat_messages set data = data || ${change}::jsonb where project_id = 'cards' and seq = ${landed[index]?.seq}`;
    }
    await tx`insert into chat_message_pins (machine_id, project_id, message_n, pinned_ms, person_id, person_name)
      select machine_id, project_id, n, created_ms, 'person', 'Alex' from chat_messages where project_id = 'cards'`;
    const dated = { since, until, terms: parseWords("launch"), filters: { author: "lead" }, limit: 2 } as const;
    const run = { tx, team: a, clock };
    expect(await find(run, ref, { ...dated, terms: parseWords("absent") })).toMatchObject({ messages: [], more: false });
    expect(await find(run, ref, { ...dated, since: since + 4 * 60_000, until: now })).toMatchObject({ messages: [landed[3]], more: false });
    const open = { since: since + 4 * 60_000, terms: dated.terms, filters: {}, limit: 2, countUpTo: 10 };
    for (const days of [0, 10]) {
      const later = { ...run, clock: { now: () => now + days * 86_400_000 } };
      expect(await find(later, ref, open)).toMatchObject({ messages: [landed[6], landed[3]], count: 2, more: false });
    }
    const wide = { ...dated, since: since - 30 * 86_400_000 };
    expect(await find(run, ref, { ...wide, countUpTo: 1 })).toMatchObject({ messages: [landed[6], landed[3]], count: 1, countMore: true, more: true });
    expect(await find(run, ref, { ...wide, until: now })).toMatchObject({ messages: [landed[3], landed[0]], more: false });
    for (const search of [{ since, until }, dated, wide, { since }, { terms: parseWords("launch") }, { filters: { has: ["pinned"] } }] satisfies Partial<Search>[]) {
      const options = { terms: [], filters: {}, limit: 2, countUpTo: 2, ...search };
      const first = await find(run, ref, options);
      expect(first).toMatchObject({ more: true, count: 2, countMore: true });
      expect(first.messages).toEqual([landed[6]!, landed[3]!]);
      const next = await find(run, ref, { ...options, before: landed[3]!.seq });
      expect(next).toMatchObject({ messages: [landed[0]], more: false, count: 1 });
      expect(next.countMore).toBeUndefined();
    }
  });
});

test("who stopped the bot stays in its chat and is found by its words, unlike fleetd's other lines", async () => {
  const ref = (await project(db, a, "m1", "stopped")).projectRef;
  const [, kept] = await land(a, ref, [{ author: "system", text: "Kestrel is idle" }, { author: "system", stop: true, text: "Max stopped Kestrel" }]);
  await one.service.db.transaction(a, async (tx) => {
    expect((await page(tx, ref, undefined, undefined, 10)).messages.map((m) => m.text)).toEqual(["Max stopped Kestrel"]);
    // By words and without any, in this chat and in every chat: the four ways a search reads the rows.
    for (const terms of [parseWords("kestrel"), []]) {
      expect(await find({ tx, team: a, clock }, ref, { terms, filters: {}, limit: 5, countUpTo: 5, since: now - 60_001 })).toMatchObject({ messages: [{ messageId: kept!.messageId }], count: 1 });
    }
  });
});

test("a rare hit beyond the newest window doesn't read hidden messages from other chats", async () => {
  const id = await team(db, "rare");
  const ref = { machineId: "m", projectId: "p" };
  await db.admin`insert into chat_messages (team_id, n, machine_id, project_id, seq, created_ms, data)
    select ${id}, num, 'm', case when num <= 3000 then 'p' else 'other' end, num, num,
      jsonb_build_object('seq', num, 'messageId', 'M' || num, 'author', case when num <= 3000 then 'human' else 'system' end)
    from generate_series(1, 6000) num`;
  await db.admin`insert into chat_find_words (team_id, n, machine_id, project_id, seq, created_ms, fts)
    select ${id}, num, 'm', 'p', num, num, array_to_tsvector(array[${chatToken(id, ref)}::text, case when num = 5 then 'rare' else 'common' end])
    from generate_series(1, 3000) num`;
  await db.admin`insert into chat_find_filled (team_id, machine_id, project_id, below) values (${id}, 'm', 'p', 1)`;
  await db.admin`analyze chat_messages`;
  await db.admin`analyze chat_find_words`;
  await one.service.db.transaction(id, async (tx) => {
    const reads = async () => Number((await tx`select seq_tup_read + idx_tup_fetch as rows from pg_stat_xact_user_tables where relname = 'chat_messages'`)[0]?.rows);
    const before = await reads();
    const result = await find({ tx, team: id, clock }, ref, { terms: parseWords("rare"), filters: {}, limit: 30, countUpTo: 10_000 });
    expect(result).toMatchObject({ messages: [{ seq: 5 }], count: 1 });
    expect(await reads() - before).toBeLessThan(100);
  });
});

test("a search across bots finds the words in a row past its newest window, the open bot's first, and that bot's own when others say more", async () => {
  const id = await team(db, "across");
  const bots = ["busy", "quiet", "other"].map((projectId) => ({ machineId: "m", projectId }));
  const [, quiet, other] = bots as [typeof p1, typeof p1, typeof p1];
  // Old lines of the quiet bots, then the busy one's, more than the window holds: every tenth has the words, apart.
  const old = [
    [quiet, "blue heron nest"],
    [other, "blue heron nest again"],
    [quiet, "heron feathers, blue"],
    [quiet, "red kite loop"],
    [quiet, "green finch song"],
  ] as const;
  const total = ACROSS_WINDOW + 500;
  // The busy bot also has words in a row, a few times over ("red kite") and often ("green finch").
  const busy = (i: number) => (i % 10 === 0 ? "heron on blue water" : i % 500 === 5 ? "red kite here" : i % 20 === 7 ? "green finch here" : "nothing here");
  const vector = (r: typeof p1, text: string) => `${text.replaceAll(",", "").split(" ").map((word, i) => `'${word}':${i + 1}`).join(" ")} '${chatToken(id, r)}'`;
  const rows = Array.from({ length: total }, (_, i) => {
    const [r, text] = old[i] ?? [bots[0]!, busy(i)];
    return { n: i + 1, p: r.projectId, text, v: vector(r, text) };
  });
  await db.admin`insert into chat_messages (team_id, n, machine_id, project_id, seq, created_ms, data)
    select ${id}, (r->>'n')::bigint, 'm', r->>'p', (r->>'n')::bigint, (r->>'n')::bigint, jsonb_build_object('seq', (r->>'n')::int, 'messageId', 'M' || (r->>'n'), 'author', 'human', 'text', r->>'text')
    from jsonb_array_elements(${rows}::jsonb) r`;
  await db.admin`insert into chat_find_words (team_id, n, machine_id, project_id, seq, created_ms, fts)
    select ${id}, (r->>'n')::bigint, 'm', r->>'p', (r->>'n')::bigint, (r->>'n')::bigint, (r->>'v')::tsvector from jsonb_array_elements(${rows}::jsonb) r`;
  for (const b of bots) await db.admin`insert into chat_find_filled (team_id, machine_id, project_id, below) values (${id}, 'm', ${b.projectId}, 1)`;
  const found = (words: string, near?: typeof p1, limit = 4) =>
    one.service.db.transaction(id, async (tx) => (await findAcross({ tx, team: id }, bots, near, parseWords(words), limit)).hits.map((h) => h.message.messageId));
  const newest = [Math.floor((total - 1) / 10) * 10 + 1].flatMap((n) => [`M${n}`, `M${n - 10}`]);
  expect(await found("blue heron")).toEqual(["M2", "M1", ...newest]);
  expect(await found("blue heron", quiet)).toEqual(["M1", "M2", "M3", newest[0]!]);
  expect(await found("blue heron", other, 1)).toEqual(["M2"]);
  expect(await found("heron", quiet, 3)).toEqual(["M3", "M1", newest[0]!]);
  // Words few messages hold, read through the GIN.
  expect(await found("heron nest", quiet)).toEqual(["M1", "M2"]);
  expect(await found("nest heron", other)).toEqual(["M2", "M1"]);
  // Others' newest hold them in a row often enough to fill the answer: the open bot's older one still leads.
  expect(await found("red kite", quiet)).toEqual(["M4", "M4006", "M3506", "M3006"]);
  expect(await found("green finch", quiet)).toEqual(["M5", "M4488", "M4468", "M4448"]);
});

test("the search's functions find nothing for a session with no team, and only that team's otherwise", async () => {
  const q = `'~c${a}/m1/p1' & 'checklist':*`;
  const max = Number.MAX_SAFE_INTEGER;
  // The service's own role, its team set as each of its transactions sets it, and with none.
  const service = new SQL({ url: db.directUrl, max: 1 });
  const as = async (teamId: string | undefined) =>
    await service.begin(async (tx) => {
      if (teamId !== undefined) await tx`select set_config('fleetd.team', ${teamId}, true)`;
      await tx`select set_config('fleetd.hidden', '{}', true)`;
      const rows = await tx<{ n: string }[]>`select fleetd_chat_find('m1', 'p1', ${q}::tsquery, ${max}::bigint, ${-max}::bigint, ${max}::bigint, 10) as n`;
      const [c] = await tx<{ n: string }[]>`select fleetd_chat_find_count('m1', 'p1', ${q}::tsquery, ${max}::bigint, ${-max}::bigint, ${max}::bigint, 10) as n`;
      return [rows.length, Number(c?.n)];
    });
  try {
    expect(await as(a)).toEqual([1, 1]);
    expect(await as(undefined)).toEqual([0, 0]);
    expect(await as(b)).toEqual([0, 0]);
  } finally {
    await service.close();
  }
});
