// Who is looking, for each way work comes in (src/sees.ts): a person's request, an agent's, a job, a route without a
// key, a call from another instance, a computer's frame, an app's; and that work which names nobody finds no limited bot.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import { type Area, type Asked, byBot, byConnector, byPerson, bySystem, type Caller, outsideJob, seeing, type Service, type Viewer, viewer, viewing } from "../src/area.ts";
import type { Instance } from "../src/instance.ts";
import { addJob } from "../src/jobs.ts";
import { labelled, registry } from "../src/registry.ts";
import { BASE_DOMAIN, database, instance, key, mcpClient, project, stopCluster, team, type TestDb, waitUntil } from "./harness.ts";

const bot = (projectId: string) => ({ machineId: "m1", projectId }) as ProjectRef;
const HR = bot("hr");
const [ANN, BOB] = [byPerson("ann" as PersonId), byPerson("bob" as PersonId)];

let db: TestDb;
let [one, two]: Instance[] = [];
let a: string;

/** The hidden bots; what else they are found by (row_rules.test.ts) is no bot. */
const bots = (hidden: string) => Object.keys(JSON.parse(hidden)).filter((key) => key.startsWith("m1/"));
/** Who was looking at each place, and the limited bots its transaction doesn't see. */
let seen: Record<string, { looks: Viewer | undefined; hidden: string[] }> = {};
async function look(service: Service, at: string): Promise<void> {
  const [row] = await service.db.one(a, (tx) => tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`);
  seen[at] = { looks: viewer(), hidden: bots(row!.hidden) };
}
const NONE = { looks: undefined, hidden: ["m1/hr", "m1/pay"] };
const ALL = (why: string) => ({ looks: bySystem(why), hidden: [] });
const ITS_OWN = { looks: byBot(HR), hidden: ["m1/pay"] };

const answers = (at: string) => async (_: Asked, service: Service) => (await look(service, at), new Response("ok"));
const looks = (at: string) => outsideJob(async ({ service }) => await look(service, at));
const area: Area = {
  name: "ways",
  tools: { chat_stop: async ({ service }) => (await look(service, "tool"), {}) as never },
  jobs: {
    "ways.unsaid": looks("unsaid"),
    "ways.bots": seeing({ sees: "bot" }, looks("bots")),
    "ways.system": seeing({ sees: "system", why: "every bot's rows go" }, looks("system")),
    // Inside its team's transaction, which is opened as the job sees.
    "ways.inside": seeing({ sees: "bot" }, async ({ tx }) => {
      const [row] = await tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`;
      seen.inside = { looks: viewer(), hidden: bots(row!.hidden) };
    }),
  },
  routes: [
    { method: "GET", path: "/ways/open", auth: "team", handle: answers("open") },
    { method: "GET", path: "/ways/system", auth: "team", sees: "system", why: "the workspace's own page", handle: answers("system route") },
    // A bot's own route names it once it knows it.
    { method: "GET", path: "/ways/bot", auth: "team", sees: "bot", handle: async (_, service) => (await look(service, "before"), await viewing(byBot(HR), () => look(service, "after")), new Response("ok")) },
    { method: "GET", path: "/ways/key", auth: "key", handle: answers("key") },
    {
      method: "GET",
      path: "/ways/socket",
      auth: "key",
      socket: {
        upgrade: async (_, service) => await look(service, "upgrade"),
        open: (_, service) => look(service, "open socket"),
        message: async (ws, raw, service) => (await look(service, String(raw)), void ws.send("done")),
        heard: () => void (seen.heard = { looks: viewer(), hidden: [] }),
        close: (_ws, _code, _reason, _service) => void (seen.closed = { looks: viewer(), hidden: [] }),
      },
    },
  ],
  node: {
    hello: async (_, __, service) => await look(service, "computer"),
    lead_call: seeing({ sees: "bot" }, async (_from: unknown, _frame: unknown, service: Service) => await look(service, "computer's bot")),
  },
  app: { typing: async (_, __, service) => await look(service, "app") },
  peer: {
    "/ways/peer": async (_, service) => (await look(service, "peer"), new Response("ok")),
    "/ways/peer_system": seeing({ sees: "system", why: "settings are the workspace's" }, async (_, service) => (await look(service, "peer system"), new Response("ok"))),
  },
};

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  [one, two] = [await instance(db, "one", { areas: [area] }), await instance(db, "two", { areas: [area] })];
  await project(db, a, "m1", "open");
  for (const person of ["ann", "bob"]) await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${person}, ${person}, 'member', 1)`;
  // `hr` is Ann's, `pay` nobody's.
  for (const limited of ["hr", "pay"]) {
    await project(db, a, "m1", limited);
    await db.admin`insert into bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) values (${a}, 'm1', ${limited}, 'ann', 1)`;
  }
  await db.admin`insert into bot_people (team_id, machine_id, project_id, person_id, added_by, added_ms) values (${a}, 'm1', 'hr', 'ann', 'ann', 1)`;
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => void (seen = {}));

const get = async (path: string, secret?: string) => {
  const answer = await fetch(`http://127.0.0.1:${one!.httpPort}${path}`, { headers: { Host: `a.${BASE_DOMAIN}`, ...(secret ? { Authorization: `Bearer ${secret}` } : {}) } });
  expect(await answer.text()).toBe("ok");
};
const PERSON = { looks: ANN, hidden: ["m1/pay"] };
const AGENT = { looks: byConnector(), hidden: ["m1/hr", "m1/pay"] };

