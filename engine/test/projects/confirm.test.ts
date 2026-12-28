// A lead's confirm step over the real machine link, with fleetd's fake node, on two instances and two teams.
// The node asks before the call runs: its stream says the lead waits on the prompt `mcp__fleetd__confirm_step` to the
// instance holding its socket, chat's relay (the hub's own permissions.ts) decides it by the project's mode on the
// other, and the node hears allow or deny; once let through, the node sends the `lead_call` and the projects area
// answers "click it now", in the words the hub's own confirm.ts answers with.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { HumanRequest, RequestsListOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { preview, refused } from "fleetd/hub/project_lead/confirm_rules";
import { ToolError } from "fleetd/shared/errors";
import type { MachineEvent, PendingPermission, SessionCall, SessionSummary } from "fleetd/shared/sessions";
import { answer as hubConfirm } from "../../node_modules/fleetd/fleetd/src/hub/project_lead/confirm.ts";
import { kit as hubKit, project as hubProject } from "../../node_modules/fleetd/fleetd/test/work-kit.ts";
import { check } from "../../src/chat/follow.ts";
import type { Instance } from "../../src/instance.ts";
import { type CheckerLaunch, checkerSeams } from "../../src/projects/checker.ts";
import { LINKED, STAND_INS } from "../../src/projects/seams.ts";
import { CAP_ISOLATED } from "fleetd/shared/node_link";
import * as store from "../../src/tasks/executor/store.ts";
import { instance, key, mcpClient, type TestDb, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const AT = "2031-05-06T07:08:09.000Z";
const TOOL = "mcp__fleetd__confirm_step";

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused: { code: string; message: string } };
type Answered = { op: "answer"; sessionId: string; requestId: string; decision: { behavior: string; message?: string; updatedInput?: unknown }; by: string };
type Result = { id: string; result?: Record<string, unknown>; error?: { code: string; message: string; fix?: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let rival: TestTeam;
/** The team's machine, its link held by instance one, and a second one held by instance two. */
let devbox: Machine;
let laptop: Machine;
let person: Client;

/** fleetd's fake node with sessions on `machineId`: its stream says what the test tells it, and it keeps what it was asked. */
type Machine = { id: string; node: FakeNode; calls: SessionCall[]; say(event: MachineEvent): void };

async function online(team: TestTeam, n: number, machineId: string, projects: string[]): Promise<Machine> {
  const node = new FakeNode(team.at(n).link, { machineId, enrollToken: await team.code(machineId) });
  let seq = 1;
  const m: Machine = { id: machineId, node, calls: [], say: (event) => node.send({ t: "machine_event", seq: ++seq, at: AT, event }) };
  node.ws.addEventListener("message", (e) => {
    const frame = JSON.parse(e.data as string) as Frame;
    if (frame.t !== "session_call") return;
    const call = frame.call as SessionCall;
    if (call.op === "runner_info") return;
    m.calls.push(call);
    if (call.op === "subscribe") {
      const shown = projects.map((p) => ({ projectId: p, title: p, workspaceRoot: `/home/dev/${p}`, updatedAt: AT }));
      node.send({ t: "machine_event", seq: 1, at: AT, event: { type: "snapshot", projects: shown, sessions: [] } });
      node.send({ t: "machine_event", seq: 1, at: AT, event: { type: "caught_up" } });
    }
    node.send({ t: "session_reply", id: frame.id, result: { ok: { kind: "done" } } });
  });
  await until(async () => (await one.service.db.transaction(team.id, (tx) => store.liveSince(tx, machineId)))?.caughtUp, `${machineId} caught up`);
  return m;
}

const session = (sessionId: string, projectId: string, pending?: PendingPermission): SessionSummary => ({
  sessionId,
  projectId,
  title: `Session ${sessionId}`,
  status: pending ? "waiting" : "running",
  model: "claude-fable-5",
  effort: "high",
  runtimeMode: "full-access",
  createdAt: AT,
  updatedAt: AT,
  activeRunId: "r1",
  latestRun: { id: "r1", status: "running", ordinal: 1, startedAt: AT },
  ...(pending ? { pendingPermission: pending } : {}),
});

const steps = {
  booking: { site: "lupa.example", button: "Complete reservation", does: "Books a table for two at Lupa, Sat 8 pm", page: "Table for 2 · Sat 8 pm" },
  cancel: { site: "news.example", button: "Cancel subscription", does: "Ends the monthly subscription at the end of the month" },
  pays: { site: "shop.example", button: "Place order", does: "Buys one mug for 12.50 EUR" },
};

/** The lead of `projectId` on `m` waits on its confirm step `requestId`. */
function asks(m: Machine, threadId: string, projectId: string, requestId: string, input: Record<string, unknown>): void {
  m.say({ type: "session_updated", ...session(threadId, projectId, { requestId, toolName: TOOL, summary: `confirm on ${String(input.site)}`, input }) });
}
/** The run goes on with no prompt: what a node says once its prompt is answered. */
const goesOn = (m: Machine, threadId: string, projectId: string) => m.say({ type: "session_updated", ...session(threadId, projectId) });

const answers = (m: Machine) => m.calls.filter((c) => c.op === "answer") as unknown as Answered[];
const requests = async (team = t) => (await db.admin<{ data: HumanRequest }[]>`select data from requests where team_id = ${team.id} order by n`).map((r) => r.data);
const card = async (requestId: string) => (await requests()).find((r) => r.permission?.requestId === requestId);
const decide = (requestId: string, decision: "approve" | "deny", message?: string, as = person) =>
  as.call<{ request: HumanRequest } & Refused>("approval_answer", { requestId, decision, ...(message ? { message } : {}) });
const mode = (m: Machine, projectId: string, value: "ask" | "checker" | "yolo" | undefined) =>
  value === undefined
    ? db.admin`delete from project_approvals where team_id = ${t.id} and machine_id = ${m.id} and project_id = ${projectId}`
    : db.admin`insert into project_approvals (team_id, machine_id, project_id, mode) values (${t.id}, ${m.id}, ${projectId}, ${value})
        on conflict (team_id, machine_id, project_id) do update set mode = excluded.mode`;

/**
 * Chat's follower and jobs on `via`, round by round, until `look` sees what the test waits for: at most 20 rounds,
 * then loud. Other areas' jobs (a lead's start, a link's silence) aren't this test's and go.
 */
async function rounds(via: Instance, what: string, look: () => Promise<unknown>): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (await look()) return;
    await check(via.service, t.id);
    await db.admin`delete from jobs where team_id = ${t.id} and kind not like 'chat.%'`;
    await db.admin`update jobs set due_at = now() - interval '1 second', leased_until = null where team_id = ${t.id}`;
    await via.jobs();
  }
  throw new Error(`${what}: still not so after 20 rounds of chat's jobs`);
}
/** Three more rounds of chat's jobs on `via`, all made due: what was done is done once. */
async function again(via: Instance): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await check(via.service, t.id);
    await db.admin`delete from jobs where team_id = ${t.id} and kind not like 'chat.%'`;
    await db.admin`update jobs set due_at = now() - interval '1 second', leased_until = null where team_id = ${t.id}`;
    await via.jobs();
  }
}
/** Waits until the thread's row says it waits on `requestId`: the instance holding the socket wrote it. */
const pending = (m: Machine, threadId: string, requestId: string) =>
  until(async () => (await one.service.db.transaction(t.id, (tx) => store.tracked(tx, { machineId: m.id, threadId })))?.pending?.requestId === requestId, requestId);
