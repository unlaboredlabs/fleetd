// A lead's replies in its project's chat (the hub's chat/flow.ts `mirror` and `landMissed`): each ended turn's message,
// its last text after its last tool call (fleetd's `leadMessages`), lands as a chat message once, by its source
// `lead:<thread>:<message>`. What a turn wrote before that never posts, nor does a turn still going, stopped or failed,
// whichever turn comes after it (the runs' statuses, read with the messages).
//
// What the hub does in memory, and where it is here: `mirror` after each of the lead's thread events, and
// `landMissed` for a machine that came back. Here the leads loop (./follow.ts) queues `leads.mirror` for a lead's turn
// ending and for each lead of a machine that came online. A hosted turn followed immediately by another queues
// the same job as it ends. The job reads hosted replies from their rows, other machines'
// through the executor's views, and lands what the chat lacks in its own transaction. A reply's
// blocks that didn't show tell the lead quietly. The read waits on a machine, maybe through another instance, so the
// job is an outside one (src/area.ts): it holds no transaction, and no pooled connection, while it waits. A lead's
// text never streams: a text can't be known as its turn's last until the turn ends.
import type { ChatMessage, ProjectRef, ThreadRef } from "fleetd/contracts";
import { completedRuns, leadMessages, leadSource, madeUpLine } from "fleetd/hub/chat/history";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { type RunInfo, runActive, type ThreadMessage } from "fleetd/shared/sessions";
import { unshown } from "fleetd/hub/chat/parts";
import { add, bySource, dropNudge, finish, setAddressed, setDelivery, state, tellState } from "../chat/messages.ts";
import { recordActivity } from "../chat/activity.ts";
import type { Addressed } from "../chat/whom.ts";
import { interruptedLines } from "./interrupted.ts";
import { computerRuns } from "../plugs.ts";
import { computerItems } from "../plugs/leads.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { chatRequestId } from "../tasks/queue/index.ts";
import { ensureChat } from "../chat/flow.ts";
import { ports as chatPorts } from "../chat/ports.ts";
import { stampClosed, stampLatest } from "../chat/closed.ts";
import type { Clock } from "fleetd/shared/clock";
import { eventsFirst, type Job, messageKind, outsideJob, type Run, type Service, type Tx } from "../area.ts";
import { failure } from "../log.ts";
import { executors } from "../tasks/executor/index.ts";
import { connectsLanded } from "./connects.ts";
import { leadGet, lockWakes, threadOf, wakeLead } from "./lead_wakes.ts";
import { owedCheck, RUN_ENDS } from "./owed.ts";
import { type After, carriedInto, echoes } from "./reply.ts";
import { answering, markFailedTurns, steeredInto, unanswered } from "./unanswered.ts";
import { finishRecovery, mirroredRecovery, rememberSteers, retryMirror, waitingForReply } from "./recovery.ts";

export const MIRROR_JOB = "leads.mirror";
// A person waits on a reply landing: it doesn't wait for the jobs loop's next round.
messageKind(MIRROR_JOB);

/** `leads.idle_due`: a lead's stop said at the latest this long after it, its reply landed or not. */
export const IDLE_DUE_JOB = "leads.idle_due";
export const IDLE_DUE_S = 30;

/**
 * `leads.idle_due`: the chat's state, said IDLE_DUE_S after its lead stopped, should its mirror not have said it (one
 * that threw and backs off, a lead gone before it ran): the chat never says the lead works for long after it stopped.
 * A mirror that said it already leaves nothing to say; one that lands the reply later still posts it.
 */
export async function idleDue({ tx, clock }: Run, job: Job): Promise<void> {
  const { projectRef: r } = job.data as { projectRef: ProjectRef };
  const working = await leadWorking(tx, r);
  if (!working) await tellState(tx, clock, await state(tx, clock, r, false));
}

/**
 * The lead's replies that went on with a turn they made up (`Human: …`) tell it, with a wake, that the person never
 * wrote it (fleetd's chat/flow.ts `madeUp`): its session still holds the whole reply, and without this its next turn
 * reads that turn as the person's message. Once, by the turn that said it: the replies after the thread's turn end
 * before `ended` and up to it, both as the lead's machine dates them, whatever wakes went out meanwhile; and not twice
 * in one wake.
 */
