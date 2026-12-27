// A tool call that names a bot which isn't there for its caller (src/call.ts, src/named.ts): one that is missing and one
// limited to other people get the same answer, on every tool that names a bot, and nothing of the tool runs. The tools
// are read from the hub's own list and their inputs made from its schemas, so a new tool is here by being there.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import { AUDITED_TOOLS, decodeInput, type JsonSchema, SCHEMAS, TOOL_LIST, TOOLS, type ToolName } from "fleetd/tools";
import { type AnyTool, type Area, bySystem, type Caller, seeing, type Service, type Tx, type Viewer, viewer } from "../src/area.ts";
import { callTool } from "../src/call.ts";
import { connect, type Db } from "../src/db.ts";
import { ANSWERS_ITSELF, botsNamed, NAMING } from "../src/named.ts";
import { registry } from "../src/registry.ts";
import { database, project, team, type TestDb } from "./harness.ts";
import { sample } from "./sample_input.ts";

const ref = (projectId: string, machineId = "m1") => ({ machineId, projectId }) as ProjectRef;
const [OPEN, LIMITED, MISSING] = [ref("open-bot"), ref("others-bot"), ref("absent-bot")];
const by = (personId: string, more: Partial<Caller> = {}): Caller =>
  ({ keyId: `key_${personId}`, name: personId, kind: "human", prefix: "fld_aaaaaa", grants: [{ role: "admin", machines: "*" }], createdAt: new Date(0).toISOString(), person: { personId: personId as PersonId, name: personId }, ...more }) as Caller;
const [ANN, BOB] = [by("ann"), by("bob")];

