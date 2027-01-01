import { expect, test } from "bun:test";
import type { ChatMessage } from "fleetd/contracts";
import type { LeadCaller, LeadCallFrame } from "fleetd/hub/lead_calls/types";
import { AUTOMATION_CONFIRM_TOOL } from "fleetd/hub/approvals/names";
import { uuidFrom } from "fleetd/hub/executor/ids";
import type { RunInfo, SessionSummary, ThreadMessage } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { acquireLease, eventsFirst, type Job, releaseLease } from "../../src/area.ts";
import { add } from "../../src/chat/messages.ts";
import { ports as chatPorts } from "../../src/chat/ports.ts";
import { change, create } from "../../src/chat/requests.ts";
import { promptAnswerJob, SWITCHED } from "../../src/chat/prompts.ts";
import { answer as dispatch, leadOps } from "../../src/leads/calls.ts";
import { once } from "../../src/leads/once.ts";
import { follow } from "../../src/leads/follow.ts";
import { switchIfDue, switchJob } from "../../src/leads/fresh.ts";
import { locked, lockWait } from "../../src/leads/start.ts";
import { PROJECT_PROPOSE_TOOL } from "../../src/projects/proposal.ts";
import { DIRECTORY_ROWS } from "../../src/leads/ports.ts";
import { liveSince } from "../../src/tasks/executor/store.ts";
import { flushJob } from "../../src/tasks/queue/queue.ts";
import { OwnTurn, queueOwnTurn } from "../../src/leads/own_turn.ts";
import { reply } from "../../src/leads/reply.ts";
import { bindRun } from "../../src/leads/requester.ts";
import { project, whole } from "../harness.ts";
import { clock, NOW, until } from "../link/fixtures.ts";
import { AT, completed, running, session } from "../tasks/machine.ts";
import { setup, behavior, db, gemini, gen, history, human, launches, messages, node, one, opus, person, pick, reconnect, ref, report, sends, sessions, settle, sonnet, state, t, turnFailed, two, type Send, type State } from "./model_switch_kit.ts";

setup();

const samePersonTurn = async (sessionId: string, runId: string, model: string) => {
  await one.service.db.transaction(t.id, (tx) => bindRun(tx, ref, { machineId: ref.machineId, threadId: sessionId }, runId, { kind: "steer", personId: "p_aaaaaaaa" }));
  report(node, { ...running(sessionId, runId), model, turnInputsComplete: true, turnRunIds: [runId] });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${sessionId} and tracked ->> 'activeRunId' = ${runId}`).length > 0);
};
const originOf = async (send: Send, projectRef = ref) => (await db.admin`select input::jsonb as origin from lead_run_inputs
  where team_id = ${t.id} and machine_id = ${projectRef.machineId} and project_id = ${projectRef.projectId}
    and thread_machine = 'devbox' and thread_id = ${send.sessionId} and run_id = ${send.runId}`)[0]?.origin;
const chat = async () => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_messages where team_id = ${t.id} order by seq`).map((r) => r.text);

