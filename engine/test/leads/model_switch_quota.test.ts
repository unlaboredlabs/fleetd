import { expect, test } from "bun:test";
import type { HubEvent } from "fleetd/contracts";
import { CAP_CODEX } from "fleetd/shared/node_link";
import type { RunInfo, SessionSummary } from "fleetd/shared/sessions";
import { append } from "../../src/area.ts";
import { stopOf } from "../../src/chat/activity.ts";
import { follow } from "../../src/leads/follow.ts";
import { retrySwitches, switchIfDue } from "../../src/leads/fresh.ts";
import { FLUSH_JOB, wakeLead } from "../../src/leads/lead_wakes.ts";
import { locked, relaunch, startAhead } from "../../src/leads/start.ts";
import { flushJob } from "../../src/tasks/queue/queue.ts";
import { held, ready, tick } from "../../src/tasks/usage/usage.ts";
import { lock, save } from "../../src/tasks/usage/state.ts";
import { setThreadAccountKey } from "../../src/vault/claude_accounts.ts";
import { deliverHeld } from "../../src/leads/chat.ts";
import { project, whole } from "../harness.ts";
import { clock, until } from "../link/fixtures.ts";
import { AT, completed, session } from "../tasks/machine.ts";
import { setup, behavior, caps, db, gemini, gen, history, human, launches, node, one, opus, person, pick, ref, report, sends, sessions, settle, sonnet, state, t, turnFailed, two, type State } from "./model_switch_kit.ts";

setup();

/** The computer is back, followed at once: no other job runs, so a switch it queues is still there to count. */
const reconnected = () => whole(two.service.db, t.id, async (tx) => {
  await append(tx, clock, { type: "machine.linked", machineId: ref.machineId, at: new Date(clock.now()).toISOString(), summary: "back" });
  await follow({ tx, team: t.id, service: two.service, clock });
});

const astra = "gpt-6.3-astra";
const sealOn = (machineId: string) => ({ sealedOn: [{ machineId, fingerprint: "ab12cd34" }], updatedAt: AT });

test("a quota wait on a second message overlaps the first moved send's acknowledgement without resending", async () => {
  const { projectRef: bot } = await project(db, t.id, ref.machineId, "quota-overlap");
  await pick(opus, bot);
  await person.call("lead_start", bot);
  await settle();
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${t.id}, 'google', 'p_aaaaaaaa', ${sealOn(ref.machineId)}::jsonb)`;
  try {
    await pick(gemini, bot);
    await human("Moved before the limit", bot);
    const text = "Waiting on the limit";
    const { message } = await person.call<{ message: { messageId: string } }>("chat_send", { projectRef: bot, text, clientRequestId: text });
    await switchIfDue(two.service, t.id, bot);
    const { sessionId, model } = launches.findLast((call) => call.projectId === bot.projectId)!;
    expect(model).toBe(gemini);
    const moved = () => sends.filter((call) => call.sessionId === sessionId);
    const waitForQuota = async () => {
      const first = await until(() => moved()[0]);
      const limits = [{ account: "google:p_aaaaaaaa", limitType: "quota", status: "rejected", resetsAt: "2031-05-07T15:55:00Z" }];
      await db.admin`update machine_links set load = ${{ limits }}::jsonb where team_id = ${t.id}`;
      let delivery: ReturnType<typeof deliverHeld>;
      // Pause the chat job at its held-message check until the acknowledgement is blocked behind it.
      await db.admin.begin(async (tx) => {
        await tx`select n from chat_messages where team_id = ${t.id} and data ->> 'messageId' = ${message.messageId} for update`;
        delivery = deliverHeld(two.service, t.id, { projectRef: bot, messageId: message.messageId });
        const chat = await until(async () => (await db.admin`select pid from pg_stat_activity where datname = current_database()
          and wait_event_type = 'Lock' and query like '%select held from chat_messages%'`)[0], "the held chat row");
        node.reply(first, { kind: "sent", runId: first.runId, queued: false });
        behavior.hold = false;
        await until(async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database()
          and ${chat.pid} = any(pg_blocking_pids(pid))`).length > 0, "the acknowledgement waiting for the chat job");
      });
      expect((await delivery!).kind).toBe("waits");
    };
    behavior.hold = true;
    await Promise.all([
      flushJob.outside({ service: one.service, team: t.id, clock }, { jobId: "test", kind: "tasks.queue_flush", attempts: 1, data: { machineId: bot.machineId } }),
      waitForQuota(),
    ]);
    await settle();
    expect(moved().map((call) => call.text)).toEqual([expect.stringContaining("Moved before the limit")]);
    expect((await db.admin`select data ->> 'payerWait' as reason from chat_messages where team_id = ${t.id}
      and data ->> 'messageId' = ${message.messageId} and held = 1`)[0]?.reason).toContain("Google");
  } finally {
    behavior.hold = false;
    await db.admin`delete from model_accounts where team_id = ${t.id} and provider = 'google' and account = 'p_aaaaaaaa'`;
    await db.admin`update machine_links set load = '{}' where team_id = ${t.id}`;
  }
});