async function madeUp(tx: Tx, clock: Clock, r: ProjectRef, on: string, ended: { threadId: string; seq: number }, messages: { id: string; role: string; text: string; createdAt: string }[]): Promise<void> {
  const ends = await tx<{ seq: string; at: string | null }[]>`
    select seq, data ->> 'at' as at from events
    where machine_id = ${on} and thread_id = ${ended.threadId} and seq <= ${ended.seq}
      and type in ('thread.completed', 'thread.failed', 'thread.interrupted')
    order by seq desc limit 2`;
  if (Number(ends[0]?.seq) !== ended.seq) return;
  const until = Date.parse(ends[0]?.at ?? "");
  const after = Date.parse(ends[1]?.at ?? "");
  for (const m of messages) {
    const line = m.role === "assistant" ? madeUpLine(m.text) : undefined;
    const at = Date.parse(m.createdAt);
    if (line === undefined || at <= after || at > until) continue;
    const trigger = { kind: "line" as const, line: "made_up" as const, text: line };
    const [pending] = await tx`select 1 from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger = ${trigger}::jsonb limit 1`;
    if (pending) continue;
    console.warn(`leads: reply ${leadSource(ended.threadId, m.id)} of ${r.machineId}/${r.projectId} cut before a turn it made up; its lead is told`);
    await wakeLead(tx, clock, r, trigger);
  }
}

/** Whether the project's lead is mid-turn: running, or held on a permission prompt, as its thread last said. */
export async function leadWorking(tx: Tx, r: ProjectRef): Promise<boolean> {
  // The lead and its thread in one statement: a chat's open reads this beside its page.
  const [row] = await tx<{ status: string | null }[]>`
    select t.data ->> 'status' as status from leads l join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id
    where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId}`;
  return row?.status === "running" || row?.status === "waiting";
}

/** Which of `refs` have a lead mid-turn, in one statement: by `machineId/projectId`. */
export async function leadsWorking(tx: Tx, refs: readonly ProjectRef[]): Promise<Set<string>> {
  if (refs.length === 0) return new Set();
  const keys = refs.map((r) => ({ m: r.machineId, p: r.projectId }));
  const rows = await tx<{ m: string; p: string }[]>`
    select l.machine_id as m, l.project_id as p
    from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
    join leads l on l.machine_id = k.m and l.project_id = k.p
    join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id
    where t.data ->> 'status' in ('running', 'waiting')`;
  return new Set(rows.map((r) => `${r.m}/${r.p}`));
}

/** Hosted runs and their final texts are already durable. A live view can still be behind the job, and a
 * reconnected one only sees a window of the thread. Read the runs first: once completed, their texts are
 * committed. Use host order, not the message id as a tie-breaker for texts written in the same millisecond. */
async function hostedReplies(tx: Tx, r: ProjectRef, threadId: string) {
  const runs = await tx<Turned[]>`select run_id as id, info ->> 'status' as status, info ->> 'startedAt' as "startedAt",
    info ->> 'endedAt' as "endedAt", info ->> 'supersededBy' as "supersededBy", info ->> 'joinedTo' as "joinedTo" from ${computerRuns(tx)} r where session_id = ${threadId}`;
  for (const run of runs) for (const key of ["startedAt", "endedAt", "supersededBy", "joinedTo"] as const) if (run[key] === null) delete run[key];
  if (!runs.length) return undefined;
  // Exclude already posted sources *after* taking the last text, or the next mirror could post narration.
  const messages = await tx<{ body: ThreadMessage; landed: boolean }[]>`
    with last_text as materialized (
      select distinct on (body ->> 'runId') n, body, ${leadSource(threadId, "")} || (body ->> 'id') as reply_source from ${computerItems(tx)} i
      where session_id = ${threadId} and message and body ->> 'role' = 'assistant'
        and body ->> 'runId' is not null and body ->> 'text' ~ '[^[:space:]]'
      order by body ->> 'runId', n desc
    )
    select body, exists (
      select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and source = last_text.reply_source and data ->> 'state' = 'final'
    ) as landed from last_text order by n`;
  // Keep made-up turns for the end event's check even when an earlier mirror landed their visible part.
  return [messages.filter((m) => !m.landed || madeUpLine(m.body.text) !== undefined).map((m) => m.body), runs] as const;
}