/** The node's answers to `requestId` once one came. */
async function answered(m: Machine, threadId: string, requestId: string, via: Instance = two): Promise<Answered[]> {
  await pending(m, threadId, requestId);
  await rounds(via, `the answer to ${requestId}`, async () => answers(m).some((a) => a.requestId === requestId));
  return answers(m).filter((a) => a.requestId === requestId);
}

/** The node's `lead_call` from `cwd`, for `threadId`: what came back down its link. */
async function leadCall(m: Machine, id: string, cwd: string, threadId: string | undefined, call: Record<string, unknown>): Promise<Result> {
  m.node.send({ t: "lead_call", id, cwd, ...(threadId ? { threadId } : {}), call });
  const { t: _t, binary: _b, ...result } = await m.node.next((f) => f.t === "lead_result" && f.id === id);
  return result as unknown as Result;
}

/** What the hub's own confirm.ts answers its lead for `step`, on a hub that has the project. */
function hubAnswer(step: Record<string, unknown>, agent: LeadCaller["agent"] = { kind: "lead" }): Result["result"] | Result["error"] {
  const k = hubKit();
  const r = { machineId: "devbox", projectId: "p1" };
  hubProject(k.hub, r);
  try {
    return hubConfirm(k.hub, { by: "lead:devbox/p1", projectRef: r, agent, via: "devbox" }, { op: "confirm_step", ...step } as never);
  } catch (error) {
    if (error instanceof ToolError) return error.toJSON();
    throw error;
  }
}

