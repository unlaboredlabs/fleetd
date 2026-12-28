// What chat hands the leads area, on two instances: a person's message through chat_send reaches the lead's session
// once (starting the lead when it has none), a lead whose session is dead (gone from its machine, or refused by the
// node as unknown) is started fresh with the message as its first, one whose start failed but whose node still has its
// session gets the message there (the node keeps the first one), one that can't start leaves the message undelivered
// with a line saying why and is tried again by itself, and a person's Stop stops the project's open orders. A message
// shows delivered only once a turn of the lead's takes it, and a lead that starts takes every message since it last
// answered, in order. A message while fleetd's computer of the team is away says so.
// The write queue's sender and the lead's launch are fakes that record what they were asked (no node, no `claude`).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { deliverHeld } from "../../src/leads/chat.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { add } from "../../src/chat/messages.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { sendRunId } from "../../src/tasks/executor/sessions.ts";
import { sender, WriteError } from "../../src/tasks/queue/queue.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamPair, asTeam } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { now: () => START };

type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let person: Client;
const sent: { message: string; clientRequestId: string; mode?: string }[] = [];
const launched: { projectId: string; prompt: string; leadGroup?: string }[] = [];
/** The threads the node has no session for: a write to one is refused as unknown. */
const unknown = new Set<string>();
/** Set, every write fails with it, as a node refusing it for another reason than not knowing its thread. */
let refusal: string | undefined;
/** Set, every launch fails with it. */
let launchFails: string | undefined;

const as = <T>(work: (tx: Bun.SQL) => Promise<T>): Promise<T> => asTeam(db, a, work);

/** The project's machine linked to instance one, as the link writes it. */
const link = () =>
  as(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm1') returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner) values ('m1', ${c?.connection_id ?? null}, 1, 0, '{}'::jsonb)
      on conflict (team_id, machine_id) do update set connection_id = excluded.connection_id`;
  });

/**
 * Both instances run what is due, round after round, until no job of the leads area, the chat's follower or the write
 * queue is left; `later` false leaves the jobs due later where they are, and waits only for those due now.
 */
async function settle(later = true): Promise<void> {
  for (let round = 0; round < 20; round++) {
    if (later) await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${a} and due_at > now()`;
    await Promise.all([one.jobs(), two.jobs()]);
    const [due] = await db.admin<{ n: number }[]>`select count(*)::int as n from jobs where team_id = ${a}
      and (kind like 'leads.%' or kind = 'chat.follow' or kind = 'tasks.queue_flush') and (${later} or due_at <= now())`;
    if (due?.n === 0) return;
  }
  throw new Error("the jobs never finished");
}