/** What of a run tells which turn it was in. */
type Turned = Pick<RunInfo, "id" | "status" | "startedAt" | "endedAt" | "supersededBy"> & { joinedTo?: string };

/**
 * The runs of this session each of the person's messages (`ids`) entered (./requester.ts `bindRun`: a send's own, or a
 * launch's whose first prompt carried it, whoever that run speaks for), read for these messages and runs alone. It
 * comes before a run the message was sent with earlier (a replay into a fresh launch), and before a send's own run id.
 * `wrote`, the run whose words are placed, comes first: a message that joined background work enters its person's own
 * turn after it too (./own_turn.ts), and that turn's words are for it.
 */
async function enteredRuns(tx: Tx, r: ProjectRef, thread: ThreadRef, ids: string[], runs: readonly Turned[], wrote?: string): Promise<Map<string, string>> {
  if (ids.length === 0 || runs.length === 0) return new Map();
  return new Map((await tx<{ id: string; run: string }[]>`
    select m.id, i.run_id as run from lead_run_inputs i,
      jsonb_array_elements_text(coalesce(i.input::jsonb -> 'entered', case when i.input::jsonb ->> 'kind' = 'chat' then i.input::jsonb -> 'messageIds' end, '[]'::jsonb)) as m(id)
    where i.machine_id = ${r.machineId} and i.project_id = ${r.projectId} and i.thread_machine = ${thread.machineId} and i.thread_id = ${thread.threadId}
      and i.run_id = any(${tx.array(runs.map((run) => run.id), "text")}) and m.id = any(${tx.array(ids, "text")})
    order by i.run_id = ${wrote ?? ""}, i.recorded_at desc`).map((b) => [b.id, b.run]));
}

/** Where one of the person's messages (`p`, by the run it entered, else its send's) was as `words` were written (see `unreached`). */
function reach(thread: ThreadRef, words: ThreadMessage & { waiting?: string[]; inputs?: string[] }, runs: readonly Turned[], hostedSession: boolean) {
  const wrote = Date.parse(words.createdAt);
  const byId = new Map(runs.map((run) => [run.id, run]));
  // A steer's predecessor is in its successor's turn.
  const chainOf = (id: string) => {
    let info = byId.get(id);
    for (let hops = 0; info?.supersededBy !== undefined && hops < 50; hops++) info = byId.get(info.supersededBy) ?? info;
    return info;
  };
  const turnOf = (id: string) => {
    const info = chainOf(id);
    // A send this session doesn't know (another session's, or before, or words with no run): not this turn's, as before.
    if (!info) return "earlier";
    if (info.id === words.runId) return "in";
    if (hostedSession && words.inputs) {
      if (words.inputs.includes(info.id)) return "in";
      return info.endedAt !== undefined && Date.parse(info.endedAt) <= wrote ? "ended" : "waiting";
    }
    if (hostedSession ? (words.waiting ?? []).includes(info.id) : info.startedAt === undefined ? runActive(info.status) : Date.parse(info.startedAt) >= wrote) return "waiting";
    return info.endedAt !== undefined && info.supersededBy === undefined && Date.parse(info.endedAt) < wrote ? "ended" : "in";
  };
  return (p: After & { queued?: boolean }, entered: ReadonlyMap<string, string>) => {
    const run = entered.get(p.id) ?? p.run ?? sendRunId(thread, chatRequestId(p.id));
    // A message whose own send still waits in the write queue hasn't reached the lead, whatever run an older record
    // names, unless its run is the words' own (words with a run): the machine ran it, only the write's acknowledgement
    // is still to come.
    if (Number(p.held) !== 0 || (p.queued && (words.runId === undefined || chainOf(run)?.id !== words.runId))) return "waiting";
    return turnOf(run);
  };
}

