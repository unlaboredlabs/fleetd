// A project's approval checker (src/projects/checker.ts) on two instances: the floors refused with no session, a
// plain public read let through, the session's verdict decided by the review's rules, anything it can't decide asking
// the person with why, and another team's chat never in a team's review. The session itself runs on fleetd's own
// fake node through the tasks area's launch: started through the instance that doesn't hold the machine's socket,
// woken by its end event, read, stopped and forgotten. No `claude` runs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ProjectApprovals } from "fleetd/contracts";
import type { Action } from "fleetd/hub/approvals/ports";
import { CHECKER_EFFORT, CHECKER_MODEL } from "fleetd/hub/project_lead/checker_modes";
import { CAP_ISOLATED, CAP_USAGE_TAGS } from "fleetd/shared/node_link";
import { create, open, update } from "../../src/automations/automations.ts";
import { seams } from "../../src/automations/seams.ts";
import { bindRun, wakeOrigin } from "../../src/leads/requester.ts";
import { turn } from "../leads/turn.ts";
import { ensureChat } from "../../src/chat/flow.ts";
import { add } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { type CheckerLaunch, checkerSeams, checkAction } from "../../src/projects/checker.ts";
import { LINKED, STAND_INS } from "../../src/projects/seams.ts";
import { envApply } from "../../src/projects/settings.ts";
import { launch } from "../../src/tasks/executor/sessions.ts";
import { online, running, snapshot } from "../tasks/machine.ts";
import { instance, project, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const r = { machineId: "devbox", projectId: "p1" };
const settings: ProjectApprovals = { mode: "checker", defaults: true, model: CHECKER_MODEL, effort: CHECKER_EFFORT } as ProjectApprovals;

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of its own with project p1 on its `devbox`, Ada its owner, and the person's `said` in its chat. */
async function a(name: string, said: string[] = []) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await project(db, t.id, r.machineId, r.projectId);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_ada', 'Ada', 'owner', 0)`;
  await db.admin`insert into project_settings (team_id, machine_id, project_id) values (${t.id}, ${r.machineId}, ${r.projectId})`;
  await one.service.db.transaction(t.id, async (tx) => {
    await ensureChat(tx, clock, r);
    const person = { personId: "p_ada", name: "Ada" };
    const messages = [];
    for (const text of said) messages.push((await add(tx, clock, r, { author: "human", person, text })).message.messageId);
    await turn(tx, r, "lead-1", { kind: "chat", messageIds: messages });
  });
  return t;
}

const check = (t: TestTeam, action: Action, via = two) => checkAction({ service: via.service, team: t.id, clock }, r, "lead-1", action, settings);