test("busy cross-provider switch, queued input and final reply use only the last confirmed session", async () => {
  const old = launches[0]!;
  const busy = { ...running(old.sessionId, old.runId), model: opus };
  report(node, busy);
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and data ->> 'status' = 'running'`).length > 0);
  // More than a jobs batch already due, with the old session still busy.
  await db.admin`insert into jobs (team_id, kind, data, due_at) select ${t.id}, 'leads.back', '{}'::jsonb, now() - interval '1 minute' from generate_series(1, 25)`;
  expect(await pick(sonnet)).toMatchObject({ leadRestarting: true });
  expect(await pick(gemini)).toMatchObject({ leadRestarting: true });
  const questionId = await human("Please finish the audit.");
  expect(await two.service.db.transaction(t.id, (tx) => DIRECTORY_ROWS.agentOf(tx, { machineId: "devbox", threadId: old.sessionId }))).toBeUndefined();
  await two.jobs();
  expect(launches.map((l) => l.model)).toEqual([opus, gemini]);
  const next = launches[1]!;
  expect(next.ahead).toBe(true);
  expect(next.prompt).not.toContain("Please finish the audit.");
  expect(node.calls.filter((c) => c.op === "interrupt" || c.op === "stop").map((c) => c.sessionId)).toEqual([old.sessionId, old.sessionId]);
  await settle();
  expect(sends.map((s) => s.sessionId)).toEqual([next.sessionId]);
  expect(sends[0]!.text).toContain("Please finish the audit.");
  expect(await state()).toMatchObject({ leadRunning: { model: gemini } });
  const run = sends[0]!.runId;
  const text = `Answer from ${sessions.get(next.sessionId)!.model}`;
  messages.set(next.sessionId, [{ id: "answer", role: "assistant", text, runId: run, createdAt: AT }]);
  report(node, { ...completed(next.sessionId, run), model: gemini });
  report(node, { ...completed(old.sessionId, old.runId), model: opus });
  await until(async () => (await db.admin`select 1 from events where team_id = ${t.id} and type = 'thread.completed' and thread_id = ${next.sessionId}`).length > 0);
  await settle();
  expect(await chat()).toEqual(["Please finish the audit.", text]);
  expect(await gen()).toEqual({ thread_id: next.sessionId, session_generation: "1" });
  expect(await originOf(sends[0]!)).toEqual({ kind: "chat", messageIds: [questionId] });
}, 15_000);

test("a launch that returns after a newer pick gets no turn; a rejected session never claims the new generation", async () => {
  behavior.hold = true;
  await pick(sonnet);
  const change = switchIfDue(two.service, t.id, ref);
  const late = await until(() => launches[2], "the staged launch");
  await pick(opus);
  behavior.hold = false;
  node.reply(late, { kind: "launched", summary: session(late.sessionId, { model: sonnet }) });
  await change;
  expect((await gen()).session_generation).toBe("1");
  expect(sends.some((s) => s.sessionId === late.sessionId)).toBe(false);
  behavior.mismatch = true;
  await switchIfDue(one.service, t.id, ref).catch(() => {});
  expect((await gen()).session_generation).toBe("1");
  const failed = await state();
  expect(failed.leadSwitchError).toBeTruthy();
  expect(failed.leadRunning).toBeUndefined();
  expect(failed.bot?.leads?.model).toBe(opus);
  behavior.mismatch = false;
  await pick(sonnet);
  await settle();
  expect((await gen()).session_generation).toBe("2");
  expect((await state()).leadRunning?.model).toBe(sonnet);
}, 15_000);

test("a saved switch survives the link holder stopping, resumes on reconnect and delivers the waiting message once", async () => {
  await pick(opus);
  await one.stop();
  await node.node.closed;
  await human("After the outage");
  await switchIfDue(two.service, t.id, ref).catch(() => {});
  expect((await state()).leadSwitchError).toBeTruthy();
  const [before] = await db.admin`select switch_id from leads where team_id = ${t.id}`;
  await reconnect();

  // The persisted online flag can outlive a deploy. Wait for this socket's welcome and snapshot, not that flag.
  await node.node.tag("welcome");
  await until(async () => (await two.service.db.transaction(t.id, (tx) => liveSince(tx, "devbox")))?.caughtUp, "the replacement link caught up");
  await settle();
  const last = launches.at(-1)!;
  expect(last.model).toBe(opus);
  expect(last.sessionId).toBe(uuidFrom(`session\ndevbox\nfleetd-switch:${t.id}:${before!.switch_id}`));
  expect(await gen()).toEqual({ thread_id: last.sessionId, session_generation: "3" });
  expect(sends.filter((s) => s.text.includes("After the outage")).map((s) => s.sessionId)).toEqual([last.sessionId]);
}, 20_000);

test("the old lead's in-flight call finishes once across the switch; new calls from its session are refused", async () => {
  const old = (await gen()).thread_id;
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let published = 0;
  for (const instance of [one, two]) leadOps(instance.service).set("artifact_publish", async () => {
    published++;
    entered.resolve();
    await gate.promise;
    return { version: 1 };
  });
  const frame = {
    id: "first", threadId: old, cwd: "/home/dev/shop", callId: `cli-42-${crypto.randomUUID()}`,
    call: { op: "artifact_publish", name: "notes", title: "Notes", content: "Progress", format: "md" },
  } as LeadCallFrame;
  const ask = (via: Instance, sent: LeadCallFrame) => once(via.service, t.id, "devbox", sent, () => dispatch(via.service, t.id, "devbox", sent));
  const first = ask(one, frame);
  await entered.promise;
  await pick(sonnet);
  await settle();
  expect(launches.at(-1)?.prompt).toContain("a call still in flight");
  gate.resolve();
  const original = await first;
  expect(await ask(two, { ...frame, id: "repeat" })).toEqual({ ...original, id: "repeat" });
  expect(await dispatch(two.service, t.id, "devbox", frame)).toMatchObject({ error: { code: "forbidden" } });
  expect(published).toBe(1);
});

test("an acknowledged just-started follow-up survives a preceding turn's final drained after the question", async () => {
  const old = launches.at(-1)!;
  await samePersonTurn(old.sessionId, old.runId, old.model!);
  const text = `Draft: ${"a".repeat(5000)} END: translate to French`;
  await human(text);
  await settle();
  const accepted = sends.find((s) => s.sessionId === old.sessionId && s.text.includes("END: translate to French"))!;
  const previous = { ...completed(old.sessionId, old.runId), model: old.model! };
  const runs: RunInfo[] = [previous.latestRun!, { id: accepted.runId, ordinal: 2, status: "interrupted", startedAt: AT, endedAt: AT }];
  previous.latestRun = runs[1]!;
  const replies: ThreadMessage[] = [{ id: "prev", role: "assistant", text: "Previous result.", runId: old.runId, createdAt: AT }];
  history.set(old.sessionId, runs);
  messages.set(old.sessionId, replies);
  node.tell(old.sessionId, { type: "snapshot", summary: previous, items: [], messages: replies, runs, truncated: false });
  await pick(sonnet);
  await switchIfDue(two.service, t.id, ref);
  await settle();
  const next = launches.at(-1)!;
  expect((await chat()).at(-1)).toBe("Previous result.");
  const inputs = [next.prompt, ...sends.filter((s) => s.sessionId === next.sessionId).map((s) => s.text)].join("\n");
  expect(inputs.split("END: translate to French")).toHaveLength(2);
});

test("a wrong model reported asynchronously cannot take a follow-up, publish a final or make new calls", async () => {
  await pick(opus);
  await settle();
  const wrong = launches.at(-1)!;
  node.say(++behavior.seq, { type: "session_updated", ...sessions.get(wrong.sessionId)!, ...{ leadModel: sonnet } });
  await until(async () => (await state()).leadSwitchError, "wrong runner recognized");
  messages.set(wrong.sessionId, [{ id: "bad", role: "assistant", text: "Wrong model output", runId: "bad-run", createdAt: AT }]);
  report(node, { ...completed(wrong.sessionId, "bad-run"), model: opus });
  await human("Never send to the wrong runner");
  await settle();
  expect(sends.filter((s) => s.sessionId === wrong.sessionId && s.text.includes("Never send"))).toHaveLength(0);
  expect(await two.service.db.transaction(t.id, (tx) => DIRECTORY_ROWS.agentOf(tx, { machineId: "devbox", threadId: wrong.sessionId }))).toBeUndefined();
  const rejected = { machineId: ref.machineId, threadId: wrong.sessionId };
  const delayed = await two.service.db.transaction(t.id, (tx) => tx`update jobs set leased_until = null
    where kind = 'leads.switch' and data = ${{ projectRef: ref, rejected }}::jsonb and due_at <= now()
      and claim is null and leased_until is not null and attempts = 0 and error_kind is null
      and not exists (select 1 from leases where name = ${`frame.key:leads.switch:${ref.machineId}/${ref.projectId}`} and expires_at > now())
    returning job_id`);
  if (delayed.length) {
    expect(delayed).toHaveLength(1);
    await two.jobs();
    expect(await db.admin`select 1 from jobs where team_id = ${t.id} and job_id = ${delayed[0]!.job_id}`).toHaveLength(0);
  }
  expect(node.calls.some((c) => c.op === "stop" && c.sessionId === wrong.sessionId)).toBe(true);
  await pick(opus);
  await settle();
  const last = launches.at(-1)!;
  expect(last.sessionId).not.toBe(wrong.sessionId);
  expect(await chat()).not.toContain("Wrong model output");
  expect(sends.filter((s) => s.text.includes("Never send")).map((s) => s.sessionId)).toEqual([last.sessionId]);
});

test("an approval answered while a pick is cancelled still reaches the waiting tool once", async () => {
  const old = (await gen()).thread_id;
  const q = await two.service.db.transaction(t.id, (tx) => create(tx, clock, chatPorts(two.service), {
    projectRef: ref, kind: "approval", text: "Write: approved.md",
    permission: { threadId: old, requestId: "cancelled", toolName: "Write", summary: "approved.md", input: { file_path: "approved.md", content: "hello" } },
  }));
  await pick(sonnet);
  await person.call("approval_answer", { requestId: q.requestId, decision: "approve" });
  await pick(opus);
  // Claim the actual queued job before the switch gets a turn, not a second copy of the answer.
  const [job] = await db.admin<{ jobId: string; kind: string; data: unknown }[]>`delete from jobs where team_id = ${t.id} and kind = 'chat.prompt_answer'
    and data ->> 'requestId' = ${q.requestId} returning job_id as "jobId", kind, data`;
  await promptAnswerJob({ service: two.service, team: t.id, clock }, { ...job!, attempts: 1 });
  await switchIfDue(two.service, t.id, ref);
  await settle();
  expect((await gen()).thread_id).toBe(old);
  expect(node.calls.filter((c) => c.op === "answer" && c.sessionId === old && c.requestId === "cancelled")).toHaveLength(1);
});

test("a mismatch during a cancelled change still fences the incorrect runner", async () => {
  await pick(sonnet);
  await settle();
  const wrong = launches.at(-1)!;
  await pick(opus);
  node.say(++behavior.seq, { type: "session_updated", ...sessions.get(wrong.sessionId)!, ...{ leadModel: opus } });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${wrong.sessionId} and tracked ->> 'leadModel' = ${opus}`).length > 0);
  await pick(sonnet);
  await settle();
  await human("Blocked after mismatch?");
  await settle();
  const actual = (await gen()).thread_id;
  expect(sends.filter((s) => s.text.includes("Blocked after mismatch?")).map((s) => s.sessionId)).toEqual([actual]);
  expect(actual).not.toBe(wrong.sessionId);
});