/**
 * A reply that names no message (`addressed`, ../chat/whom.ts) answers what the person last said, as far as the
 * session's own record of its inputs bears that out: never the chat's clock nor the words (the hub's rule). Each
 * of the person's messages since the lead's last reply that answered any (one naming none isn't one) is, by its own
 * send's run, as the words came:
 * - waiting: not yet gone into a turn. Hosted, an input still waiting then (`waiting`, in the host's own order of
 *   events); on a linked machine, a run not started before the words, both by that machine's clock (a tie waits). A
 *   message still held for the lead, or whose send still waits in the write queue, waits too.
 * - ended: its run ended before the words. Only a turn asked about it can answer it without naming it.
 * - in the turn that wrote the words: any other. A send the session doesn't know (another session's) is earlier. A
 *   message goes in with the run of this session its input record says it entered (its send's, or a fresh launch's
 *   whose first prompt carried it, even one replayed there after an earlier session's send), else the one it was sent with.
 * Two or more in the turn: which it answered is unknown, so it names none, and the newest is asked about once
 * (./unanswered.ts) rather than taken as answered merely for having been delivered. Otherwise it answers the one in
 * the turn, else the newest that reached the lead: B, sent after A's last step and still waiting, stays to be answered
 * by its own turn. When that is what the person last said, nothing changes.
 */
async function unreached(
  tx: Tx, clock: Clock, r: ProjectRef, thread: ThreadRef, reply: ChatMessage,
  words: (ThreadMessage & { waiting?: string[] }) | undefined, runs: readonly Turned[], hostedSession: boolean,
): Promise<void> {
  if (!words || reply.state !== "final" || reply.history !== undefined || (reply as Addressed).addressed !== undefined) return;
  // Since the last reply that answered all before it (one naming none of them by marker), less those a reply since named:
  // a reply naming only an older message, landing after newer ones, leaves them to be checked.
  const [previous] = await tx<{ seq: string }[]>`select seq from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq < ${reply.seq} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answering(tx)}
    and not (data ? 'addressed') order by seq desc limit 1`;
  const people = await tx<(After & { queued: boolean })[]>`select c.data ->> 'messageId' as id, c.delivery_run_id as run, c.held,
      (exists (select 1 from queued_writes where client_request_id = 'chat:' || (c.data ->> 'messageId'))
        or exists (select 1 from lead_unsent_messages u where u.bot_machine_id = c.machine_id and u.bot_project_id = c.project_id
          and u.message_id = c.data ->> 'messageId' and u.unconfirmed_run is not null)) as queued from chat_messages c
    where c.machine_id = ${r.machineId} and c.project_id = ${r.projectId} and c.seq < ${reply.seq} and c.seq > ${previous?.seq ?? 0}
      and c.data ->> 'author' = 'human' and c.data -> 'history' is null
      and not (c.data -> 'mentionFrom' is null and coalesce(jsonb_typeof(c.data -> 'mentions') = 'array' and jsonb_array_length(c.data -> 'mentions') > 0, false))
      and not exists (select 1 from chat_messages where machine_id = c.machine_id and project_id = c.project_id and seq > c.seq and seq < ${reply.seq}
        and data ->> 'author' = 'lead' and data -> 'history' is null and ${answering(tx)} and data -> 'addressed' ? (c.data ->> 'messageId'))
    order by c.seq desc limit 50`;
  const entered = await enteredRuns(tx, r, thread, people.map((p) => p.id), runs, words.runId);
  const where = reach(thread, words, runs, hostedSession);
  const turns = people.map((person) => where(person, entered));
  const into = people.filter((_, i) => turns[i] === "in");
  if (into.length > 1) return void (await setAddressed(tx, clock, reply, []));
  const prior = people.filter((_, index) => turns[index] === "ended" || turns[index] === "earlier");
  const reminders = prior.length
    ? await tx<{ id: string; run: string }[]>`select m.id, i.run_id as run from lead_run_inputs i, jsonb_array_elements_text(i.input::jsonb -> 'asked') as m(id)
        where i.machine_id = ${r.machineId} and i.project_id = ${r.projectId} and i.thread_machine = ${thread.machineId} and i.thread_id = ${thread.threadId}
          and i.input like '%"asked"%' and m.id = any(${tx.array(prior.map((person) => person.id), "text")})`
    : [];
  const turn = new Set(words.runId === undefined ? [] : [words.runId]);
  if (reminders.length && words.runId !== undefined) {
    for (const id of await steeredInto(tx, thread, runs, words.runId)) turn.add(id);
  }
  const reminded = prior.filter((person) => reminders.some((ask) => ask.id === person.id && turn.has(ask.run)));
  const unbound = people.filter((person, index) => turns[index] === "earlier" && !reminders.some((ask) => ask.id === person.id));
  const interrupted = !into.length && !reminded.length && unbound.length > 1
    ? await tx<{ id: string }[]>`select jsonb_array_elements_text(data -> 'interrupted') as id from chat_messages
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq < ${reply.seq} and seq > ${previous?.seq ?? 0}
          and data ->> 'author' = 'human' and data -> 'history' is null and jsonb_typeof(data -> 'interrupted') = 'array'`
    : [];
  const candidates = into.length || reminded.length ? [...into, ...reminded] : unbound.filter((person) => !interrupted.some((item) => item.id === person.id));
  const answered = candidates.length === 1 ? candidates[0] : undefined;
  if (people.length && (answered !== people[0] || (people.length > 1 && (turns.includes("ended") || reminders.length || interrupted.length)))) {
    await setAddressed(tx, clock, reply, answered ? [answered.id] : []);
  }
}

