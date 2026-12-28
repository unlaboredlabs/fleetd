// A session's tool prompts over the real machine link, with fleetd's fake node: its stream says a session waits on
// a prompt to the instance holding its socket (the first), whose executor writes the thread's row and its
// `thread.waiting`; chat's follower and jobs run on the other, which files the card, takes the person's answer and
// sends it back across to the node. Every card and answer is the hub's own code's, from the package.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ChatHistoryOutput, HumanRequest, RequestsListOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { chatItem } from "fleetd/hub/approvals/outcome";
import { MAIL_NEVER_SENDS } from "fleetd/hub/automations/mail";
import { autoApprovedEntry } from "fleetd/hub/project_lead/checker_rules";
import { promptVerdict } from "fleetd/hub/project_lead/prompt_rules";
import { CAP_FOLDER_MAKE, CAP_ISOLATED, CAP_REPOS } from "fleetd/shared/node_link";
import type { MachineEvent, PendingPermission, SessionCall, SessionError, SessionOutput, SessionSummary } from "fleetd/shared/sessions";
import { clones as hubClones } from "../../node_modules/fleetd/fleetd/src/hub/projects/add.ts";
import { proposal as hubProposal } from "../../node_modules/fleetd/fleetd/src/hub/projects/propose.ts";
import { node as hubNode } from "../../node_modules/fleetd/fleetd/test/project-kit.ts";
import { kit as hubKit } from "../../node_modules/fleetd/fleetd/test/work-kit.ts";
import { addJob } from "../../src/area.ts";
import { check } from "../../src/chat/follow.ts";
import { add } from "../../src/chat/messages.ts";
import { PROMPT_JOB } from "../../src/chat/prompts.ts";
import { grantKey } from "fleetd/hub/google/tools";
import * as google from "../../src/google/store.ts";
import type { Instance } from "../../src/instance.ts";
import { bindRun } from "../../src/leads/requester.ts";
import { intake } from "../../src/orders/workstreams.ts";
import { checkerSeams } from "../../src/projects/checker.ts";
import { LINKED, STAND_INS } from "../../src/projects/seams.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { instance, key, mcpClient, type TestDb, startPair, stopCluster } from "../harness.ts";
import { turn } from "../leads/turn.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const AT = "2031-05-06T07:08:09.000Z";
const p1 = { machineId: "devbox", projectId: "p1" };
const p2 = { machineId: "devbox", projectId: "p2" };