test("an answer job crossing retirement delivers the decision to the successor once", async () => {
  const old = (await gen()).thread_id;
  const q = await two.service.db.transaction(t.id, (tx) => create(tx, clock, chatPorts(two.service), {
    projectRef: ref, kind: "approval", text: "Write: decision.md",
    permission: { threadId: old, requestId: "cross", toolName: "Write", summary: "decision.md", input: { file_path: "decision.md", content: "yes" } },
  }));
  await pick(opus);
  await person.call("approval_answer", { requestId: q.requestId, decision: "approve" });
  const [job] = await db.admin<Job[]>`update jobs set attempts = 1, started_at = now(), leased_until = now() + interval '60 seconds'
    where team_id = ${t.id} and kind = 'chat.prompt_answer' and data ->> 'requestId' = ${q.requestId}
    returning job_id as "jobId", kind, data, attempts`;
  const service = two.service;
  const original = service.db.transaction;
  service.db.transaction = async (team, work) => {
    const result = await original(team, work);
    if ((result as { r?: { requestId?: string } } | undefined)?.r?.requestId === q.requestId) {
      service.db.transaction = original;
      await switchIfDue(one.service, t.id, ref);
    }
    return result;
  };
  try {
    await promptAnswerJob({ service, team: t.id, clock }, job!);
    await db.admin`delete from jobs where team_id = ${t.id} and job_id = ${job!.jobId}`;
  } finally {
    service.db.transaction = original;
  }
  await settle();
  expect((await gen()).thread_id).not.toBe(old);
  expect(await db.admin`select 1 from lead_triggers where team_id = ${t.id} and trigger ->> 'text' like ${`%${q.requestId}%`}`).toHaveLength(1);
  expect(node.calls.filter((c) => c.op === "answer" && c.requestId === "cross")).toHaveLength(0);
});

// What the lead was told of a request: its line in the wakes sent to a session, or in those still waiting to go.
const toldOf = async (requestId: string, whole = false) => {
  await settle();
  const waiting = (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${t.id}`).map((r) => r.text);
  const mark = `- ${requestId} `;
  const of = (texts: string[]) => (whole ? texts : texts.flatMap((text) => text.split("\n"))).filter((text) => text.includes(mark));
  const sent = of(sends.map((s) => s.text));
  return sent.length > 0 ? sent : of(waiting);
};
const cardOf = async (requestId: string) => (await person.call<{ requests: { requestId: string; state: string; evidence?: string }[] }>("requests_list", { projectRef: ref, limit: 100 }))
  .requests.find((r) => r.requestId === requestId)!;
const asksOf = (threadId: string, requestId: string, toolName = "Write") => two.service.db.transaction(t.id, (tx) => create(tx, clock, chatPorts(two.service), {
  projectRef: ref, kind: "approval", text: `${toolName}: ${requestId}.md`,
  permission: { threadId, requestId, toolName, summary: `${requestId}.md`, input: { file_path: `${requestId}.md`, content: "yes" } },
}));
/** The answer's job taken as a worker takes it, so the instances' loops don't run it: with its data as its row has it now. */
const taken = async (requestId: string) => (await db.admin<Job[]>`update jobs set attempts = attempts + 1, started_at = now(), leased_until = now() + interval '60 seconds'
  where team_id = ${t.id} and kind = 'chat.prompt_answer' and data ->> 'requestId' = ${requestId}
  returning job_id as "jobId", kind, data, attempts`)[0]!;
const answers = async (q: { requestId: string }, decision: "approve" | "deny") => {
  await person.call("approval_answer", { requestId: q.requestId, decision });
  return taken(q.requestId);
};
/** Whether a try began handing the approval's answer to its session, as the approval's own row has it. */
const handed = async (q: { requestId: string }) => (await db.admin<{ handed: boolean }[]>`select handed_over as handed from requests where team_id = ${t.id} and data ->> 'requestId' = ${q.requestId}`)[0]?.handed;
/** One try of the job; `done` false leaves its row, as a worker that went before the job ended does. */
const tries = async (job: Job, done = true) => {
  await promptAnswerJob({ service: two.service, team: t.id, clock }, job);
  if (done) await db.admin`delete from jobs where team_id = ${t.id} and job_id = ${job.jobId}`;
};
const reached = (prefix: string) => node.calls.flatMap((c) => (c.op === "answer" && c.requestId.startsWith(prefix) ? [[c.sessionId, c.requestId]] : []));
/** The lead's session in a turn of its own that began now, the one after its start's message was answered: its run. */
const busyTurn = async (old: string) => {
  // What the lead is still owed from before has gone to it: no send of the stand-in's ends the turn.
  await settle();
  const run = crypto.randomUUID();
  const turn = { ...running(old, run).latestRun!, ordinal: 2 };
  const busy = { ...running(old, run), latestRun: turn, model: opus };
  history.set(old, [turn]);
  node.tell(old, { type: "snapshot", summary: busy, items: [], messages: [], runs: [turn], truncated: false });
  report(node, busy);
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${old} and data ->> 'status' = 'running'`).length > 0);
  return run;
};
const turnOver = (old: string, run: string) => {
  history.delete(old);
  report(node, { ...completed(old, run), latestRun: { ...completed(old, run).latestRun!, ordinal: 2 }, model: opus });
};
/** Everything a session was given, in order: its launch's prompt, then what was sent to it. */
const givenTo = (sessionId: string) => [launches.findLast((l) => l.sessionId === sessionId)?.prompt ?? "", ...sends.filter((x) => x.sessionId === sessionId).map((x) => x.text)];
const NEVER = "If it is still needed, make the call again; the person is asked again.";
const UNSURE = ["it may or may not have run:", "Check whether each went out before you try it again, don't repeat one that did, and tell the person what you found."];