/** A run of the thread began for real on its machine (its claude took it), as the executor tells it (test/tasks/executor.test.ts). */
async function turnStarts(threadId: string, machineId = "m1"): Promise<void> {
  await one.service.db.transaction(a, async (tx) => await executors(one.service).sinks.runStarted?.(tx, machineId, threadId, "r1"));
}
const chatRow = (text: string) => db.admin<{ held: string; delivery: string | null }[]>`
  select held, data ->> 'delivery' as delivery from chat_messages where team_id = ${a} and data ->> 'text' = ${text}`;

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  for (const inst of [one, two]) {
    sender(inst.service).send = async (_service, _team, r, message, clientRequestId, opts) => {
      if (refusal !== undefined) throw new WriteError("NodeRequestFailed", refusal);
      if (unknown.has(r.threadId)) throw new WriteError("ThreadNotFound", `thread ${r.threadId} is not known on machine ${r.machineId}`);
      sent.push({ message, clientRequestId, mode: opts.mode });
      if (r.threadId === "th-lead") await as((tx) => tx`update threads set tracked = ${{ runId: sendRunId(r, clientRequestId), activeRunStarting: false }}::jsonb where thread_id = ${r.threadId}`);
      return { runId: `run-${clientRequestId}` };
    };
    ports(inst.service).starts = {
      ...STARTS,
      launch: async (_service, _team, _machineId, input) => {
        if (launchFails !== undefined) throw new Error(launchFails);
        launched.push({ projectId: input.projectId, prompt: input.prompt, leadGroup: input.leadGroup });
        const threadId = `th-${input.projectId}-${launched.length}`;
        if (input.claudeAccount?.kind === "hub") await as(tx => tx`insert into thread_accounts (machine_id,thread_id,account) values ('m1',${threadId},'hub')`);
        return threadId;
      },
    };
  }
  person = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  for (const p of ["p1", "p2", "p3", "p4", "p5", "p6", "p7"]) {
    await project(db, a, "m1", p, `Work of ${p}`);
    await as((tx) => tx`update projects set data = ${{ machineId: "m1", projectId: p, title: p, workspaceRoot: `/work/${p}`, kind: "project" }}::jsonb where project_id = ${p}`);
  }
  await as(async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '2030-01-01T00:00:00.000Z', 1)`;
    // An idle lead: its thread as the machine's stream last said.
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-lead', 'p1', '', ${{ status: "idle" }}::jsonb)`;
    // Dead leads: p3's session is gone from its machine (a snapshot without it marked it stale), p4's failed before it
    // ever said a word but its node still has it, and p5's and p6's look idle but their node has no session for them (a home rebuilt).
    const dead: [string, Record<string, unknown>][] = [
      ["p3", { status: "idle", headline: "Done.", latestMessageTail: "Done.", stale: true }],
      ["p4", { status: "failed", headline: "", latestMessageTail: "", lastError: { class: "sandbox", message: "git rev-parse failed" } }],
      ["p5", { status: "idle", headline: "Done.", latestMessageTail: "Done." }],
      ["p6", { status: "idle", headline: "Done.", latestMessageTail: "Done." }],
      ["p7", { status: "idle", headline: "Done.", latestMessageTail: "Done." }],
    ];
    for (const [p, data] of dead) {
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', ${p}, ${`th-dead-${p}`}, '2030-01-01T00:00:00.000Z', 1)`;
      await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', ${`th-dead-${p}`}, ${p}, '', ${data}::jsonb)`;
    }
  });
  await link();
  await as(async tx => {
    await tx`update machine_links set capabilities = '["claude_accounts","claude_turn_account"]'`;
    await tx`insert into claude_accounts (account, data) values ('hub','{"sealedOn":[{"machineId":"m1"}]}')`;
  });
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  sent.length = 0;
  launched.length = 0;
  unknown.clear();
  launchFails = undefined;
  refusal = undefined;
});