for (const kind of ["writer result", "saved pick", "refused pick"]) test(`switching a sleeping, limited lead delivers its held messages once in order: ${kind}`, async () => {
  const { projectRef: bot, workstreamId } = await project(db, t.id, ref.machineId, `held-${kind.replace(" ", "-")}`);
  const select = (model: string) => person.call("ai_picks_set", { ...bot, part: "leads", pick: { model, reasoning: "high" } });
  const chosen = () => person.call<State>("ai_picks_get", bot);
  await select(gemini);
  await person.call("lead_start", bot);
  await settle();
  // A delayed job for an earlier bot can send while we drain this team's jobs. Count every session of this bot.
  const latest = () => launches.findLast(call => call.projectId === bot.projectId)!.sessionId;
  const sent = () => sends.filter(send => launches.some(call => call.projectId === bot.projectId && call.sessionId === send.sessionId));
  const old = latest();
  expect(sessions.get(old)?.model).toBe(gemini);
  report(node, { ...sessions.get(old)!, asleep: true });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${old} and data ->> 'asleep' = 'true'`).length > 0);
  const limits = [{ account: "google:p_aaaaaaaa", limitType: "quota", status: "rejected", resetsAt: "2031-05-07T15:55:00Z" }];
  await one.service.db.transaction(t.id, async tx => {
    await tx`insert into model_accounts (provider, account, data) values ('google', 'p_aaaaaaaa', ${sealOn(ref.machineId)}::jsonb)`;
    await setThreadAccountKey(tx, ref.machineId, old, "google:p_aaaaaaaa");
    await tx`update machine_links set load = ${{ limits }}::jsonb`;
  });
  const writer = kind === "writer result";
  const first = writer ? "Writer finished the survey" : `Answer the survey: ${kind}`;
  const follow = `Follow up ${kind}`;
  const control = `New question after ${kind}`;
  try {
    if (kind === "saved pick") {
      await select(opus);
      await settle();
      expect(latest()).toBe(old);
    }
    if (writer) {
      await one.service.db.transaction(t.id, async tx => {
        await tx`update workstreams set data = data || '{"startedBy":{"personId":"p_aaaaaaaa"}}'::jsonb where 'W' || n = ${workstreamId}`;
        await wakeLead(tx, clock, bot, { kind: "line", line: "task_result", workstreamId, text: first });
        await tx`update jobs set due_at = now() where kind = ${FLUSH_JOB} and data -> 'projectRef' = ${bot}::jsonb`;
      });
      await settle();
      expect(await db.admin`select 1 from lead_triggers where team_id = ${t.id} and project_id = ${bot.projectId} and trigger ->> 'payerWait' like '%Google%'`).toHaveLength(1);
    } else await human(first, bot);
    await human(follow, bot);
    if (kind !== "saved pick") await settle();
    const waits = () => db.admin`select data ->> 'payerWait' as reason from chat_messages where team_id = ${t.id} and project_id = ${bot.projectId} and held = 1`;
    const waiting = await waits();
    expect(waiting).toHaveLength(writer ? 1 : 2);
    expect(waiting[0]!.reason).toContain("Google");
    expect(sent()).toHaveLength(0);
    if (kind === "refused pick") {
      await db.admin`insert into model_accounts (team_id, provider, account, data) values (${t.id}, 'openai', 'p_aaaaaaaa', ${sealOn("elsewhere")}::jsonb)`;
      await select(astra);
      await settle();
      expect((await waits())[0]!.reason).toContain("ChatGPT sign-in");
      expect(sent()).toHaveLength(0);
    }
    if (kind !== "saved pick") await select(opus);
    await settle();
    expect((await chosen()).leadRunning?.model).toBe(opus);
    expect(await waits()).toHaveLength(0);
    expect(sent()).toHaveLength(2);
    await human(control, bot);
    await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind in ('leads.chat_message', ${FLUSH_JOB}) and data -> 'projectRef' = ${bot}::jsonb`;
    await settle();
    const next = latest();
    expect(sent().map(send => send.sessionId)).toEqual([next, next, next]);
    expect(sent().map(send => [first, follow, control].filter(text => send.text.includes(text)))).toEqual([[first], [follow], [control]]);
  } finally {
    await db.admin`delete from model_accounts where team_id = ${t.id} and account = 'p_aaaaaaaa' and provider in ('google', 'openai')`;
    await db.admin`update machine_links set load = '{}' where team_id = ${t.id}`;
  }
});