test("a yes the lead that asked never got, because a switch retired it first, is said on its card and to the new lead once; one that may have reached it stays approved and the new lead looks first; a no stays a no", async () => {
  const old = (await gen()).thread_id;
  // The lead is in a turn, as one that waits on its cards is.
  const run = await busyTurn(old);
  const [yes, no, again, late, sent, waited, requeued] = [
    await asksOf(old, "lost-yes"), await asksOf(old, "lost-no"), await asksOf(old, "lost-again"), await asksOf(old, "lost-late"),
    await asksOf(old, "lost-sent"), await asksOf(old, "lost-waited"), await asksOf(old, "lost-requeued"),
  ];
  // The person answers, and the lead is switched before any of these answers went to its session, as when the switch
  // holds the bot's lease while the answer's job waits for it. One more card is still open at the switch.
  const held = [await answers(yes, "approve"), await answers(no, "deny")];
  // One answer's job has a try behind it that gave up waiting for the bot's lease: it counts as a try and handed
  // nothing over.
  let waiting = await answers(waited, "approve");
  const wait = lockWait.ms;
  lockWait.ms = 50;
  try {
    await locked(one.service, t.id, ref, async () => {
      await expect(tries(waiting, false)).rejects.toThrow();
    });
  } finally {
    lockWait.ms = wait;
  }
  // Three yeses reach the lead that asked just before the switch. One's job is done with it. One's job isn't (its
  // worker went before it finished), so it runs a second time after the switch. One's second try finds the thread's
  // turn still held by the worker that went and adds a new job in its place, whose first try comes after the switch.
  await tries(await answers(sent, "approve"));
  await tries(await answers(again, "approve"), false);
  await tries(await answers(requeued, "approve"), false);
  await two.service.db.transaction(t.id, (tx) => acquireLease(tx, `prompt:devbox/${old}`, "gone", 300));
  await tries(await taken(requeued.requestId));
  await two.service.db.transaction(t.id, (tx) => releaseLease(tx, `prompt:devbox/${old}`, "gone"));
  const added = await taken(requeued.requestId);
  expect([added.attempts, await handed(requeued)]).toEqual([1, true]);
  const before = [[old, "lost-sent"], [old, "lost-again"], [old, "lost-requeued"]];
  expect(reached("lost-")).toEqual(before);
  await pick(sonnet);
  await settle();
  const next = (await gen()).thread_id;
  expect(next).not.toBe(old);
  held.push(await answers(late, "approve"));
  for (const job of held) await tries(job);
  waiting = await taken(waited.requestId);
  expect([waiting.attempts, await handed(waited)]).toEqual([2, false]);
  await tries(waiting);
  await tries(await taken(again.requestId));
  await tries(added);
  // Never handed over: not carried out, said on the card and to the new lead, which may ask again.
  for (const q of [yes, late, waited]) {
    expect(await cardOf(q.requestId)).toMatchObject({ state: "failed", evidence: SWITCHED });
    const [line, ...more] = await toldOf(q.requestId);
    expect(more).toEqual([]);
    expect(line).toContain(`did not run: ${SWITCHED}`);
    expect(line).toContain(NEVER);
    expect(line).not.toContain("do not repeat any action");
  }
  expect((await cardOf(no.requestId)).state).toBe("denied");
  expect(await toldOf(no.requestId)).toEqual([expect.stringContaining("denied")]);
  // Handed over by a try before the switch, in the turn the switch cut off: the call may have run, whether its job
  // was done, still to end, or added again. The cards stay as the person's yes, nobody is told one didn't run, and the
  // new lead reads of all three in one text at its start, to look first and tell the person. The jobs that ran after
  // the switch added nothing.
  const given = givenTo(next).join("\n");
  expect(given.split(UNSURE[0]!)).toHaveLength(2);
  for (const words of UNSURE) expect(given).toContain(words);
  for (const q of [sent, again, requeued]) {
    expect(await cardOf(q.requestId)).toMatchObject({ state: "approved" });
    expect(given.split(`- ${q.requestId} `)).toHaveLength(2);
    expect(await toldOf(q.requestId)).toEqual([]);
  }
  for (const q of [yes, late, waited, no]) expect(given.slice(given.indexOf(UNSURE[0]!), given.indexOf(UNSURE[1]!))).not.toContain(`- ${q.requestId} `);
  // The answer's job run once more says nothing a second time, and no further answer went to any session.
  await tries({ jobId: crypto.randomUUID(), kind: "chat.prompt_answer", data: { requestId: yes.requestId }, attempts: 1 });
  expect(await toldOf(yes.requestId)).toHaveLength(1);
  expect(reached("lost-")).toEqual(before);
  turnOver(old, run);
  await pick(opus);
  await settle();
});