type Refused = { refused: { code: string; message: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let other: TestTeam;
let m: Machine;
let person: Client;

/**
 * What the node answers a session call with: where new projects go and a folder there for a proposal's check, a
 * refusal to make one, and `done` to the rest.
 */
function reply(call: SessionCall): { ok: SessionOutput } | { err: SessionError } {
  if (call.op === "repo_scan") return { ok: { kind: "repos", cloneRoot: "/home/dev/src", repos: [], projectsRoot: "/home/dev/projects" } };
  if (call.op === "folder_make") return call.dryRun ? { ok: { kind: "folder", path: call.path } } : { err: { code: "internal", message: "the disk is full" } };
  return { ok: { kind: "done" } };
}

/** A fake node with sessions: each session call is answered by `reply` and kept, and its stream says what the test tells it. */
type Machine = { node: FakeNode; calls: SessionCall[]; say(event: MachineEvent): void };

async function online(team: TestTeam, n: number): Promise<Machine> {
  const node = new FakeNode(team.at(n).link, { machineId: "devbox", capabilities: [CAP_FOLDER_MAKE, CAP_REPOS], enrollToken: await team.code("devbox") });
  let seq = 1;
  const machine: Machine = { node, calls: [], say: (event) => node.send({ t: "machine_event", seq: ++seq, at: AT, event }) };
  node.ws.addEventListener("message", (e) => {
    const frame = JSON.parse(e.data as string) as Frame;
    if (frame.t !== "session_call") return;
    const call = frame.call as SessionCall;
    if (call.op === "runner_info") return;
    machine.calls.push(call);
    if (call.op === "subscribe") {
      const projects = [p1, p2].map((p) => ({ projectId: p.projectId, title: p.projectId, workspaceRoot: `/home/dev/${p.projectId}`, updatedAt: AT }));
      node.send({ t: "machine_event", seq: 1, at: AT, event: { type: "snapshot", projects, sessions: [] } });
      node.send({ t: "machine_event", seq: 1, at: AT, event: { type: "caught_up" } });
    }
    node.send({ t: "session_reply", id: frame.id, result: reply(call) });
  });
  await until(async () => (await one.service.db.transaction(team.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
  return machine;
}

const session = (sessionId: string, projectId: string, more: Partial<SessionSummary>): SessionSummary => ({
  sessionId,
  projectId,
  title: `Session ${sessionId}`,
  status: "running",
  model: "claude-fable-5",
  effort: "high",
  runtimeMode: "full-access",
  createdAt: AT,
  updatedAt: AT,
  activeRunId: "r1",
  latestRun: { id: "r1", status: "running", ordinal: 1, startedAt: AT },
  ...more,
});

/** The node says the session's run waits on `prompt`. */
const asks = (sessionId: string, prompt: PendingPermission, projectId = "p1") => m.say({ type: "session_updated", ...session(sessionId, projectId, { status: "waiting", pendingPermission: prompt }) });

/** Waits for the thread's event (of the prompt `requestId`, for `thread.waiting`), then runs chat's follower and jobs on `via`. */
async function settle(type: string, sessionId: string, via: Instance = two, requestId?: string): Promise<void> {
  await until(
    async () =>
      (await db.admin`select 1 from events where team_id = ${t.id} and type = ${type} and data ->> 'threadId' = ${sessionId}
        and (${requestId ?? null}::text is null or data #>> '{data,permission,requestId}' = ${requestId ?? null})`).length > 0,
    type,
  );
  await run(via);
}
async function run(via: Instance): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await check(via.service, t.id);
    // Chat's jobs and a proposal's alone: the other areas' (the leads' own start of a lead, a link's silence) aren't this test's.
    await db.admin`delete from jobs where team_id = ${t.id} and kind not like 'chat.%' and kind <> 'projects.proposal'`;
    await db.admin`update jobs set due_at = now() - interval '1 second', leased_until = null where team_id = ${t.id}`;
    await via.jobs();
  }
}

/** Waits until the thread's row says it waits on `requestId`. */
const pending = (requestId: string, threadId = "lead1") =>
  until(async () => (await one.service.db.transaction(t.id, (tx) => store.tracked(tx, { machineId: "devbox", threadId })))?.pending?.requestId === requestId, requestId);
const requests = async (team = t) => (await db.admin<{ data: HumanRequest }[]>`select data from requests where team_id = ${team.id} order by n`).map((r) => r.data);
const request = async (id: string) => (await requests()).find((r) => r.requestId === id) as HumanRequest;
const answers = () => m.calls.filter((c) => c.op === "answer");
const answer = (client: Client, requestId: string, decision: "approve" | "deny", message?: string) =>
  client.call<{ request: HumanRequest } & Refused>("approval_answer", { requestId, decision, ...(message ? { message } : {}) });
const mode = (p: { projectId: string }, value: "ask" | "checker" | "yolo") =>
  db.admin`insert into project_approvals (team_id, machine_id, project_id, mode) values (${t.id}, 'devbox', ${p.projectId}, ${value})
    on conflict (team_id, machine_id, project_id) do update set mode = excluded.mode`;

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
  t = await fresh(db, "acme", [one.httpPort, two.httpPort], one);
  other = await fresh(db, "rival", [one.httpPort, two.httpPort], one);
  m = await online(t, 0);
  expect(await t.holder("devbox")).toBe("one");
  for (const [p, thread] of [[p1, "lead1"], [p2, "lead2"]] as const) {
    await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, 'devbox', ${p.projectId}, ${thread}, ${AT}, 1)`;
  }
  await mode(p1, "ask");
  for (const [id, name] of [["P1", "Dee"], ["P2", "Sam"]]) await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${id}, ${name}, 'admin', 0)`;
  // The person answers through the second instance first: neither holds the machine's socket's instance in mind.
  person = await mcpClient([two.httpPort, one.httpPort], "acme", await key(db, t.id, "desk", { role: "admin", human: true, person: "P1" }));
});
afterAll(async () => {
  m.node.close();
  await Promise.all([t.stop(), other.stop()]);
  await stopCluster(db, one, two);
});

// The prompts that ask are a tool other than a shell command: a shell command never asks, in any mode.
const rmBuild: PendingPermission = { requestId: "perm-1", toolName: "Write", summary: "build/clean.sh", input: { file_path: "build/clean.sh", content: "rm -rf build" } };

test("a lead's prompt is one card in its project's chat, as the hub files it; a task's prompt gets none", async () => {
  asks("lead1", rmBuild);
  await settle("thread.waiting", "lead1", two, "perm-1");
  const [q1, ...rest] = await requests();
  expect(rest).toEqual([]);
  expect(q1).toMatchObject({
    requestId: "Q1",
    projectRef: p1,
    kind: "approval",
    state: "open",
    text: "Write: build/clean.sh",
    permission: { threadId: "lead1", requestId: "perm-1", toolName: "Write", summary: "build/clean.sh", input: rmBuild.input },
  });
  const chat = await person.call<ChatHistoryOutput>("chat_history", { projectRef: p1 });
  expect(chat.messages.map((x) => x.item)).toEqual([chatItem(q1 as HumanRequest)]);
  expect(chat.state.needsYou).toBe(true);
  // The thread's job queued again, and run on both instances at once: they take turns, and the card stays one.
  await one.service.db.transaction(t.id, async (tx) => {
    await addJob(tx, PROMPT_JOB, { ...p1, threadId: "lead1" });
    await addJob(tx, PROMPT_JOB, { ...p1, threadId: "lead1" });
  });
  await Promise.all([one.jobs(), two.jobs()]);
  await run(one);
  expect((await requests()).length).toBe(1);
  expect(answers()).toEqual([]);

  // A session that isn't the project's lead (a task) is not this relay's to answer: no card, no answer.
  asks("task1", { requestId: "perm-t", toolName: "Write", summary: "Makefile", input: { file_path: "Makefile", content: "all:" } });
  await settle("thread.waiting", "task1", two, "perm-t");
  expect((await requests()).length).toBe(1);
  expect(answers()).toEqual([]);
});

test("two approvals at once on two instances: one approves, and the session hears one allow, which runs the input claude asked with", async () => {
  const [x, y] = await Promise.all([answer(person, "Q1", "approve"), answer(person, "Q1", "approve")]);
  const won = x.request ? x : y;
  const lost = x.request ? y : x;
  expect(won.request.state).toBe("approved");
  expect(lost.refused).toMatchObject({ code: "invalid", message: "Q1 is already approved." });
  // The jobs run on the instance without the machine's socket: the answer crosses to the one holding it.
  await run(two);
  await run(one);
  expect(answers()).toEqual([{ op: "answer", sessionId: "lead1", requestId: "perm-1", decision: { behavior: "allow" }, by: "human" }]);
  expect(await request("Q1")).toMatchObject({ state: "approved", evidence: "allowed on devbox, answered by human:desk" });
  // Its jobs run again on either instance: nothing more is sent.
  await run(one);
  await run(two);
  expect(answers().length).toBe(1);
  expect((await request("Q1")).state).toBe("approved");
});

/** The grants left for allowed Google calls: whose session, and the hash of the call on its account. */
const grants = async () => (await db.admin<{ session_id: string; call_hash: string }[]>`select session_id, call_hash from google_grants where team_id = ${t.id}`).map((g) => [g.session_id, g.call_hash]);
/** Another Google account becomes the workspace's connection. */
const connect = (accountId: string) =>
  one.service.db.transaction(t.id, async (tx) => {
    await google.begin(tx, { server: "google", sameOnly: false, accountId, authConfigId: "ac_1", link: "", personId: "p", keyId: "k", startedMs: 0 }, accountId);
    expect(await google.settle(tx, accountId, "google")).toBe(true);
  });

test("an allowed Google send leaves the grant its call runs on, for that session, input and account; one denied, or asked before the account changed, leaves none", async () => {
  const mail = { to: ["x@example.com"], subject: "s", body: "hi" };
  const leaves = [["lead1", createHash("sha256").update(`ca_2 ${grantKey("gmail_send", mail)}`).digest("hex")]];
  await connect("ca_1");
  for (const [n, decision] of (["deny", "approve", "approve"] as const).entries()) {
    const requestId = `perm-g-${n}`;
    asks("lead1", { requestId, toolName: "mcp__google__gmail_send", summary: "gmail_send", input: mail });
    await settle("thread.waiting", "lead1", two, requestId);
    const card = (await requests()).find((r) => r.permission?.requestId === requestId) as HumanRequest;
    // Someone uses another account while the second card waits.
    if (n === 1) await connect("ca_2");
    await answer(person, card.requestId, decision);
    await run(two);
    await run(one);
    expect(answers().at(-1)).toMatchObject({ requestId });
    expect(await grants()).toEqual(n === 2 ? leaves : []);
  }
  await db.admin`delete from google_accounts where team_id = ${t.id}`;
});

test("a shell command never asks, in any mode: the session hears allow at once, with no card", async () => {
  const before = answers().length;
  const cards = (await requests()).length;
  asks("lead1", { requestId: "perm-sh", toolName: "Bash", summary: "rm -rf build && make", input: { command: "rm -rf build && make" } });
  await pending("perm-sh");
  await run(two);
  expect(answers().slice(before)).toEqual([{ op: "answer", sessionId: "lead1", requestId: "perm-sh", decision: { behavior: "allow" }, by: "hub_rule" }]);
  expect((await requests()).length).toBe(cards);
});

test("the project's mode decides as the hub's order has it: YOLO answers at once and logs it, a rule refuses, a first visit asks", async () => {
  await mode(p1, "yolo");
  const before = answers().length;
  const cards = (await requests()).length;
  asks("lead1", { requestId: "perm-5", toolName: "Write", summary: "notes.md", input: { file_path: "notes.md", content: "ls" } });
  await pending("perm-5");
  await run(two);
  expect(answers().slice(before)).toEqual([{ op: "answer", sessionId: "lead1", requestId: "perm-5", decision: { behavior: "allow" }, by: "hub_rule" }]);
  const [logged] = await db.admin<{ at_ms: string; data: unknown }[]>`select at_ms, data from project_auto_approved where team_id = ${t.id}`;
  expect(logged?.data).toEqual(autoApprovedEntry({ tool: "Write", summary: "notes.md", input: { file_path: "notes.md", content: "ls" } }, "yolo", undefined, Number(logged?.at_ms)));

  // The lead's rule comes before the mode: an automation it doesn't have is refused, in the hub's words.
  const confirm = { automationId: "A9" };
  asks("lead1", { requestId: "perm-6", toolName: "mcp__fleetd__automation_confirm", summary: "A9", input: confirm });
  await pending("perm-6");
  await run(two);
  const refusal = promptVerdict("mcp__fleetd__automation_confirm", confirm, undefined) as { deny: string };
  expect(answers().at(-1)).toEqual({ op: "answer", sessionId: "lead1", requestId: "perm-6", decision: { behavior: "deny", message: refusal.deny }, by: "hub_rule" });
  expect((await requests()).length).toBe(cards);

  // In ask mode a first fetch of a site asks; approved, the site is allowed from then on, and the fetch runs.
  await mode(p1, "ask");
  const fetch = { url: "https://example.com/docs", prompt: "read it" };
  asks("lead1", { requestId: "perm-7", toolName: "WebFetch", summary: "example.com", input: fetch });
  await pending("perm-7");
  await run(two);
  const card = (await requests()).at(-1) as HumanRequest;
  expect(card).toMatchObject({ state: "open", permission: { requestId: "perm-7", toolName: "WebFetch", site: "example.com", input: fetch } });
  await answer(person, card.requestId, "approve");
  await run(two);
  expect(answers().at(-1)).toMatchObject({ requestId: "perm-7", decision: { behavior: "allow" } });
  expect(await db.admin`select site, allowed_by from project_sites where team_id = ${t.id}`).toEqual([{ site: "example.com", allowed_by: "human:desk" }]);
});

test("a send in work a new mail started is refused at once, with no card and no checker, in every mode; without that it is asked as before", async () => {
  await one.service.db.transaction(t.id, async (tx) => void (await intake(tx, clock, { projectRef: p1, text: "Kai's invoice", clientRequestId: "mail-1", channel: "test", by: "test", fromMail: true })));
  const cards = (await requests()).length;
  for (const value of ["ask", "checker", "yolo"] as const) {
    await mode(p1, value);
    const requestId = `perm-mail-${value}`;
    asks("lead1", { requestId, toolName: "mcp__internal__send_message", summary: "send_message", input: { text: "It is paid." } });
    await pending(requestId);
    await run(two);
    expect(answers().at(-1)).toEqual({ op: "answer", sessionId: "lead1", requestId, decision: { behavior: "deny", message: MAIL_NEVER_SENDS }, by: "hub_rule" });
  }
  expect((await requests()).length).toBe(cards);
  await db.admin`delete from workstreams where team_id = ${t.id}`;
  await mode(p1, "ask");
  asks("lead1", { requestId: "perm-mail-none", toolName: "mcp__internal__send_message", summary: "send_message", input: { text: "It is paid." } });
  await settle("thread.waiting", "lead1", two, "perm-mail-none");
  const card = (await requests()).at(-1) as HumanRequest;
  expect(card.permission?.requestId).toBe("perm-mail-none");
  await answer(person, card.requestId, "deny");
  await run(two);
});

test("on a machine that says only its latest run, a prompt of the person's turn asks as before while a mail's order is open", async () => {
  await one.service.db.transaction(t.id, async (tx) => {
    await intake(tx, clock, { projectRef: p1, text: "Kai's invoice", clientRequestId: "mail-2", channel: "test", by: "test", fromMail: true });
    await bindRun(tx, p1, { machineId: "devbox", threadId: "lead1" }, "r2", { kind: "steer", personId: "P1" });
  });
  const views = executors(two.service).views as { runs?: unknown };
  const before = views.runs;
  Object.assign(views, { runs: async () => [{ id: "r1", status: "completed", ordinal: 1, startedAt: AT, carriedRunIds: [] }, { id: "r2", status: "running", ordinal: 2, startedAt: AT, carriedRunIds: [] }] });
  try {
    await mode(p1, "ask");
    const prompt = { requestId: "perm-latest", toolName: "mcp__internal__send_message", summary: "send_message", input: { text: "It is paid." } };
    m.say({ type: "session_updated", ...session("lead1", "p1", { status: "waiting", activeRunId: "r2", latestRun: { id: "r2", status: "running", ordinal: 2, startedAt: AT }, pendingPermission: prompt }) });
    await pending("perm-latest");
    await run(two);
    const card = (await requests()).at(-1) as HumanRequest;
    expect(card).toMatchObject({ state: "open", permission: { requestId: "perm-latest" } });
    await answer(person, card.requestId, "deny");
    await run(two);
  } finally {
    Object.assign(views, { runs: before });
    await db.admin`delete from workstreams where team_id = ${t.id}`;
  }
});

/** The card the hub's own `proposal` shows for `input` from a project on devbox, read on a fake node, parsed. */
async function hubCard(input: unknown): Promise<Record<string, unknown>> {
  const k = hubKit();
  hubClones(k.hub);
  await hubNode(k, [CAP_REPOS, CAP_FOLDER_MAKE]);
  const verdict = await hubProposal(k.hub, { machineId: "devbox", projectId: "notes" }, input);
  if (!("ask" in verdict) || !verdict.ask) throw new Error(`the hub showed no card: ${JSON.stringify(verdict)}`);
  return JSON.parse(verdict.ask.input) as Record<string, unknown>;
}

test("a lead's project_propose asks even in YOLO, its card is exactly what would be made, and only the person's approval tries it", async () => {
  await mode(p1, "yolo");
  const before = answers().length;
  const input = { title: "Shop" };
  asks("lead1", { requestId: "perm-p", toolName: "mcp__fleetd__project_propose", summary: "Shop", input });
  await settle("thread.waiting", "lead1", two, "perm-p");
  expect(answers().length).toBe(before);
  const card = (await requests()).at(-1) as HumanRequest;
  expect(card).toMatchObject({ state: "open", text: "mcp__fleetd__project_propose: Shop", permission: { requestId: "perm-p", input, preview: { tool: "project_propose", title: "Create the bot “Shop”" } } });
  // The card says what the hub's own says for the same call, field for field; only the folder is the machine's,
  // and its words say "in this workspace" where the hub's say "on this hub" or "on this workspace".
  const shown = JSON.parse(card.permission?.preview?.input ?? "") as Record<string, unknown>;
  expect(shown).toMatchObject({ title: "Shop", repo: null, machineId: "devbox", path: "/home/dev/projects/shop" });
  const hub = await hubCard(input);
  expect(shown.projectId).toMatch(/^[a-f0-9-]{36}$/);
  expect(hub.projectId).toMatch(/^[a-f0-9-]{36}$/);
  expect(shown).toEqual({ ...hub, projectId: shown.projectId, what: String(hub.what).replace(/Everyone on this (hub|workspace)/, "Everyone in this workspace"), path: shown.path });
  // Approved: the projects area tries to make it, the node refuses, and the session hears why, in the hub's words.
  expect((await answer(person, card.requestId, "approve")).request.state).toBe("approved");
  await run(two);
  const failed = await request(card.requestId);
  expect(failed).toMatchObject({ state: "failed", finishedAt: AT });
  const page = await person.call<ChatHistoryOutput>("chat_history", { projectRef: p1 });
  expect(page.messages.find((m) => m.item?.requestId === card.requestId)?.item).toMatchObject({
    state: "failed", note: "The computer is out of disk space.", permission: { preview: card.permission!.preview },
  });
  expect(answers().slice(before)).toEqual([
    { op: "answer", sessionId: "lead1", requestId: "perm-p", decision: { behavior: "deny", message: `human:desk approved it (${card.requestId}), but the bot was not created: ${failed.evidence!.replaceAll("\n", " ")}` }, by: "hub_rule" },
  ]);
  await mode(p1, "ask");
});

test("only those the hub lets answer do: two teams apart, an agent key, a key without operate", async () => {
  await mode(p2, "ask");
  asks("lead2", { requestId: "perm-8", toolName: "Write", summary: "diary.md", input: { file_path: "diary.md", content: "dear diary" } }, "p2");
  await settle("thread.waiting", "lead2", two, "perm-8");
  const diary = (await requests()).at(-1) as HumanRequest;
  expect(diary).toMatchObject({ projectRef: p2, state: "open" });

  // Another team has no such request, sees none and answers none, through either instance.
  const rival = await mcpClient([one.httpPort, two.httpPort], "rival", await key(db, other.id, "desk", { role: "admin", human: true }));
  expect((await rival.call<RequestsListOutput>("requests_list", {})).requests).toEqual([]);
  expect((await answer(rival, diary.requestId, "approve")).refused.code).toBe("not_found");
  expect(await requests(other)).toEqual([]);

  // A shared project's card: an agent key answers nothing, nor a person's key that may only read.
  asks("lead1", { requestId: "perm-9", toolName: "Write", summary: "Makefile", input: { file_path: "Makefile", content: "all:" } });
  await settle("thread.waiting", "lead1", two, "perm-9");
  const shared = (await requests()).find((r) => r.permission?.requestId === "perm-9") as HumanRequest;
  expect(shared).toMatchObject({ projectRef: p1, state: "open", permission: { requestId: "perm-9" } });
  const agent = await mcpClient([two.httpPort], "acme", await key(db, t.id, "agent", { role: "admin" }));
  expect((await answer(agent, shared.requestId, "approve")).refused).toMatchObject({ code: "forbidden", message: "Only a person approves or denies a request." });
  const reader = await mcpClient([two.httpPort], "acme", await key(db, t.id, "reader", { role: "read", human: true, person: "P1" }));
  expect((await answer(reader, shared.requestId, "approve")).refused).toMatchObject({ code: "forbidden", message: "This key lacks the operate role." });
  expect((await request(shared.requestId)).state).toBe("open");
  // A person with operate answers it.
  expect((await answer(person, diary.requestId, "deny")).request.state).toBe("denied");
  await run(two);
  expect(answers().at(-1)).toMatchObject({ sessionId: "lead2", requestId: "perm-8", decision: { behavior: "deny" } });
});

test("a Google send the checker allowed, or blocked and a person allowed anyway, leaves no grant when the account changed since it was asked", async () => {
  const mail = { to: ["x@example.com"], subject: "s", body: "hi" };
  await mode(p1, "checker");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_ada', 'Ada', 'owner', 0)`;
  await one.service.db.transaction(t.id, async (tx) => {
    const { message } = await add(tx, clock, p1, { author: "human", person: { personId: "p_ada", name: "Ada" }, text: "Send x@example.com a mail with the subject s that says hi" });
    await turn(tx, p1, "lead1", { kind: "unknown" });
    await bindRun(tx, p1, { machineId: "devbox", threadId: "lead1" }, "r1", { kind: "chat", messageIds: [message.messageId] });
  });
  await connect("ca_1");
  const checker = checkerSeams(two.service);
  await db.admin`delete from google_grants where team_id = ${t.id}`;
  let decides = async () => "go";
  checker.seams = { ...STAND_INS, machines: { ...LINKED, link: async () => ({ linked: true, ready: true, capabilities: [CAP_ISOLATED] }) } };
  checker.reads = async () => [];
  checker.turn = { run: async () => JSON.stringify({ verdict: await decides(), reason: "as you asked" }) };
  /** The lead asks for the send; how it was answered, and how many grants that left. */
  const sends = async (requestId: string) => {
    const pendingPermission = { requestId, toolName: "mcp__google__gmail_send", summary: "gmail_send", input: mail };
    m.say({ type: "session_updated", ...session("lead1", "p1", { status: "waiting", pendingPermission, turnRunIds: ["r1"], turnInputsComplete: true }) });
    await settle("thread.waiting", "lead1", two, requestId);
    const last = answers().at(-1) as { requestId: string; decision: { behavior: string }; by: string };
    expect([last.requestId, last.by]).toEqual([requestId, "hub_rule"]);
    return [last.decision.behavior, (await grants()).length];
  };
  decides = async () => (await connect("ca_2"), "go");
  expect(await sends("perm-c1")).toEqual(["allow", 0]);
  // Blocked, allowed anyway by a person, and the account changed before the lead asked again.
  decides = async () => "block";
  expect(await sends("perm-c2")).toEqual(["deny", 0]);
  const card = (await requests()).find((r) => r.permission?.requestId === "perm-c2") as HumanRequest;
  await answer(person, card.requestId, "approve");
  await run(two);
  await connect("ca_3");
  expect(await sends("perm-c3")).toEqual(["allow", 0]);
  // That approval is used up: the next is asked of the account connected now.
  decides = async () => "go";
  expect(await sends("perm-c4")).toEqual(["allow", 1]);
});