for (const both of [true, false]) for (const [what, line, state] of [
  ["a merge", "train", "open"],
  ["an automation's finding", "request", undefined],
  ["an open order's result", "task_result", "open"],
  ["a done order's result", "task_result", "done"],
] as const) test(`a sleeping lead started ahead on a limited account, its ${both ? "and its agents' models" : "model alone"} changed since, takes ${what} once on the new one`, async () => {
  const { projectRef: bot, workstreamId } = await project(db, t.id, ref.machineId, `ahead-limited-${line}-${state}-${both}`);
  const select = (part: string, model: string) => person.call("ai_picks_set", { ...bot, part, pick: { model, reasoning: "high" } });
  await select("leads", gemini);
  await startAhead(one.service, t.id, bot);
  await settle();
  const mine = () => launches.filter((call) => call.projectId === bot.projectId);
  const old = mine().at(-1)!.sessionId;
  expect(sessions.get(old)?.model).toBe(gemini);
  report(node, { ...sessions.get(old)!, asleep: true });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${old} and data ->> 'asleep' = 'true'`).length > 0);
  const limits = [{ account: "google:p_aaaaaaaa", limitType: "quota", status: "rejected", resetsAt: "2031-05-07T15:55:00Z" }];
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`insert into model_accounts (provider, account, data) values ('google', 'p_aaaaaaaa', ${sealOn(ref.machineId)}::jsonb)`;
    await setThreadAccountKey(tx, ref.machineId, old, "google:p_aaaaaaaa");
    await tx`update machine_links set load = ${{ limits }}::jsonb`;
    await tx`update workstreams set state = ${state ?? "open"}, data = data || ${{ state: state ?? "open", startedBy: { personId: "p_aaaaaaaa" } }}::jsonb where 'W' || n = ${workstreamId}`;
  });
  try {
    await select("leads", opus);
    if (both) await select("agents", sonnet);
    await settle();
    expect(mine().at(-1)!.sessionId).toBe(old);
    const text = `- News while limited for ${bot.projectId}: ${what}.`;
    await one.service.db.transaction(t.id, (tx) => wakeLead(tx, clock, bot, { kind: "line", line, text, ...(state ? { workstreamId } : {}) }));
    // The wake, then its try again half a minute on, and one more that finds nothing left.
    for (let i = 0; i < 3; i++) {
      await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = ${FLUSH_JOB} and data -> 'projectRef' = ${bot}::jsonb`;
      await settle();
    }
    const now = mine().at(-1)!;
    expect(now.model).toBe(opus);
    const said = [...mine().map((call) => [call.sessionId, call.prompt]), ...sends.map((call) => [call.sessionId, call.text])].filter(([, words]) => words?.includes(text));
    expect(said.map(([session]) => session)).toEqual([now.sessionId]);
    expect(await db.admin`select 1 from lead_triggers where team_id = ${t.id} and project_id = ${bot.projectId} and not quiet`).toHaveLength(0);
  } finally {
    await db.admin`delete from model_accounts where team_id = ${t.id} and provider = 'google' and account = 'p_aaaaaaaa'`;
    await db.admin`update machine_links set load = '{}' where team_id = ${t.id}`;
  }
});