/** The checker's machine as the link would say, and its session's reply (or why it has none); each launch is kept. */
function fake(via: Instance, reply: string | Error, capabilities = [CAP_ISOLATED], online = (_m: string) => true) {
  const launched: CheckerLaunch[] = [];
  checkerSeams(via.service).seams = { ...STAND_INS, machines: { ...LINKED, link: async (_tx, m) => (online(m) ? { linked: true, ready: true, capabilities } : undefined) } };
  checkerSeams(via.service).turn = {
    run: async (_run, _r, _person, launch) => {
      launched.push(launch);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return launched;
}

const send: Action = {
  tool: "mcp__gmail__send_email",
  summary: "Send an email to bob@example.com",
  input: { to: "bob@example.com", subject: "Menu", body: "Here it is" },
  preview: { action: "send", tool: "gmail", title: "Send an email" } as Action["preview"],
};

test("the floors are refused with no session, whatever the mode; a plain public read passes on its rule", async () => {
  const t = await a("floors", ["read me the Bun article"]);
  const launched = fake(two, '{"verdict":"go","reason":"you asked for it"}');
  const transfer = await check(t, { tool: "mcp__bank__transfer_money", summary: "Move money", input: { amount: 100 } });
  expect(transfer).toEqual({ note: { verdict: "block", reason: expect.stringContaining("never moves money") } });
  const read = await check(t, { tool: "mcp__fleetd_browser__open", summary: "Open a page", input: { url: "https://en.wikipedia.org/wiki/Bun" }, site: "en.wikipedia.org" });
  expect(read).toEqual({ publicRead: true });
  expect(launched).toEqual([]);
});

test("a team's review holds its own chat, never another team's", async () => {
  const ours = await a("ours", ["email bob@example.com the menu"]);
  const theirs = await a("theirs", ["send carol@example.org the secret plans"]);
  const launched = fake(two, '{"verdict":"ask","reason":"check with you first"}');
  expect(await check(ours, send)).toEqual({ note: { verdict: "ask", reason: "check with you first" } });
  expect(await check(theirs, send)).toEqual({ note: { verdict: "ask", reason: "check with you first" } });
  const [mine, other] = launched.map((l) => l.input.prompt);
  expect(mine).toContain("bob@example.com the menu");
  expect(mine).not.toContain("carol@example.org");
  expect(other).toContain("carol@example.org");
  expect(other).not.toContain("bob@example.com the menu");
});


test("a moved lead's check runs where the lead runs now, in its checkout there, not on its bot's offline machine", async () => {
  const t = await a("moved", ["email bob@example.com the menu"]);
  await db.admin`update leads set thread_machine = 'cloudbox' where team_id = ${t.id}`;
  await db.admin`update threads set machine_id = 'cloudbox' where team_id = ${t.id}`;
  await db.admin`update machine_links set machine_id = 'cloudbox' where team_id = ${t.id} and machine_id = 'devbox'`;
  await db.admin`update lead_run_inputs set thread_machine = 'cloudbox' where team_id = ${t.id}`;
  await db.admin`insert into project_checkouts (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
    values (${t.id}, 'devbox', 'p1', 'cloudbox', '', 'p1-here', '/work/p1-here', 0)`;
  const launched = fake(two, '{"verdict":"ask","reason":"check with you first"}', [CAP_ISOLATED], (m) => m === "cloudbox");
  expect(await check(t, send)).toEqual({ note: { verdict: "ask", reason: "check with you first" } });
  expect(launched.map((l) => [l.machineId, l.input.projectId])).toEqual([["cloudbox", "p1-here"]]);
  await one.service.db.transaction(t.id, (tx) => envApply(tx, r, [{ name: "CLIPROXY_USAGE_TAGS", value: "1", bytes: 1 }], [], new Date(NOW).toISOString()));
  const machine = await online(t, 0, (call, link) => {
    if (call.op === "subscribe") return snapshot(1, [])(call, link);
    if (call.op === "launch") return { kind: "launched", summary: running(call.sessionId, call.runId) };
    return undefined;
  }, { machineId: "cloudbox", capabilities: [CAP_ISOLATED, CAP_USAGE_TAGS] });
  try {
    const checker = launched[0]!;
    await launch(two.service, t.id, checker.machineId, checker.input, checker.options);
    expect(machine.calls.find((call) => call.op === "launch")?.usageBotId).toBe(r.projectId);
  } finally {
    machine.node.close();
  }
});


test("a check sees only the active request or the approved run for its own order", async () => {
  const t = await a("scoped", ["Current request for the menu"]);
  const launched = fake(two, '{"verdict":"go","reason":"requested"}');
  const make = async (prompt: string, projectRef = r) => one.service.db.transaction(t.id, async (tx) => {
    const c = { tx, clock, seams };
    const [automation] = await create(c, { projectRef, name: prompt, prompt, confirmed: true, by: "owner", webhook: false });
    const [, run] = await open(c, automation.automationId, { kind: "schedule", dueMs: clock.now() });
    return { kind: "intent" as const, workstreamId: run.workstreamId!, text: prompt, id: automation.automationId };
  });
  const own = await make("Scheduled menu delivery");
  const unrelated = await make("Unrelated weather report");
  await project(db, t.id, r.machineId, "other");
  const foreign = await make("Another bot report", { ...r, projectId: "other" });
  await one.service.db.transaction(t.id, (tx) => add(tx, clock, r, { author: "human", person: { personId: "p_other", name: "Lou" }, text: "Someone else's message" }));
  await check(t, send);
  expect(launched[0]?.input.prompt).toContain("Current request for the menu");
  expect(launched[0]?.input.prompt).not.toContain("Someone else's message");
  expect(launched[0]?.input.prompt).not.toContain(own.text);
  const wake = (...triggers: Parameters<typeof wakeOrigin>[0]) => one.service.db.transaction(t.id, (tx) => turn(tx, r, "lead-1", wakeOrigin(triggers)));
  await wake(own);
  expect(await check(t, send)).toMatchObject({ note: { verdict: "go" } });
  expect(launched[1]?.input.prompt).toContain(own.text);
  expect(launched[1]?.input.prompt).not.toContain(unrelated.text);
  expect(launched[1]?.input.prompt).not.toContain("Current request for the menu");
  await wake({ kind: "line", line: "task_result", workstreamId: own.workstreamId, text: unrelated.workstreamId });
  expect(await check(t, send)).toMatchObject({ note: { verdict: "go" } });
  expect(launched[2]?.input.prompt).toContain(own.text);
  expect(launched[2]?.input.prompt).not.toContain(unrelated.text);
  for (const inputs of [[foreign], [own, unrelated], [{ kind: "line" as const, line: "train" as const, text: own.workstreamId }]]) {
    await wake(...inputs);
    expect(await check(t, send)).toMatchObject({ note: { verdict: "ask" } });
  }
  await wake(own);
  await one.service.db.transaction(t.id, (tx) => update({ tx, clock, seams }, own.id, { prompt: "New instructions", confirmed: true }, "owner"));
  expect(await check(t, send)).toMatchObject({ note: { verdict: "ask" } });
  expect(launched).toHaveLength(3);
});

test("a request that joined background work is decided in a turn of its own, with no card before", async () => {
  const t = await a("joined", ["Send the menu to Lou"]);
  const launched = fake(two, '{"verdict":"go","reason":"requested"}');
  await one.service.db.transaction(t.id, async (tx) => {
    const lead = { machineId: r.machineId, threadId: "lead-1" };
    const [said] = await tx<{ run: string }[]>`select run_id as run from lead_run_inputs`;
    await bindRun(tx, r, lead, "wake", { kind: "background" });
    await tx`update threads set tracked = tracked || ${{ runId: "wake", activeRunId: "wake", turnRunIds: ["wake", said!.run] }}::jsonb`;
  });
  const own = () => db.admin`select client_request_id as request from queued_writes where team_id = ${t.id}`;
  for (let i = 0; i < 2; i++) expect(await check(t, send)).toEqual({ later: expect.stringContaining("a turn of its own right after this one") });
  expect(launched).toHaveLength(0);
  expect(await own()).toHaveLength(1);
  const [said] = await db.admin<{ id: string }[]>`select data ->> 'messageId' as id from chat_messages where team_id = ${t.id}`;
  await one.service.db.transaction(t.id, (tx) => turn(tx, r, "lead-1", { kind: "chat", messageIds: [said!.id] }));
  expect(await check(t, send)).toMatchObject({ note: { verdict: "go" } });
});

test("other chat remains private in URL checks but is not an instruction", async () => {
  const t = await a("private-path", ["Review the notes"]);
  await one.service.db.transaction(t.id, (tx) => add(tx, clock, r, { author: "human", person: { personId: "p_other", name: "Lou" }, text: "orange folder" }));
  const launched = fake(two, '{"verdict":"ask","reason":"Check first"}');
  const action = { tool: "mcp__fleetd_browser__open", summary: "Open a page", input: { url: "https://example.org/orange-folder" }, site: "example.org" };
  expect(await check(t, action)).not.toHaveProperty("publicRead");
  expect(launched[0]?.input.prompt).toContain("Review the notes");
});
