// Who is looking, and the limited bots each viewer doesn't see (../src/viewer.ts, `fleetd_hidden`): the rule for every
// kind of viewer, and that a viewer is one transaction's alone, whoever has its connection next.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import { afterCommit, connect, type Db, forJob, inTurns, type Tx, unnamedLine, unnamedViewers } from "../src/db.ts";
import { byBot, byConnector, byKey, byPerson, bySystem, type Viewer, viewer, viewerText, viewing } from "../src/viewer.ts";
import { database, team, type TestDb } from "./harness.ts";

let db: TestDb;
let service: Db;
/** As a pooler without prepared statements has it: BEGIN and the first statement in one simple query. */
let plain: Db;
let a: string;
let b: string;

const bot = (projectId: string) => ({ machineId: "m1", projectId }) as ProjectRef;
const [ann, bob, cat, gone, stranger] = ["ann", "bob", "cat", "gone", "o'\"stranger\\"] as PersonId[] as [PersonId, PersonId, PersonId, PersonId, PersonId];

/** Limits a bot of the team to `people`. */
async function limit(on: string, projectId: string, people: PersonId[]): Promise<void> {
  await service.transaction(on, async (tx) => {
    await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', ${projectId}, 'ann', 1)`;
    for (const person of people) await tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values ('m1', ${projectId}, ${person}, 'ann', 1)`;
  });
}

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  service = connect(db.pooledUrl, { max: 4, prepare: true });
  plain = connect(db.pooledUrl, { max: 2, prepare: false });
  for (const t of [a, b]) {
    await service.transaction(t, async (tx) => {
      for (const person of [ann, bob, cat]) await tx`insert into people (person_id, name, role, created_ms) values (${person}, ${person}, 'member', 1)`;
      await tx`insert into people (person_id, name, role, created_ms, removed_ms) values (${gone}, 'gone', 'member', 1, 2)`;
    });
  }
  // `hr` is Ann's and Bob's, `pay` Ann's, `law` Ann's, Bob's and Cat's, `left` someone's who left, `none` nobody's.
  await limit(a, "hr", [ann, bob, gone]);
  await limit(a, "pay", [ann]);
  await limit(a, "law", [ann, bob, cat]);
  await limit(a, "left", [gone]);
  await limit(a, "none", []);
});
afterAll(async () => {
  await Promise.all([service.close(), plain.close()]);
  await db.drop();
});

const setting = (tx: Tx) => tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`;
/** The hidden bots; what else they are found by (row_rules.test.ts) is no bot. */
const names = ([row]: { hidden: string }[]) =>
  Object.keys(JSON.parse(row!.hidden))
    .filter((key) => key.startsWith("m1/"))
    .map((key) => key.slice(3))
    .sort();
const ALL = ["hr", "law", "left", "none", "pay"];

test.each<[string, Viewer | undefined, string[]]>([
  ["nobody named", undefined, ALL],
  ["the system", bySystem("this test"), []],
  ["a person on all of them", byPerson(ann), ["left", "none"]],
  ["a person on two", byPerson(bob), ["left", "none", "pay"]],
  ["a person on one", byPerson(cat), ["hr", "left", "none", "pay"]],
  ["a person removed from the workspace", byPerson(gone), ALL],
  ["somebody unknown, with quotes in the id", byPerson(stranger), ALL],
  ["an open bot", byBot(bot("open")), ALL],
  // Ann and Bob are both on `law`; Bob isn't on `pay`. Who left counts for nothing.
  ["a limited bot, whose people are all on another", byBot(bot("hr")), ["left", "none", "pay"]],
  ["a limited bot of one", byBot(bot("pay")), ["left", "none"]],
  ["a limited bot with nobody left", byBot(bot("left")), ["hr", "law", "none", "pay"]],
  ["a limited bot with nobody", byBot(bot("none")), ["hr", "law", "left", "pay"]],
  ["a bot of the same id on another machine", byBot({ machineId: "m2", projectId: "hr" } as ProjectRef), ALL],
  ["a connector for every bot", byConnector(), ALL],
  ["a connector ticked by someone on the bot", byConnector([{ bot: bot("hr"), by: bob }, { bot: bot("open"), by: bob }]), ["law", "left", "none", "pay"]],
  ["a connector ticked by someone off the bot", byConnector([{ bot: bot("pay"), by: bob }, { bot: bot("left"), by: gone }]), ALL],
])("%s", async (_, who, hidden) => {
  for (const through of [service, plain]) {
    expect(names(await viewing(who, () => through.one(a, setting)))).toEqual(hidden);
    expect(names(await viewing(who, () => through.transaction(a, async (tx) => await setting(tx))))).toEqual(hidden);
    // Nobody is hidden in a team that limited nothing: exactly the text the row rules take as "none".
    expect((await viewing(who, () => through.one(b, setting)))[0]!.hidden).toBe("{}");
  }
});

test("a viewer the database doesn't know sees no limited bot", async () => {
  for (const odd of ["{}", "null", '"system"', '["system"]', '{"kind":"admin"}', '{"kind":"person"}', '{"kind":"bot"}', '{"kind":"connector"}', '{"kind":"connector","ticked":{"bot":"m1/hr","by":"ann"}}', '{"kind":"connector","ticked":"m1/hr"}', '{"kind":["system"]}']) {
    const [row] = await service.one(a, (tx) => tx<{ hidden: string }[]>`select fleetd_hidden(${a}, ${odd}::text::jsonb) as hidden`);
    expect(names([row!]), odd).toEqual(ALL);
  }
});

test("adding a person, removing one and opening the bot count from the next transaction on", async () => {
  await limit(b, "hr", [ann]);
  const bobs = async () => names(await viewing(byPerson(bob), () => service.one(b, setting)));
  expect(await bobs()).toEqual(["hr"]);
  await service.one(b, (tx) => tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values ('m1', 'hr', 'bob', 'ann', 1)`);
  expect(await bobs()).toEqual([]);
  await service.one(b, (tx) => tx`delete from bot_people where person_id = 'bob'`);
  expect(await bobs()).toEqual(["hr"]);
  await service.one(b, (tx) => tx`delete from bot_limits`);
  expect(await bobs()).toEqual([]);
  expect((await service.one(b, (tx) => tx`select 1 from bot_people`)).length).toBe(0);
});

test("a viewer is its own transaction's alone, whoever has the connection next", async () => {
  // Two server connections behind the pooler, and many clients' transactions on them at once.
  const viewers: [Viewer | undefined, string[]][] = [
    [bySystem("this test"), []],
    [undefined, ALL],
    [byPerson(ann), ["left", "none"]],
    [byBot(bot("none")), ["hr", "law", "left", "pay"]],
  ];
  const wrong: unknown[] = [];
  await Promise.all(
    Array.from({ length: 400 }, async (_, i) => {
      const [who, hidden] = viewers[i % viewers.length]!;
      const through = i % 3 ? service : plain;
      const seen = await viewing(who, () => (i % 2 ? through.one(a, setting) : through.transaction(a, async (tx) => await setting(tx)))).then(names);
      if (seen.join() !== hidden.join()) wrong.push([who, seen]);
      // One that fails takes its viewer with it too.
      if (i % 20 === 0) await viewing(bySystem("this test"), () => through.transaction(a, async (tx) => tx`select 1/0`)).catch(() => {});
    }),
  );
  expect(wrong).toEqual([]);
  // Nothing of it is left on a connection once its transaction ended.
  for (const through of [service, plain]) {
    const after = await Promise.all(Array.from({ length: 20 }, () => through.sql<{ hidden: string }[]>`select coalesce(current_setting('fleetd.hidden', true), '') as hidden`));
    expect(new Set(after.flat().map((row) => row.hidden))).toEqual(new Set([""]));
  }
});

test("the viewer named last, innermost, is the one, and what starts apart from its caller has none", async () => {
  expect(viewer()).toBeUndefined();
  const seen: (Viewer | undefined)[] = [];
  await viewing(byPerson(ann), async () => {
    await Bun.sleep(1);
    expect(viewer()).toEqual(byPerson(ann));
    await viewing(byBot(bot("hr")), async () => {
      await service.transaction(a, async (tx) => {
        afterCommit(tx, () => seen.push(viewer()));
        // Another one named inside changes the transactions opened from there, not this one.
        expect(names(await viewing(bySystem("this test"), async () => await setting(tx)))).toEqual(["left", "none", "pay"]);
      });
      expect(viewer()).toEqual(byBot(bot("hr")));
    });
    expect(viewer()).toEqual(byPerson(ann));
    expect(viewing(undefined, viewer)).toBeUndefined();
  });
  expect(seen).toEqual([undefined]);
});

test("a transaction that waits for its turn is its opener's, its work and what that opens too, though another gives the turn", async () => {
  const given = async <T>(open: () => Promise<T>): Promise<T> => {
    const asked = Promise.withResolvers<() => void>();
    const waiting = viewing(byPerson(ann), () => inTurns((turn) => new Promise((resolve, reject) => asked.resolve(() => void turn().then(resolve, reject))), open));
    const give = await asked.promise;
    viewing(byPerson(cat), give);
    return await waiting;
  };
  const inside: (Viewer | undefined)[] = [];
  const own = await given(() =>
    service.one(a, (tx) => {
      inside.push(viewer());
      return setting(tx);
    }),
  );
  expect(names(own)).toEqual(["left", "none"]);
  const [outer, nested] = await given(() =>
    service.transaction(a, async (tx) => {
      inside.push(viewer());
      return [await setting(tx), await service.one(a, setting), await service.transaction(a, async (other) => await setting(other))].map(names);
    }).then(([first, ...rest]) => [first, rest] as const),
  );
  expect(outer).toEqual(["left", "none"]);
  expect(nested).toEqual([["left", "none"], ["left", "none"]]);
  expect(inside).toEqual([byPerson(ann), byPerson(ann)]);
});

test("a transaction with nobody named is counted by its job or the lines that opened it, a named one never", async () => {
  const of = (part: string) => [...unnamedViewers()].filter(([from]) => from.includes(part)).reduce((n, [, count]) => n + count, 0);
  const [here, before] = [of("viewer.test"), of("job viewers.test")];
  await forJob("viewers.test", () => service.one(a, setting));
  await forJob("viewers.test", () => service.transaction(a, async (tx) => await setting(tx)));
  await forJob("viewers.test", () => viewing(byPerson(ann), () => service.one(a, setting)));
  expect(of("job viewers.test") - before).toBe(2);
  await service.one(a, setting);
  expect(of("viewer.test") - here).toBe(1);
  expect(unnamedLine()).toMatch(/^db: \d+ transactions named no viewer since the start, from \d+ places: /);
});

test("a key's viewer is its person; an agent's key is a connector nobody ticked a bot for", () => {
  const key = { keyId: "k", name: "k", prefix: "fld_", grants: [], createdAt: "2026-01-01T00:00:00Z" } as unknown as Parameters<typeof byKey>[0];
  expect(byKey({ ...key, kind: "human", person: { personId: ann, name: "Ann" } } as never)).toEqual(byPerson(ann));
  expect(byKey({ ...key, kind: "agent" })).toEqual(byConnector());
  expect(byKey({ ...key, kind: "human" })).toEqual(byConnector());
  // A system's reason is for whoever reads the code: it isn't sent.
  expect(viewerText(bySystem("removing a person"))).toBe('{"kind":"system"}');
  expect(viewerText(undefined)).toBeNull();
});