test("an approval that takes effect without its lead's call, a new bot's or an automation's, is as it was when a switch retires that lead: never said not to be carried out", async () => {
  const old = (await gen()).thread_id;
  const cards = [await asksOf(old, "own-bot", PROJECT_PROPOSE_TOOL), await asksOf(old, "own-automation", AUTOMATION_CONFIRM_TOOL)];
  await pick(sonnet);
  await settle();
  expect((await gen()).thread_id).not.toBe(old);
  for (const q of cards) {
    // Approved after the switch, as its own step leaves it while the step goes on: the answer's job runs meanwhile.
    await two.service.db.transaction(t.id, (tx) => change(tx, clock, chatPorts(two.service), q.requestId, "open", (r) => {
      r.state = "approved";
      r.answeredAt = new Date(clock.now()).toISOString();
      r.answeredBy = "human:desk";
    }));
    await tries({ jobId: crypto.randomUUID(), kind: "chat.prompt_answer", data: { requestId: q.requestId }, attempts: 1 });
    expect(await cardOf(q.requestId)).toMatchObject({ state: "approved" });
    const [line, ...more] = await toldOf(q.requestId);
    expect(more).toEqual([]);
    expect(line).toContain("approved");
    expect(line).toContain("do not repeat any action");
    expect(line).not.toContain("never ran");
  }
  await pick(opus);
  await settle();
});

test("a rejected lead switch does not share a key with or park a live switch for the same bot", async () => {
  const old = (await gen()).thread_id;
  const liveKey = switchJob.key!({ jobId: "", kind: "leads.switch", data: { projectRef: ref }, attempts: 1 });
  const rejectedKey = switchJob.key!({ jobId: "", kind: "leads.switch", data: { projectRef: ref, rejected: { machineId: ref.machineId, threadId: old } }, attempts: 1 });
  expect(rejectedKey).not.toBe(liveKey);
  // Holding the rejected switch's key (as a cleanup job still in flight does) must not park the next live switch.
  const holder = `test:${crypto.randomUUID()}`;
  const acquired = await one.service.db.transaction(t.id, (tx) => acquireLease(tx, `frame.key:${rejectedKey}`, holder, 60));
  expect(acquired).toBe(true);
  try {
    await pick(sonnet);
    await settle();
    expect((await gen()).thread_id).not.toBe(old);
    expect((await state()).leadRunning?.model).toBe(sonnet);
  } finally {
    await one.service.db.transaction(t.id, (tx) => releaseLease(tx, `frame.key:${rejectedKey}`, holder));
  }
  await pick(opus);
  await settle();
});

test("a yes that reached a lead whose turn a switch then stopped stays approved, and the new lead is told once, in one message, to look before it tries again: not what an earlier turn was given, nor what nobody approved", async () => {
  const old = (await gen()).thread_id;
  await settle();
  // Approved and carried out in a turn that ended before the one the switch stops.
  clock.at = NOW - 60_000;
  const earlier = await asksOf(old, "turn-earlier");
  await tries(await answers(earlier, "approve"));
  clock.at = NOW;
  const run = await busyTurn(old);
  // Two sends approved in this turn, their answers handed over and their jobs done: the calls are under way, or over.
  const [first, second, shell] = [await asksOf(old, "turn-first"), await asksOf(old, "turn-second"), await asksOf(old, "turn-shell", "Bash")];
  await tries(await answers(first, "approve"));
  await tries(await answers(second, "approve"));
  // And a command nobody approved: it was answered in the person's place.
  await two.service.db.transaction(t.id, (tx) => change(tx, clock, chatPorts(two.service), shell.requestId, "open", (r) => {
    r.state = "approved";
    r.answeredAt = new Date(clock.now()).toISOString();
    r.answeredBy = "hub";
  }));
  expect(reached("turn-")).toEqual([[old, "turn-earlier"], [old, "turn-first"], [old, "turn-second"]]);
  await pick(sonnet);
  await settle();
  expect((await gen()).thread_id).not.toBe(old);
  expect(node.calls.some((c) => c.op === "interrupt" && c.sessionId === old)).toBe(true);
  for (const q of [earlier, first, second, shell]) expect((await cardOf(q.requestId)).state).toBe("approved");
  const next = launches.at(-1)!;
  // In the new lead's first prompt, once, before what it is handed to go on with; no later message says it again.
  const prompt = next.prompt!;
  expect(prompt.split(UNSURE[0]!)).toHaveLength(2);
  expect(prompt.indexOf(UNSURE[0]!)).toBeLessThan(prompt.indexOf("Continue the existing work"));
  const text = prompt.slice(prompt.indexOf(UNSURE[0]!), prompt.indexOf(UNSURE[1]!) + UNSURE[1]!.length);
  for (const q of [first, second]) expect(text.split(`- ${q.requestId} `)).toHaveLength(2);
  for (const q of [earlier, shell]) expect(prompt).not.toContain(`- ${q.requestId} `);
  expect(prompt).not.toContain("did not run");
  for (const q of [earlier, first, second, shell]) expect(await toldOf(q.requestId)).toEqual([]);
  turnOver(old, run);
  await pick(opus);
  await settle();
});

test("retrying a refused launch on the same pick uses a new id on an idempotent node", async () => {
  behavior.mismatch = true;
  await pick(sonnet);
  await switchIfDue(two.service, t.id, ref).catch(() => {});
  const failed = launches.at(-1)!;
  expect((await state()).leadSwitchError).toBeTruthy();
  behavior.mismatch = false;
  await pick(sonnet);
  await switchIfDue(two.service, t.id, ref).catch(() => {});
  await human("Please answer after retry");
  await settle();
  expect(launches.at(-1)!.sessionId).not.toBe(failed.sessionId);
  expect((await state()).leadRunning?.model).toBe(sonnet);
  expect(sends.filter((s) => s.text.includes("Please answer after retry")).map((s) => s.sessionId)).toEqual([launches.at(-1)!.sessionId]);
});

