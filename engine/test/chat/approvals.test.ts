// Requests and approved commands on two instances. The machine link is a fake both instances share (as the link
// area's rows and peer path make it one): it records the frames sent and says which link the machine is on. What a
// node answers is handed to whichever instance the test names, as it reaches the instance holding the socket.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatHistoryOutput, EventsListOutput, HumanRequest, RequestsListOutput, SecretSubmitOutput } from "fleetd/contracts";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { find } from "../../src/chat/find.ts";
import { LEAD_CALLS } from "../../src/chat/lead_calls.ts";
import { add, chatStates, needsYou } from "../../src/chat/messages.ts";
import { type Link, type LinkState, NO_VAULT, ports, type Vault } from "../../src/chat/ports.ts";
import { create, gatedResult, get } from "../../src/chat/requests.ts";
import type { Instance } from "../../src/instance.ts";
import { digestToSend } from "../../src/leads/lead_wakes.ts";
import { SOURCE_ROWS } from "../../src/leads/ports.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let person: Client;
let agent: Client;
let other: Client;
let secrets: { person: string; agent: string };
let p1: { machineId: string; projectId: string };

/** The machines' links, and every frame sent down one. */
const links = new Map<string, LinkState>();
const sent: { team: string; machine: string; frame: Record<string, unknown> }[] = [];
const link: Link = {
  async send(_service, teamId, machine, frame, tx) {
    // Where the link is, read in the caller's transaction, as the link area reads a machine's holder.
    await tx`select 1 from chat_gated limit 1`;
    if (!links.get(machine)?.linked) throw new NodeCommandError(machine, "offline", `${machine}'s node is not linked to the hub`);
    sent.push({ team: teamId, machine, frame: frame as Record<string, unknown> });
  },
  async request(_service, _team, machine) {
    throw new NodeCommandError(machine, "offline", `${machine}'s node is not linked to the hub`);
  },
  state: async (_tx, machine) => links.get(machine),
};
/** What the vault handed to a node: the sealed value went there and nowhere else. */
const delivered: { machine: string; input: Record<string, unknown> }[] = [];
const vault: Vault = {
  async deliver(_service, _team, machine, input) {
    delivered.push({ machine, input });
    return { fingerprint: "ab12cd34" };
  },
  sealTo: async () => undefined,
  moveSecret: NO_VAULT.moveSecret,
  reuseSecret: NO_VAULT.reuseSecret,
  keep: async () => undefined,
  undelivered: NO_VAULT.undelivered,
  signIn: NO_VAULT.signIn,
  holders: NO_VAULT.holders,
  named: NO_VAULT.named,
  sentWithRun: NO_VAULT.sentWithRun,
  sentHint: NO_VAULT.sentHint,
};

function wire(i: Instance): void {
  ports(i.service).link = link;
  ports(i.service).vault = vault;
}

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  wire(one);
  wire(two);
  secrets = { person: await key(db, a, "desk", { role: "admin", human: true }), agent: await key(db, a, "agent", { role: "operate" }) };
  await clients();
  const at = [one.httpPort, two.httpPort];
  other = await mcpClient(at, "b", await key(db, b, "desk", { role: "admin", human: true }));
  p1 = (await project(db, a, "m1", "p1", "Ship it")).projectRef;
  await db.admin`update projects set data = data || '{"workspaceRoot": "/work/p1"}'::jsonb where team_id = ${a}`;
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', ${{ machineId: "m1", boxPubKey: "box" }}::jsonb)`;
  links.set("m1", { linked: true, linkId: 1, capabilities: ["gated_resume"] });
});
afterAll(() => stopCluster(db, one, two));

/** Team a's callers on both instances, each request to the next. */
async function clients(): Promise<void> {
  const at = [one.httpPort, two.httpPort];
  person = await mcpClient(at, "a", secrets.person);
  agent = await mcpClient(at, "a", secrets.agent);
}

/** A lead's `gated_run`: the approval holding exactly this command. */
const gated = (argv = ["deploy", "--prod"]) =>
  two.service.db.transaction(a, (tx) =>
    create(tx, clock, ports(two.service), { projectRef: p1, kind: "approval", text: `Run ${argv.join(" ")}`, gated: { argv, class: "irreversible", reason: "ship", timeoutSec: 60 } }),
  );