// Once with a person's message in the refused turn, once with none (an agent's result, a new bot's hello).
for (const text of ["Credit request: rename the shop", undefined]) {
  test(`a lead refused for its key's credit ${text ? "with a person's message" : "in its own work"} goes on once in another model's session, with no word of the old account`, async () => {
    const { projectRef: bot } = await project(db, t.id, ref.machineId, text ? "refused-asked" : "refused-told");
    const latest = () => launches.findLast((call) => call.projectId === bot.projectId)!;
    const failure = { class: "invalid_request" as const, message: "Your credit balance is too low to access the Anthropic API." };
    // Gemini is stopped too, so the lead isn't moved there by itself.
    await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'hub', ${sealOn(ref.machineId)}::jsonb),
      (${t.id}, 'gemini', ${{ ...sealOn(ref.machineId), stop: { why: "credit", provider: "google", line: "Gemini key is out of credit", at: AT, looks: 0 } }}::jsonb)`;
    try {
      await pick(opus, bot);
      await person.call("lead_start", bot);
      await settle();
      const { sessionId, runId } = latest();
      report(node, { ...completed(sessionId, runId), model: opus });
      await settle();
      await one.service.db.transaction(t.id, (tx) => setThreadAccountKey(tx, ref.machineId, sessionId, "hub"));
      behavior.runs = true;
      if (text) await human(text, bot);
      else await one.service.db.transaction(t.id, (tx) => wakeLead(tx, clock, bot, { kind: "line", line: "cut_off", text: "- The checkout page is done." }));
      clock.at += 61_000;
      await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = ${FLUSH_JOB} and data #>> '{projectRef,projectId}' = ${bot.projectId}`;
      await settle();
      behavior.runs = false;
      const refused = sends.findLast((s) => s.sessionId === sessionId)!;
      const run: RunInfo = { id: refused.runId, ordinal: 9, status: "failed", startedAt: AT, endedAt: AT, end: "failed", failure };
      history.set(sessionId, [run]);
      report(node, session(sessionId, { status: "failed", model: opus, latestRun: run, lastError: failure } as Partial<SessionSummary>));
      await until(async () => (await db.admin`select 1 from events where team_id = ${t.id} and type = 'thread.usage_limited' and thread_id = ${sessionId}`).length > 0, "the refused turn");
      await settle();
      const stopped = () => two.service.db.transaction(t.id, (tx) => stopOf(tx, bot));
      expect((await stopped())?.stopped).toMatchObject({ threadId: sessionId, account: "hub" });
      if (text) expect(await turnFailed(text)).toBeUndefined();
      const before = sends.length;
      await db.admin`delete from claude_accounts where team_id = ${t.id} and account = 'gemini'`;
      await pick(gemini, bot);
      await settle();
      const next = latest();
      expect(next).toMatchObject({ model: gemini });
      if (text) expect(next.prompt.split("Unanswered messages")[1]).toContain(text);
      const went = sends.slice(before).filter((s) => s.sessionId === sessionId || s.sessionId === next.sessionId);
      expect(went.map((s) => [s.sessionId, s.text])).toEqual([[next.sessionId, "Continue the interrupted turn from the state above."]]);
      expect(await db.admin`select trigger from lead_triggers where team_id = ${t.id} and project_id = ${bot.projectId}`).toEqual([]);
      expect(await stopped()).toBeUndefined();
    } finally {
      behavior.runs = false;
      await db.admin`delete from claude_accounts where team_id = ${t.id} and account in ('hub', 'gemini')`;
    }
  });
}

test("switching needs the selected owner's authorized, unpaused OpenAI sign-in, not a Claude account", async () => {
  await pick(opus);
  await settle();
  const old = await gen();
  const count = launches.length;
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`insert into model_accounts (provider, account, data) values ('openai', 'p_aaaaaaaa', ${sealOn("elsewhere")}::jsonb)`;
    await tx`insert into claude_accounts (account, data) values ('hub', ${sealOn("elsewhere")}::jsonb)`;
  });
  await pick(astra);
  await settle();
  expect((await state()).leadSwitchError).toContain("ChatGPT sign-in");
  const reset = clock.now() + 15 * 60_000;
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`update model_accounts set data = ${sealOn(ref.machineId)}::jsonb where provider = 'openai' and account = 'p_aaaaaaaa'`;
    const usage = await lock(tx);
    usage.state.machines.set("devbox@openai:p_aaaaaaaa", {
      recent: [], lastEvents: [], exhausted: new Map(), streaks: new Map(), started: new Map(), resumedBy: new Map(),
      breaker: { class: "rate_limit", since: AT, until: new Date(reset).toISOString(), checks: 0, proxy: false, message: "limited" },
    });
    await save(tx, usage);
  });
  clock.at = reset - 1;
  await switchIfDue(two.service, t.id, ref);
  expect((await state()).leadSwitchError).toContain("Waiting for Ada's ChatGPT sign-in: paused until");
  const generation = Number(old.session_generation) + 1;
  await expect(locked(one.service, t.id, ref, () => relaunch(one.service, t.id, ref, generation, undefined))).rejects.toThrow("Waiting for Ada's ChatGPT sign-in: paused until");
  expect(node.calls.filter((call) => call.op === "stop" && call.sessionId === old.thread_id)).toHaveLength(0);
  expect(launches).toHaveLength(count);
  clock.at = reset;
  await switchIfDue(one.service, t.id, ref);
  await settle();
  expect(launches.slice(count)).toMatchObject([{ model: astra, modelAccount: { provider: "openai", account: { kind: "person", personId: "p_aaaaaaaa" } } }]);
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`delete from model_accounts where provider = 'openai' and account = 'p_aaaaaaaa'`;
    await tx`delete from claude_accounts where account = 'hub'`;
  });
});