let db: TestDb;
let service: Db;
let a: string;
/** What reached a tool or an observer, and who was looking there. */
let ran: { what: string; looks: Viewer | undefined }[] = [];
const note = (what: string) => void ran.push({ what, looks: viewer() });

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  service = connect(db.pooledUrl, { max: 4, prepare: true });
  for (const { machineId, projectId } of [OPEN, LIMITED]) await project(db, a, machineId, projectId);
  await service.transaction(a, async (tx) => {
    for (const person of ["ann", "bob"]) await tx`insert into people (person_id, name, role, created_ms) values (${person}, ${person}, 'member', 1)`;
    await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', ${LIMITED.projectId}, 'ann', 1)`;
    await tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values ('m1', ${LIMITED.projectId}, 'ann', 'ann', 1)`;
  });
});
afterAll(async () => {
  await service.close();
  await db.drop();
});

const INSIDE: AnyTool = async () => (note("tool"), {});
const OUTSIDE: AnyTool = { outside: async () => (note("tool"), {}) };
/** Every tool of the hub, answered by `tool`, and watched. */
const everyTool = (tool: AnyTool): Service => {
  const names = TOOL_LIST.map(({ name }) => name);
  const observe: Area["observe"] = { tools: names, plan: async () => (note("plan"), { ok: async () => {}, refused: async () => note("refused") }) };
  const areas: Area[] = [{ name: "all", tools: Object.fromEntries(names.map((name) => [name, tool])) as Area["tools"], observe }];
  return { db: service, clock: { now: () => 1_000_000 }, registry: registry(areas) } as unknown as Service;
};
const call = async (on: Service, who: Caller, name: string, input: unknown, verify?: (tx: Tx) => Promise<Caller>) => {
  ran = [];
  const answer = await callTool(on, a, who, name, input, verify && { verify });
  return { answer, ran: ran.map(({ what }) => what), looks: ran.map(({ looks }) => looks) };
};

/** An input of `name` with `bot` at `path`, and the open bot wherever else it names one. */
function naming(name: string, path: readonly string[], bot: ProjectRef): Record<string, unknown> {
  const schema = TOOL_LIST.find((tool) => tool.name === name)!.input;
  const input = sample(schema, path, bot) as Record<string, unknown>;
  for (const other of NAMING.get(name)!) {
    if (other.join() === path.join()) continue;
    const at = other.reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], input);
    if (at && at !== input) Object.assign(at, OPEN);
  }
  return input;
}

const ways = [...NAMING].flatMap(([name, paths]) => paths.map((path): [string, string, readonly string[]] => [name, path.join(".") || "itself", path]));

test("the tools that name a bot are read from the hub's schemas", () => {
  expect(ways.length).toBeGreaterThan(95);
  expect(NAMING.get("chat_send")).toEqual([["projectRef"]]);
  expect(NAMING.get("project_get")).toEqual([[]]);
  expect(NAMING.get("vault_move")!.length).toBeGreaterThan(0);
  // Told another way: a tool with `projectRef`, or `machineId` beside `projectId`, right in its input is on the list.
  const fields = (input: JsonSchema) => Object.keys((SCHEMAS.$defs as Record<string, JsonSchema>)[String(input.$ref).split("/").at(-1)!]?.properties ?? input.properties ?? {});
  const naming = TOOL_LIST.filter(({ input }) => (fields(input).includes("machineId") && fields(input).includes("projectId")) || fields(input).includes("projectRef"));
  expect(naming.length).toBeGreaterThan(80);
  expect(naming.filter(({ name }) => !NAMING.has(name)).map(({ name }) => name)).toEqual([]);
});

test.each(ways)("%s: its sample input names the bot (%s), and the call reaches the tool", async (name, _, path) => {
  const input = naming(name, path, OPEN);
  expect(botsNamed(name, decodeInput(name, input))).toContainEqual(OPEN);
  for (const on of [everyTool(INSIDE), everyTool(OUTSIDE)]) expect(await call(on, BOB, name, input)).toMatchObject({ answer: { value: {}, isError: false }, ran: ["plan", "tool"] });
});

test.each(ways.filter(([name]) => !ANSWERS_ITSELF.has(name)))("%s: a bot limited to others is one that doesn't exist (%s), and nothing runs", async (name, _, path) => {
  const refusal = (bot: ProjectRef) => ({
    isError: true,
    value: { code: "not_found", message: `No bot ${bot.projectId} on m1.`, fix: "It was removed, or its machine was: the list of bots has the ones that are left." },
  });
  for (const tool of [INSIDE, OUTSIDE]) {
    const watched = everyTool(tool);
    // And without observers, where a read runs beside its key's check.
    const plain = { ...watched, registry: { ...watched.registry, observers: new Map() } } as Service;
    for (const on of [watched, plain]) {
      for (const verify of [undefined, async (tx: Tx) => (await tx`select 1`, BOB)]) {
        const [missing, limited] = [await call(on, BOB, name, naming(name, path, MISSING), verify), await call(on, BOB, name, naming(name, path, LIMITED), verify)];
        expect(missing.answer).toEqual(refusal(MISSING));
        expect(limited.answer).toEqual(refusal(LIMITED));
        // A read under its key's check has begun by then, and is undone; nothing else has.
        const began = on === plain && verify && tool === INSIDE ? limited.ran.filter((what) => what !== "tool") : limited.ran;
        expect(began).toEqual([]);
        expect(limited.ran).toEqual(missing.ran);
      }
    }
    // Someone who is on it reaches it.
    expect((await call(watched, ANN, name, naming(name, path, LIMITED))).ran).toEqual(["plan", "tool"]);
    // An agent's key doesn't.
    const agent = by("agent", { kind: "agent", person: undefined });
    expect((await call(watched, agent, name, naming(name, path, LIMITED))).answer).toMatchObject({ value: { message: `No bot ${LIMITED.projectId} on m1.` } });
  }
});

test("the tools that answer for themselves about a bot that isn't there only read, and are in no audit log; an undo of one's own memory isn't about the bot", () => {
  const audited = new Set<string>(AUDITED_TOOLS);
  expect([...ANSWERS_ITSELF].filter((name) => !NAMING.has(name) || TOOLS[name as ToolName].scope !== "read" || audited.has(name))).toEqual(["memory_undo"]);
});

test("a line of someone's own memory is theirs to undo, on no bot or on one that has gone", async () => {
  expect((await call(everyTool(OUTSIDE), BOB, "memory_undo", { projectRef: ref("workspace", "hosted"), messageId: "m1" })).ran).toEqual(["plan", "tool"]);
});

test("a key that lacks the role or the machine is refused in the same words for a limited, a missing and an open bot", async () => {
  const on = everyTool(INSIDE);
  const reads = by("bob", { grants: [{ role: "read", machines: "*" }] });
  for (const name of ["chat_stop", "project_stop", "chat_send"]) {
    const [open, limited, missing] = await Promise.all([OPEN, LIMITED, MISSING].map((bot) => callTool(on, a, reads, name, naming(name, ["projectRef"], bot))));
    expect(limited).toEqual(open);
    expect(missing).toEqual(open);
    expect(open).toMatchObject({ isError: true, value: { code: "forbidden" } });
  }
  // One limited to a machine learns nothing of the bots on another.
  const elsewhere = by("bob", { grants: [{ role: "admin", machines: ["m2"] }] });
  const [limited, missing] = await Promise.all([LIMITED, MISSING].map((bot) => callTool(on, a, elsewhere, "chat_stop", naming("chat_stop", ["projectRef"], bot))));
  expect(limited).toEqual(missing!);
  expect(limited).toMatchObject({ value: { code: "forbidden" } });
});

test("a refusal of a call that names a limited bot is told to no observer", async () => {
  const on = everyTool(INSIDE);
  const reads = by("bob", { grants: [{ role: "read", machines: "*" }] });
  expect((await call(on, reads, "chat_stop", naming("chat_stop", ["projectRef"], LIMITED))).ran).toEqual([]);
  expect((await call(on, reads, "chat_stop", naming("chat_stop", ["projectRef"], OPEN))).ran).toEqual(["plan", "refused"]);
});

test("a call runs as its caller, whoever is looking where it is made", async () => {
  const on = everyTool(INSIDE);
  const input = naming("chat_stop", ["projectRef"], OPEN);
  expect((await call(on, BOB, "chat_stop", input)).looks).toEqual([{ kind: "person", person: "bob" }, { kind: "person", person: "bob" }]);
  expect((await call(on, by("agent", { kind: "agent", person: undefined }), "chat_stop", input)).looks[1]).toEqual({ kind: "connector", ticked: [] });
});

test("a tool that is the workspace's work sees every bot, and still finds none its caller doesn't", async () => {
  const on = everyTool(seeing({ sees: "system", why: "this test" }, INSIDE));
  expect((await call(on, BOB, "chat_stop", naming("chat_stop", ["projectRef"], OPEN))).looks[1]).toEqual(bySystem("this test"));
  const limited = await call(on, BOB, "chat_stop", naming("chat_stop", ["projectRef"], LIMITED));
  expect(limited).toMatchObject({ ran: [], answer: { value: { message: `No bot ${LIMITED.projectId} on m1.` } } });
  expect((await call(on, ANN, "chat_stop", naming("chat_stop", ["projectRef"], LIMITED))).ran).toEqual(["plan", "tool"]);
});

test("a write the database's row rule refuses is the answer for what isn't there, never a failure", async () => {
  const refuses = async (work: (tx: Tx) => Promise<unknown>, name = "chat_stop") => await callTool(everyTool((async ({ tx }: { tx: Tx }) => await work(tx)) as AnyTool), a, BOB, name, naming(name, ["projectRef"], OPEN));
  // The team's own rule stands in for the bots': the same error.
  const other = await team(db, "other");
  expect(await refuses(async (tx) => await tx`insert into bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) values (${other}, 'm1', 'x', 'ann', 1)`)).toMatchObject({
    isError: true,
    value: { code: "not_found", message: "That isn't there." },
  });
  // Limited to others while the call was under way: the bot it names is gone for it.
  const cut = ref("cut-bot");
  await project(db, a, "m1", cut.projectId);
  const answer = await callTool(
    everyTool({
      outside: async () => {
        await db.admin`insert into bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) values (${a}, 'm1', ${cut.projectId}, 'ann', 1)`;
        await service.transaction(a, async (tx) => await tx`insert into bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) values (${other}, 'm1', 'x', 'ann', 1)`);
      },
    } as AnyTool),
    a,
    BOB,
    "chat_stop",
    naming("chat_stop", ["projectRef"], cut),
  );
  expect(answer).toMatchObject({ value: { code: "not_found", message: "No bot cut-bot on m1." } });
});

test("a call whose key is another person's by the time it runs starts over as them: nothing is read or written as the one before", async () => {
  const nowBob = async (tx: Tx) => (await tx`select 1`, BOB);
  const hides: AnyTool = async ({ tx }: { tx: Tx }) => (await tx`select current_setting('fleetd.hidden')::jsonb ? ${`m1/${LIMITED.projectId}`} as hidden`)[0];
  const watched = everyTool(hides);
  // Without observers a read runs beside its key's check, and is undone.
  for (const on of [watched, { ...watched, registry: { ...watched.registry, observers: new Map() } } as Service]) {
    for (const name of ["decisions_record", "decisions_search", "decisions_list"]) {
      const at = NAMING.get(name)![0]!;
      if (!ANSWERS_ITSELF.has(name)) expect((await call(on, ANN, name, naming(name, at, LIMITED), nowBob)).answer).toMatchObject({ isError: true, value: { message: `No bot ${LIMITED.projectId} on m1.` } });
      expect((await call(on, ANN, name, naming(name, at, OPEN), nowBob)).answer).toEqual({ isError: false, value: { hidden: true } });
      expect((await call(on, ANN, name, naming(name, at, OPEN))).answer).toEqual({ isError: false, value: { hidden: false } });
    }
  }
  const outside = await call(everyTool(OUTSIDE), ANN, "decisions_record", naming("decisions_record", ["scope", "projectRef"], OPEN), nowBob);
  expect(outside.ran).toEqual(["plan", "tool"]);
  expect(outside.looks).toEqual([BOB, BOB].map(({ person }) => ({ kind: "person", person: person!.personId })));
});