const read = (id: string) => two.service.db.transaction(a, (tx) => get(tx, id));
const answer = (client: Client, requestId: string, decision: "approve" | "deny", message?: string) =>
  client.call<{ request: HumanRequest } & Refused>("approval_answer", { requestId, decision, ...(message ? { message } : {}) });
/** Runs what is due on the instance, making every job due now (the database's clock can't be moved). */
async function jobs(i: Instance): Promise<void> {
  await db.admin`update jobs set due_at = now() - interval '1 second', leased_until = null`;
  await i.jobs();
}
const runsOf = (requestId: string) => sent.filter((s) => s.frame.requestId === requestId);
const wakes = async () => (await db.admin<{ data: { text: string } }[]>`select data from jobs where team_id = ${a} and kind = 'leads.wake' order by due_at`).map((j) => j.data.text);

test("an approval opens as an item in the project's chat, and the chat needs the person", async () => {
  const r = await gated();
  expect(r).toMatchObject({ requestId: "Q1", kind: "approval", state: "open" });
  const chat = await person.call<ChatHistoryOutput>("chat_history", { projectRef: p1 });
  expect(chat.messages.map((m) => m.item)).toEqual([{ kind: "command_approval", requestId: "Q1", machineId: "m1", gated: r.gated, state: "open" }]);
  expect(chat.state.needsYou).toBe(true);
  expect(chat.state.openItems).toEqual([{ messageId: chat.messages[0]?.messageId as string, kind: "command_approval" }]);
  const listed = await person.call<RequestsListOutput>("requests_list", { projectRef: p1 });
  expect(listed.requests.map((q) => q.requestId)).toEqual(["Q1"]);
  // Another team has no such request and lists none.
  expect((await other.call<RequestsListOutput>("requests_list", {})).requests).toEqual([]);
  expect((await answer(other, "Q1", "approve")).refused.code).toBe("not_found");
});

test("two answers on two instances at once: one approves, the command runs once, the other is told", async () => {
  const [x, y] = await Promise.all([answer(person, "Q1", "approve"), answer(person, "Q1", "approve")]);
  const answers = [x, y];
  expect(answers.filter((r) => r.request?.state === "approved")).toHaveLength(1);
  expect(answers.filter((r) => r.refused).map((r) => r.refused.message)).toEqual(["Q1 is already approved."]);
  // Both instances look for due jobs; the command goes out once.
  await Promise.all([jobs(one), jobs(two)]);
  await Promise.all([jobs(one), jobs(two)]);
  const runs = runsOf("Q1");
  expect(runs).toHaveLength(1);
  expect(runs[0]?.frame).toMatchObject({ t: "gated_run", argv: ["deploy", "--prod"], cwd: "/work/p1", timeoutSec: 60, requestId: "Q1" });
  expect((await read("Q1"))?.evidence).toBe("running on m1, approved by human:desk");
});

test("a denial goes to the lead with its reason, and an agent key answers nothing", async () => {
  await gated(["rm", "-rf", "/tmp/x"]);
  expect((await answer(agent, "Q2", "deny")).refused.code).toBe("forbidden");
  const denied = await answer(person, "Q2", "deny", "not today");
  expect(denied.request).toMatchObject({ state: "denied", evidence: "not today", answeredBy: "human:desk" });
  expect((await wakes()).at(-1)).toBe("- Q2 your command `rm -rf /tmp/x`: denied by human:desk: not today; don't run it, say in the chat what you do instead");
  await jobs(one);
  expect(runsOf("Q2")).toEqual([]);
});