test("a computer that keeps reconnecting leaves each bot one job to switch models, and none for a refusal that still stands", async () => {
  await pick(opus);
  await settle();
  const count = launches.length;
  const waiting = () => db.admin`select data from jobs where team_id = ${t.id} and kind = 'leads.switch'`;
  const reconnects = async () => {
    for (let i = 0; i < 3; i++) await reconnected();
  };
  // The new choice can't run: the bot stays on its model, and each reconnect finds the same refusal.
  await one.service.db.transaction(t.id, (tx) => tx`insert into model_accounts (provider, account, data) values ('openai', 'p_aaaaaaaa', ${sealOn("elsewhere")}::jsonb)`);
  await pick(astra);
  await settle();
  const refused = (await state()).leadSwitchError;
  expect(refused).toContain("ChatGPT sign-in");
  await db.admin`create or replace function count_switches() returns trigger language plpgsql as $$ begin if new.kind = 'leads.switch' then insert into switch_jobs values (new.data); end if; return new; end $$`;
  await db.admin`create table switch_jobs (data jsonb)`;
  await db.admin`grant all on switch_jobs to public`;
  await db.admin`create trigger count_switches after insert on jobs for each row execute function count_switches()`;
  const queued = async () => (await db.admin`with gone as (delete from switch_jobs returning 1) select 1 from gone`).length;
  try {
    await reconnects();
    expect([await queued(), (await state()).leadSwitchError]).toEqual([0, refused]);
    // What refused it is gone: the reconnect after that switches it.
    await one.service.db.transaction(t.id, (tx) => tx`update model_accounts set data = ${sealOn(ref.machineId)}::jsonb where provider = 'openai' and account = 'p_aaaaaaaa'`);
    await reconnects();
    expect(await queued()).toBe(1);
    await settle();
    expect(launches.slice(count).map((l) => l.model)).toEqual([astra]);
    // A switch under way, its job waiting out a failed try: the reconnects bring that one forward.
    await pick(opus);
    await db.admin`update jobs set attempts = 3, leased_until = now() + interval '5 minutes' where team_id = ${t.id} and kind = 'leads.switch'`;
    await queued();
    expect(await waiting()).toEqual([{ data: { projectRef: ref } }]);
    await two.service.db.transaction(t.id, async (tx) => {
      const run = { tx, clock, service: two.service, team: t.id };
      for (let i = 0; i < 3; i++) await retrySwitches(run, ref.machineId);
    });
    expect([await queued(), (await waiting()).length]).toEqual([0, 1]);
    await settle();
    expect(launches.slice(count).map((l) => l.model)).toEqual([astra, opus]);
  } finally {
    await db.admin`drop trigger count_switches on jobs`;
    await db.admin`drop table switch_jobs`;
    await db.admin`delete from model_accounts where team_id = ${t.id} and provider = 'openai'`;
  }
});