test("a job sees what it says: its bot, every bot, and without a word no limited one", async () => {
  await one!.service.db.transaction(a, async (tx) => {
    await addJob(tx, "ways.unsaid", { projectRef: HR });
    await addJob(tx, "ways.bots", { projectRef: HR });
    await addJob(tx, "ways.system", {});
    await addJob(tx, "ways.inside", { ...HR });
  });
  await waitUntil(() => Object.keys(seen).length === 4, "the four jobs", { between: () => one!.jobs() });
  expect(seen).toEqual({ unsaid: NONE, bots: ITS_OWN, system: ALL("every bot's rows go"), inside: ITS_OWN });
});

test("a job about a bot that its data doesn't name sees no limited one until it names it", async () => {
  await one!.service.db.transaction(a, async (tx) => void (await addJob(tx, "ways.bots", { orderId: "W1" })));
  await waitUntil(() => seen.bots, "the job", { between: () => one!.jobs() });
  expect(seen.bots).toEqual(NONE);
});

test("a route sees as the key's person or agent does; one without a key what it says", async () => {
  const [ann, agent] = [await key(db, a, "ann", { role: "admin", human: true, person: "ann" }), await key(db, a, "agent", { role: "admin" })];
  for (const path of ["open", "system", "bot"]) await get(`/ways/${path}`);
  await get("/ways/key", ann);
  expect(seen).toEqual({ open: NONE, "system route": ALL("the workspace's own page"), before: NONE, after: ITS_OWN, key: PERSON });
  await get("/ways/key", agent);
  expect(seen.key).toEqual(AGENT);
});

test("a socket sees as whoever opened it, from its upgrade to its close", async () => {
  const ann = await key(db, a, "ann", { role: "admin", human: true, person: "ann" });
  const ws = new WebSocket(`ws://127.0.0.1:${one!.httpPort}/ways/socket`, { headers: { Host: `a.${BASE_DOMAIN}`, Authorization: `Bearer ${ann}` } } as never);
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  const done = new Promise((resolve) => (ws.onmessage = resolve));
  ws.send("message");
  await done;
  ws.close();
  await waitUntil(() => seen.closed, "the close");
  expect(seen).toMatchObject({ upgrade: PERSON, "open socket": PERSON, message: PERSON, heard: { looks: ANN }, closed: { looks: ANN } });
});

test("a tool called on /mcp sees as its caller, a person or an agent", async () => {
  const input = { projectRef: bot("open"), clientRequestId: "r1" };
  for (const [secret, who] of [[await key(db, a, "ann", { role: "admin", human: true, person: "ann" }), PERSON], [await key(db, a, "agent", { role: "admin" }), AGENT]] as const) {
    await (await mcpClient([one!.httpPort], "a", secret)).call("chat_stop", input);
    expect(seen.tool).toEqual(who);
  }
});

