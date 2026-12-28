// What the card of a Google call shows (src/google/call.ts `aboutCall`, src/chat/prompts.ts): each of the five kinds that
// wait for a person, on a person's own machine and on fleetd's computers, with what its input names by an id alone
// looked up at a stand-in for Composio (./standin.ts). The card is the apps' own reading of it (the desktop
// app's shared/googleAsk.ts). The hub's look-up has the same tests.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { HumanRequest, McpServer, ThreadSummary, ToolPreview } from "fleetd/contracts";
import { LOOK_UP_MS } from "fleetd/hub/approvals/permissions";
import { composio as client, composioUser, GOOGLE_SCOPES } from "fleetd/hub/google/composio";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { askSheet, googleAsk } from "../../node_modules/fleetd/app/desktop/src/shared/googleAsk.ts";
import type { Job, Tx } from "../../src/area.ts";
import { area as chat } from "../../src/chat/area.ts";
import { PROMPT_JOB, promptJob } from "../../src/chat/prompts.ts";
import { type Viewer, viewer, viewing } from "../../src/viewer.ts";
import { jobViewer } from "fleetd/engine/src/sees.ts";
import { connected, starting } from "../../src/google/server.ts";
import * as google from "../../src/google/store.ts";
import type { Instance } from "../../src/instance.ts";
import { get, put, update } from "../../src/mcp_servers/store.ts";
import * as plugs from "../../src/plugs/sign_in.ts";
import { threadUpsert } from "../../src/tasks/executor/store.ts";
import { database, instance, project, team, type TestDb, stopCluster } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { google as googleSaid, KEY, refusal, standin } from "./standin.ts";

const GLOBAL = { kind: "global" } as const;
const NOW = Date.UTC(2031, 4, 6, 12, 0);
const clock = { now: () => NOW };
const WORK = "ada@work.example";
const HOME = "ada@home.example";
const MACHINES = ["m1", RUNNER_ID];

const REPLY = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes" };
const THREAD = "GOOGLESUPER_FETCH_MESSAGE_BY_THREAD_ID";
const EVENT = "GOOGLESUPER_EVENTS_GET";
const FILE = "GOOGLESUPER_GET_FILE_METADATA";
/** What Google has of the things the calls below name. */
const DATA = {
  [THREAD]: { messages: [{ labelIds: ["INBOX"], messageTimestamp: "2031-05-01T10:00:00Z", sender: "Ana <ana@example.com>", subject: "Lunch" }] },
  [EVENT]: {
    id: "e1",
    summary: "Planning",
    location: "Room 4",
    start: { dateTime: "2031-05-07T10:00:00+01:00", timeZone: "Europe/London" },
    end: { dateTime: "2031-05-07T11:00:00+01:00", timeZone: "Europe/London" },
    attendees: [{ email: "bo@example.com" }],
  },
  [FILE]: { id: "1Bxi", name: "Q3 plan", mimeType: "application/vnd.google-apps.document" },
};

let db: TestDb;
let one: Instance;
let a: string;
let n = 0;
/** The calls the workspace made this month, and how many it may make. */
let calls = 0;
let limit = 100;
const composio = standin();
const { ran } = composio;

const as = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => one.service.db.transaction(a, work) as Promise<T>;
/** Ada signs the connection `name` in as `email`: the account it runs on at Composio. */
async function connect(name: string, email: string): Promise<string> {
  const accountId = `ca_about_${++n}`;
  composio.held.set(accountId, { userId: composioUser(a, "p_ada"), authConfigId: "ac_1", callbackUrl: "", active: true, scope: GOOGLE_SCOPES.join(" "), email });
  await as(async (tx) => {
    await google.begin(tx, { server: name, sameOnly: false, accountId, authConfigId: "ac_1", link: "", personId: "p_ada", keyId: "k", startedMs: NOW }, accountId);
    await starting(tx, one.service, name, "p_ada");
    expect(await google.settle(tx, accountId, name)).toBe(true);
    await connected(tx, one.service, (await get(tx, GLOBAL, name)) as McpServer, { personId: "p_ada", email });
  });
  return accountId;
}
const mode = (value: "ask" | "checker" | "yolo") =>
  db.admin`insert into project_approvals (team_id, machine_id, project_id, mode) select ${a}, machine_id, project_id, ${value} from projects where team_id = ${a}
    on conflict (team_id, machine_id, project_id) do update set mode = excluded.mode`;