test("a switch its computer was too old for is tried once that computer is back updated, and not while it is as old", async () => {
  await pick(opus);
  await settle();
  const count = launches.length;
  const able = (names: string[]) => db.admin`update machine_links set capabilities = ${names}::jsonb where team_id = ${t.id} and machine_id = ${ref.machineId}`;
  const queued = async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = 'leads.switch'`).length;
  await one.service.db.transaction(t.id, (tx) => tx`insert into model_accounts (provider, account, data) values ('openai', 'p_aaaaaaaa', ${sealOn(ref.machineId)}::jsonb)`);
  try {
    await able(caps.filter((name) => name !== CAP_CODEX));
    await pick(astra);
    await settle();
    const refused = (await state()).leadSwitchError;
    expect(refused).toContain("fleetd");
    await reconnected();
    expect([await queued(), (await state()).leadSwitchError]).toEqual([0, refused]);
    await able(caps);
    await reconnected();
    expect(await queued()).toBe(1);
    await settle();
    expect(launches.slice(count).map((l) => l.model)).toEqual([astra]);
  } finally {
    await able(caps);
    await pick(opus);
    await settle();
    await db.admin`delete from model_accounts where team_id = ${t.id} and provider = 'openai'`;
  }
});

// A turn's end that comes while a switch is due is left to the new lead. A switch that then doesn't happen leaves the old
// one, and its chat must still say what became of the turn.
for (const how of ["cancelled", "refused"] as const) for (const end of ["failed", "stopped by its account"] as const) {
  test(`a turn that ${end === "stopped by its account" ? "was " : ""}${end} while a switch was due is followed once that switch is ${how}`, async () => {
    await pick(opus);
    await settle();
    const { thread_id: id } = await gen();
    const first = launches.findLast((call) => call.sessionId === id)!;
    report(node, { ...completed(id, first.runId), model: opus });
    const text = `Question of a turn ${end}, ${how}`;
    behavior.runs = true;
    await human(text);
    await settle();
    await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${id} and data ->> 'status' = 'running'`).length > 0, "the turn under way");
    behavior.runs = false;
    const { runId } = sends.findLast((send) => send.sessionId === id && send.text.includes(text))!;
    // The turn makes up for one cut off before.
    await db.admin`delete from lead_carried where team_id = ${t.id}`;
    await db.admin`insert into lead_carried (team_id, machine_id, project_id, cut_seq) values (${t.id}, ${ref.machineId}, ${ref.projectId}, 1)`;
    const count = launches.length;
    const said = async () => (await db.admin<{ source: string }[]>`select source from chat_activity where team_id = ${t.id} and source like ${`%:${runId}`}`).map((row) => row.source);
    const carried = async () => (await db.admin`select 1 from lead_carried where team_id = ${t.id} and machine_id = ${ref.machineId}
      and project_id = ${ref.projectId} and cut_seq is not null`).length;
    try {
      // The switch's job waits for the lead's lease while the turn ends and the switch is called off.
      await locked(one.service, t.id, ref, async () => {
        await pick(sonnet);
        const failure = end === "failed" ? { class: "invalid_request" as const, message: "the request was too odd" } : { class: "auth" as const, message: "401 Unauthorized" };
        const latestRun: RunInfo = { id: runId, ordinal: 2, startedAt: AT, endedAt: AT, status: "failed", end: "failed", failure };
        report(node, session(id, { model: opus, latestRun, status: "failed", lastError: failure, updatedAt: AT } as Partial<SessionSummary>));
        await until(async () => (await db.admin`select 1 from events where team_id = ${t.id} and data #>> '{data,runId}' = ${runId}
          and type in ('thread.failed', 'thread.usage_limited')`).length > 0, "the turn's end");
        await whole(one.service.db, t.id, (tx) => follow({ tx, team: t.id, service: one.service, clock }));
        // It is the new lead's while the switch is due.
        expect({ said: await said(), carried: await carried() }).toEqual({ said: [], carried: 1 });
        if (how === "cancelled") await pick(opus);
        else await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'hub', ${sealOn("elsewhere")}::jsonb)`;
      });
      await until(async () => (await settle(), !(await state()).leadRestarting), "the switch over");
      await settle();
      expect((await gen()).thread_id).toBe(id);
      expect(launches).toHaveLength(count);
      const [lead] = await db.admin<{ switch_due: string; refused: boolean }[]>`select switch_due, switch_error is not null as refused from leads where team_id = ${t.id} and thread_id = ${id}`;
      expect(lead).toMatchObject({ switch_due: "0", refused: how === "refused" });
      expect({ said: await said(), carried: await carried() }).toEqual({ said: [`${end === "failed" ? "lead_failed" : "lead_auth"}:${runId}`], carried: 0 });
      expect(await turnFailed(text)).toBe(end === "failed" ? runId : undefined);
    } finally {
      await db.admin`delete from claude_accounts where team_id = ${t.id} and account = 'hub'`;
      await db.admin`delete from lead_carried where team_id = ${t.id}`;
    }
  });
}

/** An event of a turn on the lead's thread, followed at once. */
const turnEvent = (threadId: string, type: HubEvent["type"], runId: string, error?: { class: string; message: string }) => whole(one.service.db, t.id, async (tx) => {
  await append(tx, clock, { type, machineId: ref.machineId, projectId: ref.projectId, threadId, at: AT, summary: type, data: { runId, ...(error ? { error } : {}) } });
  await follow({ tx, team: t.id, service: one.service, clock });
});
/** `then` happens while a switch is due and its job waits; the switch is cancelled after it, and the job runs. */
const beforeCancel = async (then: () => Promise<unknown>) => {
  await locked(one.service, t.id, ref, async () => {
    await pick(sonnet);
    await then();
    await pick(opus);
  });
  await until(async () => (await settle(), !(await state()).leadRestarting), "the switch over");
  await settle();
};
const saidOf = async (runId: string) => (await db.admin<{ source: string }[]>`select source from chat_activity where team_id = ${t.id} and source like ${`%:${runId}`}`).map((row) => row.source);

test("a turn's end left while a switch was due is not followed once a newer turn began", async () => {
  await pick(opus);
  await settle();
  const { thread_id: id } = await gen();
  await beforeCancel(async () => {
    await turnEvent(id, "thread.failed", "run-old", { class: "invalid_request", message: "too odd" });
    await turnEvent(id, "thread.started", "run-new");
  });
  expect([(await gen()).thread_id, await saidOf("run-old")]).toEqual([id, []]);
});

test("a refused turn left while a switch was due goes on when its key was replaced since, and doesn't stop the new key", async () => {
  await pick(opus);
  await settle();
  const { thread_id: id } = await gen();
  const row = async () => (await db.admin<{ data: Record<string, unknown> }[]>`select data from claude_accounts where team_id = ${t.id} and account = 'hub'`)[0]?.data;
  await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'hub', ${sealOn(ref.machineId)}::jsonb)`;
  await one.service.db.transaction(t.id, (tx) => setThreadAccountKey(tx, ref.machineId, id, "hub"));
  try {
    const count = sends.length;
    await beforeCancel(async () => {
      await turnEvent(id, "thread.failed", "run-refused", { class: "auth", message: "401 Unauthorized" });
      expect(await row()).toMatchObject({ stop: { why: "key" } });
      await db.admin`update claude_accounts set data = ${sealOn(ref.machineId)}::jsonb where team_id = ${t.id} and account = 'hub'`;
    });
    expect([await row(), await saidOf("run-refused")]).toEqual([sealOn(ref.machineId), []]);
    // Its wake was sent, or still waits for the others of its few seconds (src/leads/lead_wakes.ts gathers them in one turn).
    const waits = await db.admin`select 1 from lead_triggers where team_id = ${t.id} and project_id = ${ref.projectId} and trigger ->> 'fold' = 'account_over'`;
    expect(waits.length > 0 || sends.slice(count).some((send) => send.sessionId === id && send.text.includes("The account you run on works again."))).toBe(true);
  } finally {
    await db.admin`delete from claude_accounts where team_id = ${t.id} and account = 'hub'`;
  }
});