test("a lead whose session is gone starts fresh with every message since it last answered, oldest first, each shown delivered once its turn starts", async () => {
  const r = { machineId: "m1", projectId: "p9" };
  await project(db, a, "m1", "p9");
  await as(async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p9', 'th-p9-old', '2030-01-01T00:00:00.000Z', 1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-p9-old', 'p9', '', ${{ status: "idle" }}::jsonb)`;
  });
  await person.call("chat_send", { projectRef: r, text: "Answered ask.", clientRequestId: "m-11" });
  await settle();
  // The lead answered it.
  await one.service.db.transaction(a, (tx) => add(tx, clock, r, { author: "lead", text: "Done with that." }));
  // Handed to the session, never answered: then the machine lost it (a rebuilt home).
  await person.call("chat_send", { projectRef: r, text: "First open ask.", clientRequestId: "m-12" });
  await settle();
  expect(sent.map((x) => x.message)).toEqual([expect.stringContaining("Answered ask."), expect.stringContaining("First open ask.")]);
  await as((tx) => tx`update threads set data = ${{ status: "idle", stale: true }}::jsonb where thread_id = 'th-p9-old'`);

  await person.call("chat_send", { projectRef: r, text: "Second open ask.", clientRequestId: "m-13" });
  await settle();
  expect(launched).toHaveLength(1);
  const prompt = launched[0]?.prompt ?? "";
  // Both open asks, oldest first, after the recap; the recap holds what was answered and not the open ask again.
  expect(prompt.indexOf("Answered ask.")).toBeGreaterThan(-1);
  expect(prompt.indexOf("First open ask.")).toBeGreaterThan(prompt.indexOf("Done with that."));
  expect(prompt.indexOf("Second open ask.")).toBeGreaterThan(prompt.indexOf("First open ask."));
  expect(prompt).toMatch(/A person \(the human\) writes in your chat \(Tue 6 May 2031, 07:00 UTC, m[1-9][0-9]*\):\n\nFirst open ask\./);
  expect(prompt).not.toContain("Human (Tue 6 May, 07:00): First open ask.");
  expect(prompt.split("First open ask.")).toHaveLength(2);
  expect(await chatRow("First open ask.")).toEqual([{ held: "0", delivery: "queued" }]);
  expect(await chatRow("Second open ask.")).toEqual([{ held: "0", delivery: "queued" }]);
  await turnStarts("th-p9-1");
  expect(await chatRow("First open ask.")).toEqual([{ held: "0", delivery: "turn" }]);
  expect(await chatRow("Second open ask.")).toEqual([{ held: "0", delivery: "turn" }]);
});

test("starting after a failed launch takes only the original sender's held messages", async () => {
  const projectRef = { machineId: "m1", projectId: "separate" };
  await project(db, a, "m1", projectRef.projectId);
  await as(async (tx) => {
    await tx`update workstreams set state = 'closed' where project_id = 'separate'`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1), ('p_lou','Lou','member',2)`;
  });
  const write = async (person: string, text: string) => {
    const client = await mcpClient([one.httpPort], "a", await key(db, a, person, { role: "admin", human: true, person }));
    const result = await client.call<{ message: { messageId: string } }>("chat_send", { projectRef, text, clientRequestId: text });
    return { projectRef, messageId: result.message.messageId };
  };
  const earlier = await write("p_lou", "Check the docs");
  launchFails = "503";
  expect(await deliverHeld(one.service, a, { ...earlier, now: true })).toMatchObject({ kind: "waits" });
  launchFails = undefined;
  const current = await write("p_alex", "Start verification");
  expect(await deliverHeld(two.service, a, current)).toEqual({ kind: "started", with: 1 });
  expect(launched[0]?.leadGroup).toMatch(/^[a-f0-9]{64}$/);
  expect(launched[0]?.prompt).toContain("Start verification");
  expect(launched[0]?.prompt).not.toContain("Check the docs");
  expect(await deliverHeld(one.service, a, current)).toEqual({ kind: "none" });
  await as((tx) => tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
    select 'm1', thread_id, project_id, '', '{"status":"running","model":"claude-fable-5"}' from leads where project_id = 'separate'`);
  const [retry] = await db.admin<{ data: typeof earlier & { now: boolean } }[]>`select data from jobs where team_id = ${a} and data ->> 'messageId' = ${earlier.messageId} and data ? 'retryS'`;
  expect(retry?.data.now).toBe(true);
  const tries = await Promise.all([one, two].map((host) => deliverHeld(host.service, a, retry!.data)));
  expect(tries.map((result) => result.kind).sort()).toEqual(["none", "sent"]);
  await settle();
  expect(sent).toHaveLength(1);
  expect(sent[0]?.mode).toBe("now");
  expect(sent[0]?.message).toContain("Check the docs");
  expect(sent[0]?.message).not.toContain("Start verification");
});

test("a person's Stop answers at once with the lead's turn and the orders it stops, and stops the project's open orders", async () => {
  // The lead is mid-turn.
  await as((tx) => tx`update threads set data = ${{ status: "running" }}::jsonb where thread_id = 'th-lead'`);
  // Its machine is online and interrupts the turn.
  for (const inst of [one, two]) {
    ports(inst.service).machines = { ...ports(inst.service).machines, linked: async () => true };
    executors(inst.service).call = async (_team, _machine, method) => {
      expect(method).toBe("interrupt");
      return { kind: "done" };
    };
  }
  const answer = await person.call<{ stopped: number; cancelled: number; message: { text: string }; summary: string }>("project_stop", { projectRef: { machineId: "m1", projectId: "p1" }, reason: "the plan changed" });
  expect(answer).toMatchObject({ stopped: 1, cancelled: 0, message: { text: "Someone stopped it" }, summary: "Stopped the lead." });
  await settle();
  const states = await db.admin<{ state: string; headline: string | null }[]>`
    select state, data ->> 'headline' as headline from workstreams where team_id = ${a} and project_id = 'p1'`;
  expect(states).toEqual([{ state: "stopped", headline: "Stopped: the plan changed." }]);
});