test("a secret goes sealed to its sink's node and is stored with the node's fingerprint, never kept", async () => {
  const sealed = "c2VhbGVkLXZhbHVlLWZvci10ZXN0cw==";
  const r = await one.service.db.transaction(a, (tx) =>
    create(tx, clock, ports(one.service), { projectRef: p1, kind: "secret", text: "The Stripe key", secret: { key: "stripe.test_key", sink: "env:m1:/work/p1/.env" } }),
  );
  await one.service.db.transaction(a, (tx) => add(tx, clock, p1, { author: "lead", text: "[reply:card] Can you enter the key?" }));
  expect((await agent.call<Refused>("secret_submit", { requestId: r.requestId, sealed })).refused.code).toBe("forbidden");
  const saved = await person.call<SecretSubmitOutput>("secret_submit", { requestId: r.requestId, sealed });
  expect(await two.service.db.transaction(a, (tx) => needsYou(tx, clock, p1))).toBe(false);
  expect(saved).toEqual({ requestId: r.requestId, fingerprint: "ab12cd34", next: "Saved on m1; the lead hears it in its next wake." });
  expect(delivered).toEqual([{ machine: "m1", input: { sink: "env:m1:/work/p1/.env", sealed, secretKey: "stripe.test_key" } }]);
  expect(await read(r.requestId)).toMatchObject({ state: "stored", secret: { fingerprint: "ab12cd34" }, evidence: "fingerprint ab12cd34" });
  // Nothing of the value is in any row.
  const kept = await db.admin<{ n: string }[]>`select (select count(*) from requests where data::text like ${`%${sealed}%`})
    + (select count(*) from events where data::text like ${`%${sealed}%`}) + (select count(*) from chat_messages where data::text like ${`%${sealed}%`})
    + (select count(*) from jobs where data::text like ${`%${sealed}%`}) as n`;
  expect(Number(kept[0]?.n)).toBe(0);
  expect(((await person.call<Refused>("secret_submit", { requestId: r.requestId, sealed })) as Refused).refused.message).toBe(`${r.requestId} is already stored.`);
});

test("a job that runs again after it may have sent the command never sends it twice: the node is asked instead", async () => {
  const r = await gated(["make", "twice"]);
  await answer(person, r.requestId, "approve");
  // As if its first try sent the frame and its instance died before the end: the claim counts a second try.
  await db.admin`update jobs set attempts = 1 where team_id = ${a} and kind = 'chat.gated_run'`;
  await jobs(two);
  expect(runsOf(r.requestId)).toEqual([]);
  expect((await read(r.requestId))?.evidence).toBe("running on m1, approved by human:desk");
  // Asked at once, not a whole wait later.
  await jobs(one);
  const resume = runsOf(r.requestId)[0]?.frame as Record<string, unknown>;
  expect(resume).toMatchObject({ t: "gated_resume", requestId: r.requestId });
  await gatedResult({ team: a, machine: "m1" }, { t: "gated_result", id: resume.id, exitCode: null, outputTail: "", timedOut: false, unknown: "no result for it" }, two.service);
  expect(await read(r.requestId)).toMatchObject({ state: "open", evidence: "interrupted, may have run: its result was lost, and no result for it; check on m1 whether it ran before you approve it again" });
});

test("an answer from another machine, or for another run, settles nothing", async () => {
  const { requestId: q } = await gated(["true"]);
  await answer(person, q, "approve");
  await jobs(two);
  const run = runsOf(q)[0]?.frame as Record<string, unknown>;
  await gatedResult({ team: a, machine: "m2" }, { t: "gated_result", id: run.id, exitCode: 0, outputTail: "", timedOut: false }, one.service);
  await gatedResult({ team: a, machine: "m1" }, { t: "gated_result", id: `gated:${q}:old`, exitCode: 0, outputTail: "", timedOut: false }, one.service);
  expect((await read(q))?.state).toBe("approved");
  await gatedResult({ team: a, machine: "m1" }, { t: "gated_result", id: run.id, exitCode: 0, outputTail: "", timedOut: false }, one.service);
  expect((await read(q))?.state).toBe("ran");
});