test("Codex delivery bindings follow the first send and the retargeted queue, never the empty ahead run", async () => {
  const { projectRef: bot } = await project(db, t.id, ref.machineId, "delivery");
  const model = "gpt-6.3-astra";
  await pick(model, bot);
  await person.call("lead_start", bot);
  await settle();
  const latest = () => launches.findLast((call) => call.projectId === bot.projectId)!;
  const old = latest();
  expect(old.model).toBe(model);
  await until(async () => (await person.call<State>("ai_picks_get", bot)).leadRunning?.model === model);
  const carried = await human("Carried question", bot);
  await settle();
  const delivery = async (text: string) => (await db.admin`select delivery_run_id from chat_messages where team_id = ${t.id} and data ->> 'text' = ${text}`)[0]?.delivery_run_id;
  const accepted = sends.find((s) => s.sessionId === old.sessionId && s.text.includes("Carried question"))!;
  expect(await delivery("Carried question")).toBe(accepted.runId);
  await pick(opus, bot);
  const first = await human("Moved question", bot);
  const another = await human("Another moved question", bot);
  await settle();
  const next = latest();
  expect(next.model).toBe(opus);
  const moved = sends.filter((s) => s.sessionId === next.sessionId);
  expect(moved).toHaveLength(2);
  expect(next.prompt).toContain("Carried question");
  expect(await delivery("Carried question")).toBe(moved[0]!.runId);
  expect(await delivery("Moved question")).toBe(moved[0]!.runId);
  expect(await delivery("Another moved question")).toBe(moved[1]!.runId);
  // The first actual send also carries replayed questions. They cannot inherit the new sender's authority.
  expect(await originOf(moved[0]!, bot)).toEqual({ kind: "unknown", asked: expect.arrayContaining([carried]), sent: [first] });
  expect(await originOf(moved[1]!, bot)).toEqual({ kind: "chat", messageIds: [another] });
  expect(moved[0]).not.toHaveProperty("leadGroup");
  expect(accepted).toHaveProperty("leadGroup", expect.any(String));
  expect(moved[1]).toHaveProperty("leadGroup", (accepted as Send & { leadGroup: string }).leadGroup);
});

// A reminder for another bot can arrive last in the same round of jobs.
const sentTo = (sessionId: string, text: string) => until(async () => {
  await settle();
  return sends.find((s) => s.sessionId === sessionId && s.text.includes(text));
}, `the send of "${text}"`);

for (const [from, client] of [["the app", undefined], ["a phone's Shortcut", "shortcuts"]] as const) {
  test(`the first turn after a switch answers the message sent as it from ${from} beside the one carried over, each by name`, async () => {
    const { projectRef: bot } = await project(db, t.id, ref.machineId, client ? "delivery-shortcut" : "delivery-reply");
    // On a Claude model a Shortcut's message has no run of its own, and the lead is started by what is carried over.
    await pick(client ? opus : "gpt-6.3-astra", bot);
    if (!client) await person.call("lead_start", bot);
    await settle();
    const carried = await human("Carried over", bot);
    await settle();
    behavior.runs = Boolean(client);
    await pick(client ? sonnet : opus, bot);
    const moved = await human("Sent as its first turn", bot, client);
    await settle();
    behavior.runs = false;
    const next = launches.findLast((call) => call.projectId === bot.projectId)!;
    const first = sends.find((s) => s.sessionId === next.sessionId)!;
    expect(first.text).toContain("Sent as its first turn");
    expect(await originOf(first, bot)).toEqual({ kind: "unknown", asked: [carried], sent: [moved] });
    report(node, { ...running(first.sessionId, first.runId), projectId: bot.projectId, model: client ? sonnet : opus, turnInputsComplete: true, turnRunIds: [first.runId] });
    await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${first.sessionId} and tracked ->> 'activeRunId' = ${first.runId} and tracked ->> 'activeRunStarting' = 'false'`).length > 0);
    // Neither shows as taken yet, and more messages than a reply looks through wait behind them.
    await db.admin`update chat_messages set data = jsonb_set(data, '{delivery}', '"queued"') where team_id = ${t.id} and data ->> 'messageId' in (${carried}, ${moved})`;
    // Store the waiting messages without leaving 50 delivery jobs for the next test.
    await whole(two.service.db, t.id, async (tx) => {
      for (let i = 0; i < 50; i++) await add(tx, clock, bot, { author: "human", text: `Waiting ${i}`, delivery: "queued" });
    });
    const say = (text: string) => reply(two.service, t.id, { projectRef: bot, by: "lead", agent: { kind: "lead" } as never, threadId: first.sessionId, via: ref.machineId } as LeadCaller, { op: "reply", text } as never);
    await expect(say("Yes.")).rejects.toThrow(`2 of the person's messages wait on you: [${carried}] [${moved}]`);
    await say(`[${carried}] [${moved}] Yes, both.`);
    expect((await db.admin<{ ids: string[] }[]>`select data -> 'addressed' as ids from chat_messages where team_id = ${t.id} and project_id = ${bot.projectId} and data ->> 'author' = 'lead'`).map(({ ids }) => ids)).toEqual([[carried, moved]]);
  }, 60_000);
}

/** The turn a message was promised for its person's word, queued as a call of the lead's background turn does. */
const promised = async (messageId: string, bot: typeof ref, threadId: string) => {
  const [row] = await db.admin<{ data: ChatMessage }[]>`select data from chat_messages where team_id = ${t.id} and data ->> 'messageId' = ${messageId}`;
  await queueOwnTurn(two.service, t.id, { projectRef: bot, threadId } as LeadCaller, new OwnTurn([row!.data], row!.data.person!));
};
const unansweredIn = (text: string) => text.split("Unanswered messages")[1] ?? "";
/** Whether a start's recap of the chat names the message as unanswered. */
const namesUnanswered = (text: string, id: string) => text.split("\n").some((line) => line.includes(id) && line.includes("unanswered"));