/** The checker's session on `via` answers `reply`, on a machine that can hold it apart; each launch is kept. */
function checker(via: Instance, reply: string): CheckerLaunch[] {
  const launched: CheckerLaunch[] = [];
  checkerSeams(via.service).seams = { ...STAND_INS, machines: { ...LINKED, link: async () => ({ linked: true, ready: true, capabilities: [CAP_ISOLATED] }) } };
  checkerSeams(via.service).reads = async () => [];
  checkerSeams(via.service).turn = {
    run: async (_run, _r, _person, launch) => {
      launched.push(launch);
      return reply;
    },
  };
  return launched;
}

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
  t = await fresh(db, "acme", [one.httpPort, two.httpPort], one);
  rival = await fresh(db, "rival", [one.httpPort, two.httpPort], one);
  devbox = await online(t, 0, "devbox", ["p1", "p2"]);
  laptop = await online(t, 1, "laptop", ["p3"]);
  expect([await t.holder("devbox"), await t.holder("laptop")]).toEqual(["one", "two"]);
  for (const [m, p, thread] of [[devbox, "p1", "lead1"], [devbox, "p2", "lead2"], [laptop, "p3", "lead3"]] as const) {
    await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, ${m.id}, ${p}, ${thread}, ${AT}, 1)`;
  }
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'P1', 'Dee', 'admin', 0)`;
  // The person answers through the instance that doesn't hold devbox's link.
  person = await mcpClient([two.httpPort], "acme", await key(db, t.id, "desk", { role: "admin", human: true, person: "P1" }));
});
afterAll(async () => {
  checkerSeams(two.service).seams = STAND_INS;
  devbox.node.close();
  laptop.node.close();
  await Promise.all([t.stop(), rival.stop()]);
  await stopCluster(db, one, two);
});

test("a step that pays, orders or trades is refused in every mode, with no card, in the hub's words", async () => {
  const why = refused(steps.pays) as string;
  expect(why).toStartWith("Blocked by fleetd: this step pays, orders or trades");
  const cards = (await requests()).length;
  checker(two, '{"verdict":"go","reason":"you asked for it"}');
  for (const [i, m] of (["yolo", "checker", "ask"] as const).entries()) {
    await mode(devbox, "p1", m);
    asks(devbox, "lead1", "p1", `perm-pay${i}`, steps.pays);
    expect(await answered(devbox, "lead1", `perm-pay${i}`)).toEqual([
      { op: "answer", sessionId: "lead1", requestId: `perm-pay${i}`, decision: { behavior: "deny", message: why }, by: "hub_rule" },
    ]);
    goesOn(devbox, "lead1", "p1");
  }
  expect((await requests()).length).toBe(cards);
  checkerSeams(two.service).seams = STAND_INS;
});