test("a call to another instance carries who is looking, unless its path is the workspace's", async () => {
  const ask = async (path: string) => expect((await one!.service.peer(two!.peerAddress, path, {}))?.status).toBe(200);
  await viewing(BOB, () => ask("/ways/peer"));
  expect(seen.peer).toEqual({ looks: BOB, hidden: ["m1/hr", "m1/pay"] });
  await viewing(byBot(HR), () => ask("/ways/peer"));
  expect(seen.peer).toEqual(ITS_OWN);
  // A reason or a name of any letters goes as a header all the same.
  await viewing(bySystem("a bot’s “räumung”"), () => ask("/ways/peer"));
  expect(seen.peer).toEqual(ALL("a bot’s “räumung”"));
  await ask("/ways/peer");
  expect(seen.peer).toEqual(NONE);
  await viewing(BOB, () => ask("/ways/peer_system"));
  expect(seen["peer system"]).toEqual(ALL("settings are the workspace's"));
  await viewing(BOB, async () => await (await one!.service.peerStream(two!.peerAddress, "/ways/peer", {}, new Blob(["x"]).stream())).text());
  expect(seen.peer?.looks).toEqual(BOB);
});

test("a computer's frame sees as its handler says, whoever hands it on; an app's as the app's person", async () => {
  const { service } = one!;
  const hand = async (tag: "hello" | "lead_call", frame: object) => await service.registry.node.get(tag)![0]!({ team: a, machine: "m1" }, { t: tag, ...frame } as never, service);
  await viewing(bySystem("whoever holds the link"), () => hand("hello", { projectId: "hr" }));
  await hand("lead_call", { projectId: "hr" });
  const caller = { kind: "human", person: { personId: "ann", name: "Ann" } } as unknown as Caller;
  await service.registry.app.get("typing")!({ team: a, caller, connection: "c", send: () => true }, { t: "typing" }, service);
  expect(seen).toEqual({ computer: NONE, "computer's bot": ITS_OWN, app: PERSON });
});

test("work that doesn't say what it sees is logged once, by its kind alone", async () => {
  const info = spyOn(console, "info").mockImplementation(() => {});
  try {
    const quiet = registry([{ name: "quiet", node: { hello: async () => {} } }]).node.get("hello")![0]!;
    const fresh = registry([{ name: "fresh", node: { hb: async () => {}, lead_call: seeing({ sees: "bot" }, async () => {}) } }]).node;
    for (let i = 0; i < 3; i++) {
      await quiet({ team: a, machine: "m1" }, { t: "hello", projectId: "hr" }, one!.service);
      for (const tag of ["hb", "lead_call"] as const) await fresh.get(tag)![0]!({ team: a, machine: "m1" }, { t: tag, projectId: "hr" }, one!.service);
    }
    // `hello` was told of above, or is now, by whichever test came first.
    const lines = info.mock.calls.map(([line]) => String(line)).filter((line) => !line.includes(" hello "));
    expect(lines).toEqual(["viewer: the computer's frame hb doesn't say what it sees, so it finds no limited bot"]);
  } finally {
    info.mockRestore();
  }
});

test("the registry lists every way in with what it says", () => {
  const list = labelled(registry([area]));
  expect(list).toContainEqual({ way: "job", name: "ways.system", area: "ways", sees: "system", why: "every bot's rows go" });
  expect(list).toContainEqual({ way: "job", name: "ways.unsaid", area: "ways" });
  expect(list).toContainEqual({ way: "route", name: "GET /ways/bot", area: "ways", sees: "bot" });
  expect(list).toContainEqual({ way: "node", name: "lead_call", area: "ways", sees: "bot" });
  expect(list.map(({ way }) => way)).toEqual([...Array(1).fill("tool"), ...Array(4).fill("job"), ...Array(5).fill("route"), ...Array(2).fill("peer"), ...Array(2).fill("node")]);
});