test("a switch sends a request that waits for its own turn once, as its person's, after what else it carries", async () => {
  const { projectRef: bot } = await project(db, t.id, ref.machineId, "own-switch");
  await pick("gpt-6.3-astra", bot);
  await person.call("lead_start", bot);
  await settle();
  const old = launches.findLast((call) => call.projectId === bot.projectId)!;
  const plain = await human("Plain question", bot);
  const wants = await human("Schedule a report", bot);
  await settle();
  await pick(opus, bot);
  await promised(wants, bot, old.sessionId);
  await settle();
  const next = launches.findLast((call) => call.projectId === bot.projectId)!;
  expect(next.sessionId).not.toBe(old.sessionId);
  expect(unansweredIn(next.prompt)).toContain("Plain question");
  expect(unansweredIn(next.prompt)).not.toContain("Schedule a report");
  const sent = () => sends.filter((s) => s.sessionId === next.sessionId);
  // The request's own turn waits for the first turn's end, which the computer may report after `settle` is done.
  await until(async () => (await settle(), sent().length > 1), "the request's own turn sent");
  const given = sent();
  expect(given).toHaveLength(2);
  expect(await originOf(given[0]!, bot)).toEqual({ kind: "unknown", asked: [plain] });
  expect(given[1]!.text).toContain("'s own, for \"Schedule a report\"");
  expect(await originOf(given[1]!, bot)).toEqual({ kind: "chat", messageIds: [wants] });
});

const has = (sql: Promise<unknown[]>) => sql.then((rows) => rows.length > 0);

for (const [n, [model, ends]] of ([[opus, false], ["gpt-6.3-astra", false], [opus, true], ["gpt-6.3-astra", true]] as const).entries()) {
  test(`a fresh session on ${model} takes along a request that waits for its own turn, once${ends ? ", also when the turn it waits for ends while the session starts" : ""}`, async () => {
    const digest = `Schedule digest ${n}`;
    const { projectRef: bot } = await project(db, t.id, ref.machineId, `own-fresh-${n}`);
    await pick(model, bot);
    await person.call("lead_start", bot);
    await settle();
    const old = launches.findLast((call) => call.projectId === bot.projectId)!;
    const own = () => sends.filter((s) => s.text.includes(`'s own, for "${digest}"`));
    report(node, { ...completed(old.sessionId, old.runId), model });
    const wants = await human(digest, bot);
    const sent = await sentTo(old.sessionId, digest);
    report(node, { ...completed(old.sessionId, sent.runId), model });
    // Its background turn runs, so the request waits in the queue.
    const work = crypto.randomUUID();
    report(node, { ...running(old.sessionId, work), model });
    await until(() => has(db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${old.sessionId} and data ->> 'status' = 'running'`));
    await promised(wants, bot, old.sessionId);
    await settle();
    expect(own()).toHaveLength(0);
    behavior.hold = ends;
    const start = person.call("lead_start", { ...bot, fresh: true });
    if (ends) {
      const launch = await until(() => launches.findLast((call) => call.projectId === bot.projectId && call.sessionId !== old.sessionId), "the fresh session's launch");
      behavior.hold = false;
      report(node, { ...completed(old.sessionId, work), model });
      await until(() => has(db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${old.sessionId} and data ->> 'status' = 'completed'`));
      await flushJob.outside({ service: one.service, team: t.id, clock }, { jobId: "test", kind: "tasks.queue_flush", attempts: 1, data: { machineId: ref.machineId } });
      expect(own()).toHaveLength(0);
      const summary = session(launch.sessionId, { projectId: launch.projectId, model, effort: launch.effort! });
      report(node, summary);
      node.reply(launch, { kind: "launched", summary });
    }
    await start;
    await settle();
    const next = launches.findLast((call) => call.projectId === bot.projectId)!;
    expect(next.sessionId).not.toBe(old.sessionId);
    expect(next.prompt.includes(wants)).toBe(true);
    expect(namesUnanswered(next.prompt, wants)).toBe(false);
    // The start's own turn ends, and the request's goes in.
    report(node, { ...completed(next.sessionId, next.runId), model });
    await until(async () => (await settle(), own().length > 0));
    await settle();
    expect(own().map((s) => s.sessionId)).toEqual([next.sessionId]);
    expect(await originOf(own()[0]!, bot)).toEqual({ kind: "chat", messageIds: [wants] });
  });
}