/** What the lead of `projectId` on `machineId` waits on now; undefined: nothing. */
const waits = (machineId: string, projectId: string, pending?: { requestId: string; toolName: string; input: unknown }) =>
  as((tx) => {
    const at = new Date(NOW).toISOString();
    const summary = { machineId, projectId, threadId: `lead-${machineId}-${projectId}`, title: "Lead", status: pending ? "waiting" : "running", lastProgressAt: at } as unknown as ThreadSummary;
    return threadUpsert(tx, { thread: summary } as never, (pending ? { pending: { ...pending, summary: "" } } : {}) as never);
  });
const handle = (machineId: string, projectId: string) =>
  promptJob({ service: one.service, team: a, clock }, { data: { machineId, projectId, threadId: `lead-${machineId}-${projectId}` } } as unknown as Job);
const card = async (requestId: string) =>
  (await db.admin<{ data: HumanRequest }[]>`select data from requests where team_id = ${a} and data #>> '{permission,requestId}' = ${requestId}`).map((r) => r.data);
/** The card's preview once the lead asks for the call. */
async function asks(tool: string, input: object, { machineId = "m1", projectId = "p1", server = "google" } = {}): Promise<ToolPreview | undefined> {
  const requestId = `perm-${++n}`;
  await waits(machineId, projectId, { requestId, toolName: `mcp__${server}__${tool}`, input });
  await handle(machineId, projectId);
  const cards = await card(requestId);
  expect(cards.length).toBeLessThan(2);
  if (cards[0]) {
    // Whatever was looked up, the approval is of the call as it was asked.
    expect([cards[0].state, cards[0].permission?.input, JSON.parse(cards[0].permission?.preview?.input ?? "null")]).toEqual(["open", input, input]);
  }
  return cards[0]?.permission?.preview;
}
/** The sheet a card draws, as every text on it. */
const texts = (p: ToolPreview | undefined): string[] => {
  const ask = p && googleAsk(p);
  if (!ask) return [];
  const { above, title, lines } = askSheet(ask);
  return [ask.account?.address, title?.text, ...[...above, ...lines].flatMap((l) => [...(l.people ?? []), ...(l.pieces ?? []).map((x) => x.text ?? x.own)]), ask.text?.value].filter((x) => x !== undefined && x.trim() !== "") as string[];
};
/** What was asked of Google, on which account. */
const looked = () => ran.map((r) => [r.accountId, r.tool]);