test("a lead on fleetd's computers or moved to another machine: its approved command runs on the bot's own machine, in its workspace", async () => {
  // p1 lives on m1. Its lead runs on fleetd's computers, then on m2 in a checkout there: the command goes to m1 all the same.
  links.set("m2", { linked: true, linkId: 2, capabilities: ["gated_resume"] });
  links.set(RUNNER_ID, { linked: true, linkId: 3, capabilities: ["gated_resume"] });
  try {
    for (const away of [RUNNER_ID, "m2"]) {
      await db.admin.begin(async (tx) => {
        await tx`select set_config('fleetd.team', ${a}, true)`;
        await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine) values ('m1', 'p1', 'th-lead', '', 1, ${away})`;
        await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
          values ('m1', 'p1', ${away}, '', 'n7', '/work/n7', 0)`;
      });
      const { requestId: q } = await gated(["hostname"]);
      expect((await answer(person, q, "approve")).request?.state).toBe("approved");
      await jobs(two);
      const runs = runsOf(q);
      expect(runs.map((r) => r.machine)).toEqual(["m1"]);
      expect(runs[0]?.frame).toMatchObject({ t: "gated_run", argv: ["hostname"], cwd: "/work/p1", projectId: "p1" });
      expect((await read(q))?.evidence).toBe("running on m1, approved by human:desk");
      await gatedResult({ team: a, machine: "m1" }, { t: "gated_result", id: runs[0]?.frame.id as string, exitCode: 0, outputTail: "m1\n", timedOut: false }, one.service);
      expect(await read(q)).toMatchObject({ state: "ran", evidence: "exit 0 on m1, approved by human:desk" });
      await db.admin`delete from leads where team_id = ${a} and thread_id = 'th-lead'`;
      await db.admin`delete from project_checkouts where team_id = ${a}`;
    }
  } finally {
    links.delete(RUNNER_ID);
    await db.admin`delete from leads where team_id = ${a} and thread_id = 'th-lead'`;
    await db.admin`delete from project_checkouts where team_id = ${a}`;
  }
});

test("a job reclaimed after an older version may have sent its command where its card named never calls it not run", async () => {
  const { requestId: q } = await gated(["make", "sent"]);
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into chat_gated_asked (request_n, asked_on) values (${Number(q.slice(1))}, 'm2')`;
  });
  expect((await answer(person, q, "approve")).request?.state).toBe("approved");
  // Its first try, before the update, may have sent it to m2 and died before it wrote the run.
  await db.admin`update jobs set attempts = 1 where team_id = ${a} and kind = 'chat.gated_run'`;
  await jobs(two);
  expect(runsOf(q)).toEqual([]);
  expect(await read(q)).toMatchObject({ state: "open", evidence: "interrupted, may have run: it may have been sent to m2, where its card named, before an update; check on m2 whether it ran before you approve it again" });
});

test("a rollback cannot approve or dispatch a newer linked-command card as a lead-local command", async () => {
  const { requestId, gated: command } = await gated(["synthetic"]);
  const taskGated = { ...command, taskId: "T1", machineId: "m2", machineName: "Dev Box", cwd: "/work/agent", confirmationId: crypto.randomUUID() };
  const number = Number(requestId.slice(1));
  await db.admin`update requests set data = (data - 'gated') || ${{ taskGated, workstreamId: "W1" }}::jsonb where team_id = ${a} and n = ${number}`;
  expect((await answer(person, requestId, "approve")).refused).toBeDefined();
  expect((await read(requestId))?.state).toBe("open");
  await db.admin`update requests set state = 'approved', data = data || '{"state":"approved"}'::jsonb where team_id = ${a} and n = ${number}`;
  await one.service.db.transaction(a, async (tx) => {
    await tx`insert into jobs (kind, data) values ('chat.gated_run', ${{ requestId }}::jsonb)`;
  });
  await jobs(two);
  expect(runsOf(requestId)).toEqual([]);
});

test("in a workspace of two an answered approval stays in the chat with who answered it, and search finds it; alone it goes as before", async () => {
  for (const [name, people] of [["two-here", ["Ada", "Bo"]], ["one-here", ["Ada"]]] as const) {
    const id = await team(db, name);
    for (const who of people) await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${id}, ${`P-${who}`}, ${who}, 'owner', 0)`;
    const client = await mcpClient([one.httpPort, two.httpPort], name, await key(db, id, "laptop", { role: "admin", human: true, person: "P-Ada" }));
    const { projectRef } = await project(db, id, "m1", "p1");
    const { requestId } = await two.service.db.transaction(id, (tx) =>
      create(tx, clock, ports(two.service), { projectRef, kind: "approval", text: "Publish it", gated: { argv: ["publish", "kestrel"], class: "irreversible", reason: "ship", timeoutSec: 60 } }),
    );
    expect((await client.call<Refused & { request?: HumanRequest }>("approval_answer", { requestId, decision: "deny", message: "not today" })).request?.state).toBe("denied");
    const kept = { kind: "command_approval", state: "denied", byPerson: { personId: "P-Ada", name: "Ada" } };
    const chat = await client.call<ChatHistoryOutput>("chat_history", { projectRef });
    expect(chat.messages.map((m) => m.item)).toMatchObject(name === "two-here" ? [kept] : []);
    expect(chat.state.needsYou).toBe(false);
    const found = await two.service.db.transaction(id, (tx) => find({ tx, team: id, clock }, projectRef, { terms: [], filters: { author: "lead" }, limit: 5, countUpTo: 5 }));
    expect([found.messages.length, found.count]).toEqual(name === "two-here" ? [1, 1] : [0, 0]);
  }
});