test("a turn that failed while a sleeping lead's switch was due is said, and stays so when the switch is cancelled", async () => {
  await pick(opus);
  await settle();
  const { thread_id: id } = await gen();
  report(node, { ...sessions.get(id)!, status: "failed", asleep: true });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${id} and data ->> 'asleep' = 'true'`).length > 0, "the lead asleep");
  await pick(sonnet);
  await settle();
  const due = async () => (await db.admin<{ switch_due: string }[]>`select switch_due from leads where team_id = ${t.id} and thread_id = ${id}`)[0]?.switch_due;
  expect(await due()).toBe("1");
  await turnEvent(id, "thread.failed", "run-asleep", { class: "invalid_request", message: "too odd" });
  await settle();
  expect([await due(), await saidOf("run-asleep")]).toEqual(["1", ["lead_failed:run-asleep"]]);
  await pick(opus);
  await settle();
  expect([await due(), (await gen()).thread_id, await saidOf("run-asleep")]).toEqual(["0", id, ["lead_failed:run-asleep"]]);
  report(node, session(id, { model: opus }));
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${id} and data ->> 'status' = 'idle'`).length > 0, "the lead awake");
});

test("a turn that failed in a session rejected for its model is not said, and its message goes to the next session", async () => {
  // Only a session a switch began is held to its model.
  await pick(sonnet);
  await settle();
  const text = "Question of a rejected session";
  await human(text);
  await settle();
  // The message may have started a session of its own.
  const { thread_id: id } = await gen();
  const { runId } = [...launches, ...sends].findLast((call) => call.sessionId === id && ("text" in call ? call.text : call.prompt)?.includes(text))!;
  await locked(one.service, t.id, ref, async () => {
    node.say(++behavior.seq, { type: "session_updated", ...sessions.get(id)!, ...{ leadModel: opus } });
    await until(async () => (await db.admin`select 1 from leads where team_id = ${t.id} and thread_id = ${id} and model_rejected`).length > 0, "the wrong model recognized");
    await turnEvent(id, "thread.failed", runId, { class: "invalid_request", message: "too odd" });
  });
  await settle();
  expect([await saidOf(runId), await turnFailed(text)]).toEqual([[], undefined]);
  await pick(sonnet);
  await settle();
  const next = (await gen()).thread_id;
  expect(next).not.toBe(id);
  const given = [...launches.filter((l) => l.sessionId === next).map((l) => l.prompt), ...sends.filter((send) => send.sessionId === next).map((send) => send.text)];
  expect(given.some((one) => one?.includes(text))).toBe(true);
});