// What became of a request the old session's machine was sent isn't known for sure, so it never runs a second time.
for (const [n, went] of ["was being sent to", "runs on", "finished on", "finished on, before the machine began work by itself,", "finished on, told only of the machine's own work after it,"].entries()) {
  test(`a request that ${went} the old session isn't run again by a fresh one`, async () => {
    const backup = `Schedule backup ${n}`;
    const { projectRef: bot } = await project(db, t.id, ref.machineId, `own-sent-${n}`);
    await pick("gpt-6.3-astra", bot);
    await person.call("lead_start", bot);
    await settle();
    const old = launches.findLast((call) => call.projectId === bot.projectId)!;
    const model = old.model!;
    const own = () => sends.filter((s) => s.text.includes(`'s own, for "${backup}"`));
    const on = async (summary: SessionSummary) => {
      report(node, { ...summary, model });
      await until(() => has(db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${old.sessionId} and tracked ->> 'runId' = ${summary.latestRun!.id}`));
    };
    const wants = await human(backup, bot);
    const sent = await sentTo(old.sessionId, backup);
    await on(completed(old.sessionId, sent.runId));
    if (n === 0) {
      await on(running(old.sessionId, crypto.randomUUID()));
      await promised(wants, bot, old.sessionId);
      await db.admin`update queued_writes set sent_ms = ${clock.now()}, sending_ms = ${clock.now() + 60_000} where team_id = ${t.id} and thread_id = ${old.sessionId} and client_request_id = ${`own:${wants}`}`;
    } else {
      await promised(wants, bot, old.sessionId);
      await until(async () => (await settle(), own().length > 0));
      if (n === 1) await on(running(old.sessionId, own()[0]!.runId));
      if (n === 2 || n === 3) await on(completed(old.sessionId, own()[0]!.runId));
      if (n === 3 || n === 4) await on(running(old.sessionId, `${old.sessionId}-monitor-${n}`));
    }
    await person.call("lead_start", { ...bot, fresh: true });
    await settle();
    const next = launches.findLast((call) => call.projectId === bot.projectId)!;
    expect(next.sessionId).not.toBe(old.sessionId);
    // Nobody answered it, so the start names it, for nobody's authority, as it does any message.
    expect(namesUnanswered(next.prompt, wants)).toBe(true);
    expect(await db.admin`select client_request_id from queued_writes where team_id = ${t.id} and thread_id = ${next.sessionId}`).toHaveLength(0);
    report(node, { ...completed(next.sessionId, next.runId), model });
    await settle();
    expect(own().filter((s) => s.sessionId !== old.sessionId)).toEqual([]);
  });
}

test("following the first moved turn's completion overlaps the second acknowledgement without resending", async () => {
  const { projectRef: bot } = await project(db, t.id, ref.machineId, "overlap");
  await pick("gpt-6.3-astra", bot);
  await person.call("lead_start", bot);
  await settle();
  await pick(opus, bot);
  await human("First moved turn", bot);
  await human("Second moved turn", bot);
  await switchIfDue(two.service, t.id, bot);
  const { sessionId, model } = launches.findLast((call) => call.projectId === bot.projectId)!;
  expect(model).toBe(opus);
  const moved = () => sends.filter((call) => call.sessionId === sessionId);
  const followFirst = async () => {
    const first = await until(() => moved()[0]);
    node.reply(first, { kind: "sent", runId: first.runId, queued: false });
    const second = await until(() => moved()[1]);
    report(node, { ...completed(sessionId, first.runId), model: opus });
    await until(async () => (await db.admin`select 1 from events where team_id = ${t.id} and thread_id = ${sessionId} and type = 'thread.completed'`).length > 0);
    await whole(two.service.db, t.id, async (tx) => {
      // The follower takes the counter for lead.started before clearing linked_dispatch for thread.completed.
      await eventsFirst(tx);
      const [owner] = await tx`select pg_backend_pid() as pid, linked_dispatch from leads where thread_id = ${sessionId}`;
      expect(owner?.linked_dispatch).toBe(first.runId);
      node.reply(second, { kind: "sent", runId: second.runId, queued: false });
      await until(async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database()
        and ${owner!.pid} = any(pg_blocking_pids(pid)) and (query like 'insert into counters%' or query like 'insert into events%')`).length > 0, "the acknowledgement waiting for the counter");
      await follow({ tx, service: two.service, team: t.id, clock });
      expect((await tx`select linked_dispatch from leads where thread_id = ${sessionId}`)[0]?.linked_dispatch).toBeNull();
    });
  };
  behavior.hold = true;
  try {
    await Promise.all([
      flushJob.outside({ service: one.service, team: t.id, clock }, { jobId: "test", kind: "tasks.queue_flush", attempts: 1, data: { machineId: bot.machineId } }),
      followFirst(),
    ]);
  } finally {
    behavior.hold = false;
  }
  await settle();
  expect(moved().map((call) => call.text)).toEqual([expect.stringContaining("First moved turn"), expect.stringContaining("Second moved turn")]);
});

// The second request stopped the first (Send Now) and its turn then failed, the stop's receipt known only
// from the machine's runs (`supersededByStop`), shown after the failure. The first was stopped, not in the failed turn:
// it is carried to the new model's session; the second, which the failure line accounts for, is not.
test("a request a failed Send Now stopped, the stop shown only by the machine's later runs, is carried to the new model's session; the failed one isn't", async () => {
  const old = launches.findLast((call) => call.projectId === ref.projectId)!;
  const id = old.sessionId;
  const was = sessions.get(id)!.model;
  await samePersonTurn(id, old.runId, was);
  clock.at += 1000;
  await human("Stopped request: restart the worker");
  await settle();
  clock.at += 1000;
  await human("Send Now request: roll back the release");
  await settle();
  const first = sends.find((s) => s.sessionId === id && s.text.includes("Stopped request: restart the worker"))!;
  const second = sends.find((s) => s.sessionId === id && s.text.includes("Send Now request: roll back the release"))!;
  clock.at += 1000;
  const before = completed(id, old.runId).latestRun!;
  const failure = { class: "invalid_request" as const, message: "model: x is not a model" };
  const failed: RunInfo = { id: second.runId, ordinal: 3, status: "failed", startedAt: AT, endedAt: AT, end: "failed", failure };
  const unlinked: RunInfo = { id: first.runId, ordinal: 2, status: "interrupted", startedAt: AT, endedAt: AT, end: "superseded" };
  history.set(id, [before, unlinked, failed]);
  messages.set(id, []);
  const summary = session(id, { status: "failed", model: was, latestRun: failed, lastError: failure, updatedAt: AT } as Partial<SessionSummary>);
  node.tell(id, { type: "snapshot", summary, items: [], messages: [], runs: [before, unlinked, failed], truncated: false });
  report(node, summary);
  await until(async () => (await db.admin`select 1 from events where team_id = ${t.id} and type = 'thread.failed' and thread_id = ${id}`).length > 0, "the failed turn");
  await settle();
  expect(await db.admin`select 1 from chat_activity where team_id = ${t.id} and source = ${`lead_failed:${second.runId}`}`).toHaveLength(1);
  // No stop receipt for the second's send: the machine's runs alone show that it stopped the first.
  expect(await db.admin`select 1 from lead_run_inputs where team_id = ${t.id} and stopped_previous`).toEqual([]);
  const stopped = [before, { ...unlinked, supersededBy: second.runId, supersededByStop: true as const }, failed];
  history.set(id, stopped);
  node.tell(id, { type: "snapshot", summary, items: [], messages: [], runs: stopped, truncated: false });
  await settle();
  await pick(was === sonnet ? opus : sonnet);
  await switchIfDue(two.service, t.id, ref);
  const next = launches.at(-1)!;
  expect(next.sessionId).not.toBe(id);
  const carried = next.prompt.split("Unanswered messages").slice(1).join("");
  expect(carried).toContain("Stopped request: restart the worker");
  expect(carried).not.toContain("Send Now request: roll back the release");
  expect(await db.admin`select 1 from lead_run_inputs where team_id = ${t.id} and run_id = ${first.runId} and input like '%"failedIn"%'`).toEqual([]);
  // Only the failed request is marked "Not answered": the stopped one stays open, carried on.
  expect(await turnFailed("Stopped request: restart the worker")).toBeUndefined();
  expect(await turnFailed("Send Now request: roll back the release")).toBe(second.runId);
});