async function prompt(projectId: string, question: string, count = 1) {
  const { projectRef } = await project(db, a, "m1", projectId);
  const cards: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    cards.push(await LEAD_CALLS.gated_run!(
      two.service, a,
      { projectRef, by: `lead:m1/${projectId}`, agent: { kind: "lead" }, threadId: "th1" },
      { argv: ["date"], cwd: "/work", class: "irreversible", reason: "Check the date" },
    ));
  }
  // Follow the tool's guidance. Without a marker the question stays a plain question.
  const marker = String(cards[0]!.next).match(/\[reply:\w+\]/)?.[0] ?? "";
  const text = `${marker} ${question}`.trim();
  const { message } = await one.service.db.transaction(a, (tx) =>
    add(tx, clock, projectRef, { author: "lead", text }, ports(one.service).attachments),
  );
  const history = () => person.call<ChatHistoryOutput>("chat_history", { projectRef });
  const list = () => two.service.db.transaction(a, async (tx) => (await chatStates(tx, clock, [projectRef]))[0]);
  const digest = () => one.service.db.transaction(a, async (tx) => (await digestToSend(tx, clock, SOURCE_ROWS, projectRef, undefined, true)).text);
  const decide = (i: number, decision: "approve" | "deny") => answer(person, String(cards[i]!.requestId), decision);
  expect((await list())?.needsYou).toBe(true);
  return { projectRef, message, history, list, digest, decide };
}

test("approving a card without typing clears the chat, list, Status and live event", async () => {
  const { projectRef, message, history, list, digest, decide } = await prompt("prompt", "Can you approve the card?");
  expect((await decide(0, "approve")).request.state).toBe("approved");
  const { events } = await person.call<EventsListOutput>("events_list", { projectRef, types: ["chat.waiting"], limit: 1 });
  expect(events[0]?.data).toMatchObject({ needsYou: false });
  expect((await history()).state.needsYou).toBe(false);
  expect((await list())?.needsYou).toBe(false);
  expect(await person.call("status_get", { projectRef })).toMatchObject({ row: { counts: { waitingOnYou: 0 } } });
  expect(message).toMatchObject({ text: "Can you approve the card?", parts: [{ reply: "info" }] });
  expect(await digest()).not.toContain("Can you approve the card?");
});

test("a separate question beside the card still waits in the list and the lead's wake", async () => {
  const { history, list, digest, decide } = await prompt("beside", "Can you approve the card?\n\n[reply:ask] Which day?");
  expect((await decide(0, "deny")).request.state).toBe("denied");
  expect((await history()).state.needsYou).toBe(true);
  expect((await list())?.needsYou).toBe(true);
  const wake = await digest();
  expect(wake).toContain("Which day?");
  expect(wake).not.toContain("Can you approve the card?");
});

test("two cards wait until both have answers", async () => {
  const { list, decide } = await prompt("both", "Can you approve both?", 2);
  await decide(1, "approve");
  const remaining = await list();
  expect(remaining?.openItems).toHaveLength(1);
  expect(remaining?.needsYou).toBe(true);
  await decide(0, "deny");
  expect((await list())?.needsYou).toBe(false);
});