beforeAll(async () => {
  standIn(plugs, "googleOpen", async () => true);
  standIn(plugs, "composio", () => client({ key: KEY, http: (url, init) => fetch(url, init), baseUrl: composio.url }));
  standIn(plugs, "countGoogleCall", async (_service, _team, keep = 0) => (calls < limit - keep ? limit - ++calls : undefined));
  db = await database();
  one = await instance(db, "one", { clock, config: { composio: { key: KEY, apiUrl: composio.url } } });
  a = await team(db, "a");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_ada', 'Ada', 'owner', 0)`;
  for (const machineId of MACHINES) {
    for (const projectId of ["p1", "p2"]) {
      await project(db, a, machineId, projectId);
      await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${a}, ${machineId}, ${projectId}, ${`lead-${machineId}-${projectId}`}, '', 1)`;
    }
  }
});
beforeEach(async () => {
  for (const table of ["google_accounts", "google_grants", "threads", "requests", "mcp_servers"]) await db.admin.unsafe(`delete from ${table}`);
  [calls, limit] = [0, 100];
  await mode("ask");
  composio.data = { ...DATA };
  composio.fails = undefined;
  ran.length = 0;
});
afterAll(async () => {
  mock.restore();
  await stopCluster(db, one);
  composio.stop();
});

describe.each(MACHINES)("a bot on %s", (machineId) => {
  const KINDS: { kind: string; tool: string; input: object; about?: object; slug?: string; shows: string[] }[] = [
    { kind: "a mail", tool: "gmail_send", input: { to: ["Bo <bo@example.com>"], subject: "Hello", body: "Hi Bo" }, shows: ["Bo <bo@example.com>", "Hello", "Hi Bo"] },
    { kind: "a reply", tool: "gmail_reply", input: REPLY, slug: THREAD, about: { title: "Lunch", from: "Ana <ana@example.com>" }, shows: ["ana@example.com", "Lunch", "Ana <ana@example.com>", "Yes"] },
    {
      kind: "a calendar invitation",
      tool: "calendar_create_event",
      input: { title: "Review", start: "2031-05-08T10:00", end: "2031-05-08T11:00", timezone: "Europe/London", guests: ["bo@example.com"], location: "Room 1" },
      shows: ["Review", "bo@example.com", "Room 1", "10:00–11:00", "Europe/London"],
    },
    {
      kind: "a changed event",
      tool: "calendar_update_event",
      input: { event_id: "e1", start: "2031-05-08T10:00", end: "2031-05-08T11:30", timezone: "Europe/London", location: "Room 5" },
      slug: EVENT,
      about: { title: "Planning", start: "2031-05-07T10:00:00", end: "2031-05-07T11:00:00", timezone: "Europe/London", location: "Room 4", guests: ["bo@example.com"] },
      // Its old time and place beside the new ones, and who is told.
      shows: ["Planning", "10:00–11:00", "10:00–11:30", "Room 4", "Room 5", "bo@example.com"],
    },
    { kind: "a shared file", tool: "drive_share", input: { file_id: "1Bxi", with: "bo@example.com", role: "reader" }, slug: FILE, about: { title: "Q3 plan" }, shows: ["Q3 plan", "bo@example.com"] },
  ];
  test.each(KINDS)("$kind: its card says what goes out, to whom and from which address", async ({ tool, input, about, slug, shows }) => {
    const accountId = await connect("google", WORK);
    const preview = await asks(tool, input, { machineId });
    expect(preview).toMatchObject({ provider: "composio", account: WORK });
    expect(preview?.about).toEqual(about as never);
    expect(texts(preview)).toEqual(expect.arrayContaining([WORK, ...shows]));
    expect(texts(preview).join("\n")).not.toContain("Couldn't look up");
    // Google was asked for that alone, or nothing, and nothing was sent or changed.
    expect(looked()).toEqual(slug ? [[accountId, slug]] : []);
    expect(calls).toBe(slug ? 1 : 0);
  });
});

test("moving only an event's start: the card shows the end Google gives it, which keeps the event's length", async () => {
  const accountId = await connect("google", WORK);
  const shown = texts(await asks("calendar_update_event", { event_id: "e1", start: "2031-05-07T10:30", timezone: "Europe/London" }));
  expect(shown).toEqual(expect.arrayContaining(["10:00–11:00", "10:30–11:30"]));
  expect(shown.join("\n")).not.toContain("10:30–11:00");
  expect(looked()).toEqual([[accountId, EVENT]]);
});

test("a reply in a thread whose latest mail is the account's own names that mail, the one it quotes", async () => {
  await connect("google", WORK);
  const messages = [
    ...DATA[THREAD].messages,
    { labelIds: ["SENT"], messageTimestamp: "2031-05-01T11:00:00Z", sender: `Ada <${WORK}>`, subject: "Re: Lunch" },
    { labelIds: ["DRAFT"], messageTimestamp: "2031-05-01T12:00:00Z", sender: `Ada <${WORK}>`, subject: "Not sent" },
  ];
  composio.data = { [THREAD]: { messages } };
  const preview = await asks("gmail_reply", { ...REPLY, to: ["bo@example.com"] });
  expect(preview?.about).toEqual({ title: "Re: Lunch", from: `Ada <${WORK}>` });
  expect(texts(preview).join("\n")).not.toContain("ana@example.com");
});

test("with several accounts, the look-up runs on the one the call names, whose address the card names", async () => {
  const work = await connect("google", WORK);
  const home = await connect("google-2", HOME);
  for (const [server, account, accountId] of [["google-2", HOME, home], ["google", WORK, work]] as const) {
    ran.length = 0;
    expect(await asks("gmail_reply", REPLY, { server })).toMatchObject({ account, about: { title: "Lunch" } });
    expect(looked()).toEqual([[accountId, THREAD]]);
  }
});

test("an account the bot may not use is never asked: one off its list, off for leads, turned off, signed out or with that app not allowed", async () => {
  await connect("google", WORK);
  await connect("google-2", HOME);
  const change = (f: (s: McpServer) => void) => as((tx) => update(tx, GLOBAL, "google-2", f));
  const none = async (projectId = "p1") => {
    expect((await asks("gmail_reply", REPLY, { projectId, server: "google-2" }))?.about).toBeUndefined();
    expect(looked()).toEqual([]);
  };
  await change((s) => void (s.projects = [{ machineId: "m1", projectId: "p2" }]));
  await none();
  expect((await asks("gmail_reply", REPLY, { projectId: "p2", server: "google-2" }))?.about?.title).toBe("Lunch");
  ran.length = 0;
  await change((s) => void (s.projects = undefined, s.roles.lead = false));
  await none();
  await change((s) => void (s.roles.lead = true, s.enabled = false));
  await none();
  await change((s) => void (s.enabled = true, s.oauth!.missing = ["Gmail"]));
  await none();
  await change((s) => void (s.oauth!.missing = undefined, s.oauth!.status = "signed_out"));
  await none();
  // A bot's own connection of the same name is not fleetd's: the card is any connection's.
  await as((tx) => put(tx, { name: "google-2", scope: { kind: "project", machineId: "m1", projectId: "p1" }, enabled: true, roles: { lead: true, writers: false, reviewers: false }, transport: { type: "http", url: "https://mail.example/mcp" }, updatedAt: "2031-05-06T12:00:00.000Z" } as McpServer));
  const own = await asks("gmail_reply", REPLY, { server: "google-2" });
  expect([own?.server, own?.provider, own && googleAsk(own)]).toEqual(["google-2", undefined, undefined]);
  expect(looked()).toEqual([]);
  expect(calls).toBe(1);
});

test("the account a prompt asked to use was replaced before its card: the one there now is not asked", async () => {
  await connect("google", WORK);
  const requestId = `perm-${++n}`;
  await waits("m1", "p1", { requestId, toolName: "mcp__google__gmail_reply", input: REPLY });
  await connect("google", HOME);
  await handle("m1", "p1");
  expect((await card(requestId)).map((r) => [r.state, r.permission?.preview?.about])).toEqual([["open", undefined]]);
  expect(looked()).toEqual([]);
});

test("an action the checker leaves to the person has them too", async () => {
  await connect("google", WORK);
  await mode("checker");
  expect(await asks("gmail_reply", REPLY)).toMatchObject({ account: WORK, about: { title: "Lunch" } });
});

test("a look-up that fails, is refused or never answers gives the card without it, in 2 seconds at most, and nothing looked up is logged", async () => {
  await connect("google", WORK);
  const said: string[] = [];
  const spies = (["log", "warn", "error", "info"] as const).map((level) => spyOn(console, level).mockImplementation((...x: unknown[]) => void said.push(x.map(String).join(" "))));
  try {
    const plain = async () => {
      const preview = await asks("gmail_reply", REPLY);
      expect(preview).toMatchObject({ provider: "composio", account: WORK });
      expect([preview?.about, texts(preview).includes("Couldn't look up which email")]).toEqual([undefined, true]);
    };
    for (const fails of [refusal(500, "Lunch"), refusal(400, "Lunch"), googleSaid(404, "Lunch wasn't found"), googleSaid(403, "Lunch: forbidden"), googleSaid(401, "Lunch: invalid credentials"), googleSaid(429, "Lunch")]) {
      composio.fails = fails;
      await plain();
    }
    composio.fails = undefined;
    // The call itself, once allowed, says that a sign-in ended: a card's look-up ends none.
    expect((await as((tx) => get(tx, GLOBAL, "google")))?.oauth?.status).toBe("connected");
    composio.data = { [THREAD]: {} };
    await plain();
    composio.data = { [THREAD]: new Promise(() => {}) };
    const from = performance.now();
    await plain();
    expect(performance.now() - from).toBeLessThan(LOOK_UP_MS + 1_500);
    composio.data = { ...DATA };
    expect((await asks("gmail_reply", REPLY))?.about?.title).toBe("Lunch");
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  expect(said.length).toBeGreaterThan(0);
  for (const line of said) for (const secret of ["Lunch", "Ana", "ana@example.com", "19aa", WORK]) expect(line).not.toContain(secret);
}, 20_000);

test("a slow look-up holds no other bot's card, and leaves none for a prompt that is gone", async () => {
  await connect("google", WORK);
  let answer!: (data: unknown) => void;
  const slow = () => (composio.data[THREAD] = new Promise((r) => (answer = r)));
  const asked = async () => {
    while (ran.length === 0) await Bun.sleep(5);
    ran.length = 0;
  };
  slow();
  const first = asks("gmail_reply", REPLY);
  await asked();
  expect(await asks("gmail_send", { to: ["bo@example.com"], subject: "s", body: "hi" }, { projectId: "p2" })).toMatchObject({ account: WORK });
  answer(DATA[THREAD]);
  expect((await first)?.about?.title).toBe("Lunch");
  slow();
  const gone = asks("gmail_reply", REPLY);
  await asked();
  await waits("m1", "p1");
  answer(DATA[THREAD]);
  expect(await gone).toBeUndefined();
});

test("nothing is looked up where nothing asks, nor with the month's last call, which is the bot's own", async () => {
  await connect("google", WORK);
  await mode("yolo");
  expect(await asks("gmail_reply", REPLY)).toBeUndefined();
  expect(looked()).toEqual([]);
  await mode("ask");
  limit = 2;
  expect((await asks("gmail_reply", REPLY))?.about?.title).toBe("Lunch");
  expect((await asks("gmail_reply", REPLY))?.about).toBeUndefined();
  expect([looked().length, calls]).toEqual([1, 1]);
  // Google is off for the workspace.
  [calls, limit] = [0, 0];
  expect((await asks("gmail_reply", REPLY))?.about).toBeUndefined();
  expect(looked().length).toBe(1);
});

test("the prompt of a lead on another computer is handled as the bot whose lead it is", async () => {
  await db.admin`update leads set thread_machine = 'm2' where team_id = ${a} and machine_id = 'm1' and project_id = 'p1'`;
  await db.admin`insert into project_checkouts (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
    values (${a}, 'm1', 'p1', 'm2', '', 'n7', '/work/n7', 0)`;
  const t = { machineId: "m2", projectId: "n7", threadId: "lead-m1-p1" };
  await as((tx) =>
    threadUpsert(tx, { thread: { ...t, title: "Lead", status: "waiting", lastProgressAt: new Date(NOW).toISOString() } } as never, { pending: { requestId: "perm-moved", toolName: "mcp__google__gmail_reply", input: REPLY, summary: "" } } as never),
  );
  const looked: (Viewer | undefined)[] = [];
  const outer = one.service.db;
  const transaction = outer.transaction.bind(outer);
  const spy = spyOn(outer, "transaction").mockImplementation(((...given: Parameters<typeof transaction>) => {
    looked.push(viewer());
    return transaction(...given);
  }) as never);
  try {
    const job = chat.jobs?.[PROMPT_JOB] as NonNullable<NonNullable<typeof chat.jobs>[string]>;
    await viewing(jobViewer(PROMPT_JOB, job, t), () => promptJob({ service: one.service, team: a, clock }, { data: t } as unknown as Job));
  } finally {
    spy.mockRestore();
    await db.admin`update leads set thread_machine = null where team_id = ${a}`;
    await db.admin`delete from project_checkouts where team_id = ${a}`;
  }
  // Whose it is is looked up over every bot; from there on it is that bot's own.
  expect(looked[0]?.kind).toBe("system");
  expect(looked.filter((v) => v?.kind !== "system")).not.toHaveLength(0);
  expect(looked.filter((v) => v?.kind !== "system" && !(v?.kind === "bot" && v.bot.machineId === "m1" && v.bot.projectId === "p1"))).toEqual([]);
  expect((await card("perm-moved")).map((r) => r.projectRef)).toEqual([{ machineId: "m1", projectId: "p1" }]);
});