test("an unconfirmed model keeps the credit refusal after its session returns to idle", async () => {
  await pick(sonnet);
  await settle();
  const { sessionId, runId } = launches.at(-1)!;
  const failure = { class: "invalid_request" as const, message: "Your credit balance is too low to access the Anthropic API." };
  const latestRun: RunInfo = { id: runId, ordinal: 1, status: "failed", end: "failed", endedAt: AT, failure };
  node.say(++behavior.seq, { type: "session_updated", ...session(sessionId, { model: sonnet, status: "failed", latestRun }) });
  await until(async () => (await db.admin`select 1 from events where team_id = ${t.id} and type = 'thread.usage_limited' and thread_id = ${sessionId}`).length > 0);
  expect((await state()).leadSwitchError).toBe("This model’s account is out of credit.");
  clock.at += 61_000;
  node.say(++behavior.seq, { type: "session_updated", ...session(sessionId, { model: sonnet }) });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = ${sessionId} and data ->> 'status' = 'idle'`).length > 0);
  expect((await state()).leadSwitchError).toBe("This model’s account is out of credit.");
});

test("a deferred Astra switch retries once at OpenAI's reset while the Claude key stays paused", async () => {
  const seal = sealOn(ref.machineId);
  await pick(gemini);
  await settle();
  await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'hub', ${seal}::jsonb), (${t.id}, 'openai', ${seal}::jsonb)`;
  await pick(opus);
  await settle();
  const old = launches.at(-1)!;
  expect(old).toMatchObject({ model: opus, claudeAccount: { kind: "hub" } });
  const count = launches.length;
  const reset = clock.now() + 30 * 60_000;
  await whole(one.service.db, t.id, async (tx) => {
    const run = { tx, clock, service: one.service, team: t.id };
    await ready(run);
    for (const [account, until] of [["hub", reset + 3_600_000], ["openai:hub", reset], ["google:hub", reset - 60_000]] as const) {
      for (const threadId of [`${account}-one`, `${account}-two`]) {
        await setThreadAccountKey(tx, ref.machineId, threadId, account);
        await append(tx, clock, { type: "thread.usage_limited", machineId: ref.machineId, threadId, at: new Date(clock.now()).toISOString(), summary: "limited",
          data: { usageClass: "rate_limit", resumeAt: new Date(until).toISOString() } });
      }
    }
    await ready(run);
  });
  await pick(sonnet);
  await settle();
  const claudePause = (await state()).leadSwitchError;
  expect(claudePause).toContain("usage:");
  await pick(astra);
  await settle();
  clock.at = reset - 1;
  await whole(one.service.db, t.id, (tx) => tick({ tx, clock, service: one.service, team: t.id }, undefined));
  await settle();
  expect((await state()).leadSwitchError).toContain("usage:");
  expect((await state()).leadSwitchError).not.toBe(claudePause);
  expect(node.calls.filter((call) => call.op === "stop" && call.sessionId === old.sessionId)).toHaveLength(0);
  expect(launches).toHaveLength(count);
  clock.at = reset;
  await whole(two.service.db, t.id, (tx) => tick({ tx, clock, service: two.service, team: t.id }, undefined));
  await settle();
  expect((await state()).leadRunning?.model).toBe(astra);
  await switchIfDue(one.service, t.id, ref);
  expect(await whole(one.service.db, t.id, (tx) => held(tx, clock, ref.machineId, "hub"))).toContain("usage:");
  expect(launches.slice(count)).toMatchObject([{ model: astra, modelAccount: { provider: "openai", account: { kind: "hub" } } }]);
  expect(launches.at(-1)!.claudeAccount).toBeUndefined();
  expect((await state()).leadSwitchError).toBeUndefined();
  await human("Answer on Astra only");
  await settle();
  expect(launches).toHaveLength(count + 1);
  expect(sends.filter((send) => send.text.includes("Answer on Astra only")).map((send) => send.sessionId)).toEqual([launches.at(-1)!.sessionId]);
});