/** Read the finals of the retired session even when its ordinary mirror job is still queued. */
export async function drainReplies(service: Service, team: string, projectRef: ProjectRef, draining: string): Promise<void> {
  await mirror.outside({ service, team, clock: service.clock }, { jobId: draining, kind: MIRROR_JOB, attempts: 1, data: { projectRef, draining } });
}

const RECOVERY_READ_DELAYS_S = [0, 5, 30];

/** `leads.mirror`: the lead's replies of its session that the chat lacks, landed; one streaming finished whole. */
export const mirror = outsideJob(
  async ({ clock, team, service }, job) => {
    const { projectRef: r, ended, draining, observed, retry = 0 } = job.data as { projectRef: ProjectRef; ended?: { threadId: string; seq: number }; draining?: string; observed?: { threadId: string; runId: string }; retry?: number };
    // The session's newest run end before its replies are read: only ends this read can have seen the replies of
    // count for research owed an answer (./owed.ts `owedCheck`), never one whose reply lands after the read.
    const [lead, through] = await service.db.transaction(team, async (tx) => {
      const found = await leadGet(tx, r);
      if (!found) return [undefined, 0] as const;
      const at = threadOf(found);
      if (retry && ended && !await waitingForReply(tx, r, { thread: at, seq: ended.seq })) return [undefined, 0] as const;
      const [head] = await tx<{ seq: string }[]>`select coalesce(max(seq), 0) as seq from events
        where machine_id = ${at.machineId} and thread_id = ${at.threadId} and type in ${tx(RUN_ENDS)}`;
      return [found, Number(head?.seq ?? 0)] as const;
    });
    if (!lead || (draining && lead.threadId !== draining)) return;
    // A run's end, once its replies are in: the reply that closed an order keeps its "Done in…" stamp (`stampClosed`).
    // A mirror that landed a lead reply, run end or not, stamps the run that closed the newest order (`stampLatest`): a
    // closing reply its machine couldn't be read for at the run's end lands only now. A stamped reply stays as it is.
    let landed = false;
    const settle = async (tx: Tx) => {
      if (!ended && !landed) return;
      // In a savepoint of its own, as the hub's chat flow catches it: a stamp that fails costs the mirror nothing.
      await tx`savepoint stamp_closed`;
      try {
        if (ended) await stampClosed(tx, clock, r, ended.threadId, ended.seq);
        if (landed) await stampLatest(tx, clock, r, lead.threadId);
        await tx`release savepoint stamp_closed`;
      } catch (error) {
        await tx`rollback to savepoint stamp_closed`;
        console.warn(`leads: ${team}: the closing reply of ${r.machineId}/${r.projectId} not stamped: ${failure(error)}`);
      }
    };
    const thread = threadOf(lead);
    // A machine nobody holds now is read again when it comes back (`machine.online`).
    // Its messages, and its runs: only a completed run's last text posts (fleetd's `leadMessages`).
    const views = executors(service).views;
    const hosted = thread.machineId === RUNNER_ID ? await service.db.transaction(team, (tx) => hostedReplies(tx, r, thread.threadId)) : undefined;
    const read = hosted ?? await Promise.all([views.messages(team, thread), views.runs(team, thread)])
      .catch((e: unknown) => {
        if (draining) throw e;
        // Said in the journal: a reply that isn't read lands nowhere until the machine is back.
        console.warn(`leads: ${team}: the lead's replies of ${r.machineId}/${r.projectId} weren't read from its machine, read again when it is back: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      });
    if (read === undefined) {
      // Its turn's end is still said: the chat's state waits on this mirror for it (./chat.ts `sinks.asleep`).
      await service.db.transaction(team, async (tx) => {
        if (ended?.threadId === thread.threadId) {
          await eventsFirst(tx);
          const carry = await waitingForReply(tx, r, { thread, seq: ended.seq });
          if (carry) {
            const delay = RECOVERY_READ_DELAYS_S[retry];
            if (delay !== undefined) await retryMirror(tx, r, ended, retry + 1, delay);
            else if (await finishRecovery(tx, r)) {
              const text = "The lead couldn't read its interrupted conversation, so it stopped before trying again. Check the computer connection and what already ran before asking again.";
              await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: text, text, source: `lead_unread:${carry.cut_seq}`, endsWait: true });
            }
          }
        }
        await settle(tx);
        await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)));
      });
      return;
    }
    const [messages, runs] = read;
    await service.db.transaction(team, async (tx) => {
      // A slow read may return after another instance has retired or replaced this session. Serialize the
      // last drain and the publication of a new generation; never import a late final into the next chat. A wake being
      // written ends first, as it reads what this answers: its row, then the counter, then the lead's row, the order
      // the wake takes them in (./lead_wakes.ts `leadStill`), or the two deadlock.
      await lockWakes(tx, r);
      await eventsFirst(tx);
      const current = await leadGet(tx, r, "update");
      if (current?.threadId !== lead.threadId || current.sessionGeneration !== lead.sessionGeneration) return;
      if ((await tx`select 1 from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and (model_rejected or (${!draining} and switch_id is not null))`).length) return;
      await ensureChat(tx, clock, r);
      // A lead's media blocks are checked against the project's files (the attachments area's, through chat's seam).
      const { attachments } = chatPorts(service);
      // A final's blocks: one that didn't show wakes the lead to fix it, one that showed otherwise than written waits
      // for its next wake, and a Connect card for a service it has already settles.
      const blocks = async (message: ChatMessage) => {
        await connectsLanded(tx, service, r, message);
        const told = unshown(message.text);
        if (told !== undefined) await wakeLead(tx, clock, r, { kind: "line", line: told.failed ? "event" : "quiet", text: told.line });
      };
      const completed = completedRuns(runs);
      // A matching Seen survives supersession. Older hosts have no Seen; only a successful
      // completion confirms their input. A start or provider error text alone does not.
      const waiting = await tx<{ delivery_run_id: string; data: ChatMessage }[]>`select delivery_run_id, data from chat_messages
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 0
          and delivery_run_id is not null and data ->> 'delivery' = 'queued' order by seq`;
      for (const row of waiting) {
        const seen = observed?.threadId === thread.threadId && observed.runId === row.delivery_run_id;
        if (seen || completed.has(row.delivery_run_id)) await setDelivery(tx, clock, row.data, "turn");
      }
      const words = new Map(messages.map((m) => [leadSource(thread.threadId, m.id), m]));
      for (const m of leadMessages(thread.threadId, messages, completed)) {
        const existing = await bySource(tx, r, m.source ?? "");
        if (existing) {
          if (existing.state === "streaming") await blocks(await finish(tx, clock, existing, m.text ?? "", attachments));
          continue;
        }
        const { history: _, ...fresh } = m;
        // A turn's last text that only repeats the reply it gave mid-turn (./reply.ts) posted already, as that reply.
        // Not when a message of the person's went into the turn after that reply: the same words answer it.
        const said = words.get(m.source ?? "");
        const where = said && reach(thread, said, runs, hosted !== undefined);
        const reached = async (people: After[]) => {
          if (!where) return false;
          const entered = await enteredRuns(tx, r, thread, people.map((p) => p.id), runs);
          return people.some((p) => where(p, entered) === "in");
        };
        if (await echoes(tx, r, thread.threadId, m.text ?? "", carriedInto(said?.runId, runs), reached)) continue;
        const added = await add(tx, clock, r, fresh, attachments);
        if (!added.created || added.message.author !== "lead") continue;
        landed = true;
        await unreached(tx, clock, r, thread, added.message, words.get(m.source ?? ""), runs, hosted !== undefined);
        await blocks(added.message);
        // A step of a first reply's timeline in the log, with how long after its turn's end.
        const [end] = ended ? await tx<{ created_ms: string }[]>`select created_ms from events where seq = ${ended.seq}` : [];
        const after = end ? `, ${clock.now() - Number(end.created_ms)} ms after its turn ended` : "";
        console.log(`leads: a turn's message landed (${r.machineId}/${r.projectId}, message ${added.message.messageId}${after})`);
      }
      // A turn's end tells its lead of a turn it made up; a mirror for a machine back tells nothing again.
      if (ended?.threadId === lead.threadId) await madeUp(tx, clock, r, thread.machineId, ended, messages);
      const working = await leadWorking(tx, r);
      // A nudge of a turn that posted nothing flags no later turn's message.
      if (!runs.some((run) => runActive(run.status))) await dropNudge(tx, leadSource(thread.threadId, ""));
      // A person's message the completed turn left with no reply asks the lead once (./unanswered.ts), every reply it
      // made landed first; while a next turn runs, which may still answer it, the ask waits for that turn's end. In a
      // savepoint of its own: its failure is logged and rolled back alone, as the hub's chat flow catches it, so it
      // never costs a landed reply.
      // A run the chat said failed accounts for the runs it took in with it, once the session's runs show the links.
      await tx`savepoint failed_turns`;
      try {
        await rememberSteers(tx, r, thread, through, runs);
        await markFailedTurns(tx, clock, r, thread, runs);
        await mirroredRecovery(tx, r, thread, through);
        await tx`release savepoint failed_turns`;
      } catch (error) {
        await tx`rollback to savepoint failed_turns`;
        console.warn(`leads: ${team}: the failed turns of ${r.machineId}/${r.projectId} not marked: ${failure(error)}`);
      }
      if (ended?.threadId === lead.threadId) {
        await tx`savepoint unanswered`;
        try {
          const [end] = await tx<{ type: string; created_ms: string }[]>`select type, created_ms from events where seq = ${ended.seq}`;
          if (end?.type === "thread.completed") {
            await unanswered(tx, clock, r, ended.threadId, ended.seq, working, { machineId: thread.machineId, runs, endedMs: Number(end.created_ms) });
            await interruptedLines(tx, clock, r, working);
          }
          await tx`release savepoint unanswered`;
        } catch (error) {
          await tx`rollback to savepoint unanswered`;
          console.warn(`leads: ${team}: an unanswered message of ${r.machineId}/${r.projectId} not checked: ${failure(error)}`);
        }
      }
      // Research whose answer the person hasn't had (./owed.ts), at every mirror that read the session: a run's end
      // this mirror is for, and any it missed (its machine was away, or the next turn already ran). Asking waits while
      // a turn is still to come. In a savepoint of its own, as above.
      await tx`savepoint owed`;
      try {
        await owedCheck(tx, clock, r, thread, hosted ? undefined : messages, working || runs.some((run) => runActive(run.status)), through, runs);
        await tx`release savepoint owed`;
      } catch (error) {
        await tx`rollback to savepoint owed`;
        console.warn(`leads: ${team}: research owed an answer in ${r.machineId}/${r.projectId} not checked: ${failure(error)}`);
      }
      await settle(tx);
      await tellState(tx, clock, await state(tx, clock, r, working));
    });
  },
  // One mirror of a project at a time, on any instance: two would both land a reply the chat lacked.
  {
    key: (job) => {
      const { projectRef: r } = job.data as { projectRef: ProjectRef };
      return `leads.mirror:${r.machineId}/${r.projectId}`;
    },
  },
);