test("in ask mode the person's answer, given on the other instance, releases the lead once; a denial reaches it as a refusal", async () => {
  await mode(devbox, "p1", "ask");
  asks(devbox, "lead1", "p1", "perm-a1", steps.booking);
  await pending(devbox, "lead1", "perm-a1");
  await rounds(two, "the card", async () => (await card("perm-a1"))?.state === "open");
  const q = (await card("perm-a1")) as HumanRequest;
  expect(q).toMatchObject({ projectRef: { machineId: "devbox", projectId: "p1" }, kind: "approval", permission: { toolName: TOOL, input: steps.booking, preview: preview(steps.booking) } });
  // Two approvals at once: one wins, and the session hears one allow, crossed from instance two to devbox's on one.
  const [x, y] = await Promise.all([decide(q.requestId, "approve"), decide(q.requestId, "approve")]);
  expect([x, y].filter((r) => r.request?.state === "approved")).toHaveLength(1);
  expect([x, y].find((r) => r.refused)?.refused).toMatchObject({ code: "invalid", message: `${q.requestId} is already approved.` });
  expect(await answered(devbox, "lead1", "perm-a1")).toEqual([
    { op: "answer", sessionId: "lead1", requestId: "perm-a1", decision: { behavior: "allow" }, by: "human" },
  ]);
  // Its jobs run again on both instances: nothing more is sent.
  await again(one);
  await again(two);
  expect(answers(devbox).filter((a) => a.requestId === "perm-a1")).toHaveLength(1);
  goesOn(devbox, "lead1", "p1");
  expect((await leadCall(devbox, "c3", "/home/dev/p1", "lead1", { op: "confirm_step", ...steps.booking })).result?.button).toBe("Complete reservation");

  // Denied: the session hears who said no and why, which is the refusal its lead reads; nothing tells it to click.
  asks(devbox, "lead1", "p1", "perm-a2", steps.cancel);
  await pending(devbox, "lead1", "perm-a2");
  await rounds(two, "the card", async () => (await card("perm-a2"))?.state === "open");
  const q2 = (await card("perm-a2")) as HumanRequest;
  expect((await decide(q2.requestId, "deny", "keep it")).request.state).toBe("denied");
  expect(await answered(devbox, "lead1", "perm-a2")).toEqual([
    { op: "answer", sessionId: "lead1", requestId: "perm-a2", decision: { behavior: "deny", message: `human:desk said no (${q2.requestId}): keep it` }, by: "human" },
  ]);
  goesOn(devbox, "lead1", "p1");
});

test("only a project's lead confirms, and only for a project the team has and hasn't archived, as the hub refuses", async () => {
  // A person's own shell in the project's workspace: the hub's refusal, word for word.
  const shell = await leadCall(devbox, "c4", "/home/dev/p1", undefined, { op: "confirm_step", ...steps.booking });
  expect(shell).toEqual({ id: "c4", error: hubAnswer(steps.booking, { kind: "person" }) as Result["error"] });
  expect(shell.error?.message).toBe("Only a bot confirms a step on a site.");
  // An archived project's lead.
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${t.id}, 'devbox', 'p2', ${NOW})`;
  expect((await leadCall(devbox, "c5", "/home/dev/p2", "lead2", { op: "confirm_step", ...steps.booking })).error).toEqual({
    code: "forbidden",
    message: "This bot is archived, or the workspace doesn't have it: its lead works with no other bot.",
    fix: "Bring it back from the app first.",
  });
  // A call that isn't one, refused by the contract before any handler.
  expect((await leadCall(devbox, "c6", "/home/dev/p1", "lead1", { op: "confirm_step", site: "lupa.example", button: "Book", does: "x", page: "x".repeat(4001) })).error?.code).toBe("invalid");
});

test("another team's node reaches nothing of this team's project, and its person answers none of its cards", async () => {
  const theirs = await online(rival, 0, "devbox", []);
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${rival.id}, 'devbox', 'p1', 'lead1', ${AT}, 1)`;
  const before = await requests();
  const said = await leadCall(theirs, "r1", "/home/dev/p1", "lead1", { op: "confirm_step", ...steps.booking });
  expect(said.error?.code).toBe("forbidden");
  expect(said.result).toBeUndefined();
  // This team's open card, which the rival's person neither sees nor answers, on either instance.
  await mode(devbox, "p1", "ask");
  asks(devbox, "lead1", "p1", "perm-r", steps.booking);
  await pending(devbox, "lead1", "perm-r");
  await rounds(two, "the card", async () => (await card("perm-r"))?.state === "open");
  const q = (await card("perm-r")) as HumanRequest;
  for (const port of [one.httpPort, two.httpPort]) {
    const them = await mcpClient([port], "rival", await key(db, rival.id, `desk${port}`, { role: "admin", human: true }));
    expect((await them.call<RequestsListOutput>("requests_list", {})).requests).toEqual([]);
    expect((await decide(q.requestId, "approve", undefined, them)).refused.code).toBe("not_found");
  }
  expect((await card("perm-r"))?.state).toBe("open");
  expect((await requests()).length).toBe(before.length + 1);
  expect(await requests(rival)).toEqual([]);
  theirs.node.close();
});
