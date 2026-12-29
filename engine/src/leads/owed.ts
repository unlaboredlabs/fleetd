// Research a person is still owed an answer for. A wake line deleted on send cannot tell a replacement session whether
// an answer was published, so finished research is tracked until a published reply settles it.
//
// A research order (its agents all `read`, reviews aside) is owed an answer once its last agent's result is raised for
// its lead, and stays so, as a `lead_owed` row, until a published reply attributed to it settles it, or the person
// stops the order (./owed_rules.ts, the node hub's rules): a close with nothing posted, the ask going out, a run already
// going when the result was raised and a `(quiet)` turn settle nothing. A reply that had the result among other things
// is kept with its run (`told`), across a later result too: the order's close confirms it, or a quiet turn once asked. A reply
// counts for the run that wrote it, by the run's id (`publishedBy`): one that lands late settles its own run's work,
// never a later run's. Checked at each mirror that read the lead's session, both runtimes (./mirror.ts), over every
// run completed since the result that it hasn't looked at (`checked_seq`): one whose machine was away, or mirrored as
// the next turn ran, is caught up. The lead is asked once per newest result, a line typed to the order, routine (a busy
// lead takes a person's messages first, ./lead_wakes.ts `busy`), once a turn that took the result ended (one it was
// steered into too) and no turn is still to come: not while the order's agents are live again (a done one watching a
// Monitor too), its result line or ask is pending, the lead runs, or a run of its session is queued. An ask whose wake
// the offline queue gave up on (`write.expired`), or an interrupted open-order ask, is given back once. Still owed
// after that, an open order stays on the lead's state. A closed one is asked for alone, held back unspent while its
// wake would carry anything else or the lead is mid-turn (./lead_wakes.ts `flush`), so the run is bound to it; given
// back once when the order closed after its ask, and when a person's message took or interrupted its run: only its own
// turn is its chance. That turn silent too, the person is told once, by a line of fleetd's kept in the chat, that its
// answer didn't come, pointing at its saved results. Never let go by a quiet or unrelated turn. Only ends logged before
// the mirror read the session are looked at (`through`): a later one's reply wasn't read yet. No text is read for
// meaning.
import { askAlone, OWED_LINE, owedStateLine, undeliveredLine } from "fleetd/hub/leads/owed_rules";
import type { ProjectRef, Task, ThreadRef } from "fleetd/contracts";
import { leadSource, type ThreadMessage, turnTexts } from "fleetd/hub/chat/history";
import type { Clock } from "fleetd/shared/clock";
import { addJob, type Tx } from "../area.ts";
import { numberOf } from "../auth.ts";
import { wakeLead } from "./lead_wakes.ts";
import { MIRROR_JOB } from "./mirror.ts";
import { add } from "../chat/messages.ts";
import { computerItems } from "../plugs/leads.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { chatRequestId } from "../tasks/queue/index.ts";
import { askSpent, type OwedTurn, owedLine, ownTurn, retired, settledBy } from "./owed_rules.ts";
import { runWindow } from "./requested.ts";
import { answering } from "./unanswered.ts";

export { owedLine } from "./owed_rules.ts";

/** The task states that never run again. */
const ENDED = ["done", "failed", "cancelled"];

/**
 * Task `task`'s result is being raised for its lead, in that transaction: when it was the last of a research order's
 * agents to end, the order is owed an answer as of `at`, raised now on the hub's clock. A new round owes a new answer;
 * an ask already made for an earlier round doesn't count for it. A cancellation or failed launch has no result wake:
 * mirror the lead before asking for the completed siblings' partial results. It may be answering one right now.
 */
export async function owe(tx: Tx, clock: Clock, task: Task, at: string, source: "result" | "partial" = "result"): Promise<void> {
  if (task.kind !== "read") return;
  const r = task.projectRef;
  const n = numberOf("W", task.workstreamId);
  if (n === undefined) return;
  const [w] = await tx<{ state: string }[]>`select state from workstreams where n = ${n}
    and machine_id = ${r.machineId} and project_id = ${r.projectId} for no key update`;
  if (w?.state !== "open") return;
  // A review's kind is its own; the order is research while every agent of it reads.
  const [other] = await tx`select 1 from tasks where workstream_id = ${task.workstreamId}
    and machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'kind' is distinct from 'review'
    and (data ->> 'kind' is distinct from 'read' or (state = 'done' and quiet_end_at is not null) or state <> all(${tx.array(ENDED, "text")})) limit 1`;
  if (other) return;
  const partial = source === "partial";
  if (partial && !(await tx`select 1 from tasks where workstream_id = ${task.workstreamId}
    and machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'kind' = 'read' and state = 'done' limit 1`).length) return;
  // The result's identity is its wake line's fold (../tasks/quiet_end.ts): only a send that carries that line is bound
  // to it (`resultSent`).
  const raised = await tx`insert into lead_owed (machine_id, project_id, workstream_id, ended_at, raised_ms, result_fold)
    values (${r.machineId}, ${r.projectId}, ${task.workstreamId}, ${at}, ${clock.now()}, ${partial ? null : `task:${task.taskId}`})
    on conflict (team_id, machine_id, project_id, workstream_id) do update set ended_at = excluded.ended_at,
      raised_ms = excluded.raised_ms, asked_seq = null, checked_seq = null, ask_request = null, ask_retried = false,
      result_fold = excluded.result_fold, result_runs = '{}'
    where lead_owed.ended_at < excluded.ended_at returning 1`;
  if (partial && raised.length) await addJob(tx, MIRROR_JOB, { projectRef: r });
}

export type ResultLines = readonly { kind: string; line?: string; workstreamId?: string; fold?: string; researchResult?: string }[];

/** The send whose run is `runId` carried `triggers`: each owed order whose last result's line is among them, or whose
 * ask (spent: `asked_seq`) is, is bound to that run, the one whose reply can answer it. A line of an earlier result of
 * the order (another fold) binds nothing. Keep completed reader identities even before an order is owed: the
 * remaining reader may stop without another result line. These are delivery facts, not requester authority. */
export async function resultSent(tx: Tx, r: ProjectRef, thread: ThreadRef, runId: string, triggers: ResultLines): Promise<void> {
  const results = triggers.flatMap((line) => line.kind === "line" && line.line === "task_result" && line.researchResult ? [line.researchResult] : []);
  if (results.length) await tx`update lead_run_inputs set research_results = ${tx.array(results, "text")}
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_machine = ${thread.machineId}
      and thread_id = ${thread.threadId} and run_id = ${runId}`;
  for (const t of triggers) {
    if (t.kind !== "line" || t.workstreamId === undefined) continue;
    const result = t.line === "task_result" && t.fold !== undefined;
    if (!result && t.line !== OWED_LINE) continue;
    await tx`update lead_owed set result_runs = array_append(result_runs, ${runId}::text) where machine_id = ${r.machineId}
      and project_id = ${r.projectId} and workstream_id = ${t.workstreamId} and not ${runId}::text = any(result_runs)
      and ${result ? tx`result_fold = ${t.fold!}` : tx`asked_seq is not null`}`;
  }
}

/** A send's run `from` was handed on as run `to` (a session moved, failed over or switched model): a result it carried
 * is that run's now too. */
export async function resultMoved(tx: Tx, r: ProjectRef, from: string, to: string): Promise<void> {
  await tx`update lead_run_inputs dest set research_results = dest.research_results || src.research_results
    from lead_run_inputs src where src.machine_id = ${r.machineId} and src.project_id = ${r.projectId} and src.run_id = ${from}
      and dest.machine_id = src.machine_id and dest.project_id = src.project_id and dest.run_id = ${to}
      and not src.research_results <@ dest.research_results`;
  await tx`update lead_owed set result_runs = array_append(result_runs, ${to}::text) where machine_id = ${r.machineId}
    and project_id = ${r.projectId} and ${from}::text = any(result_runs) and not ${to}::text = any(result_runs)`;
}

/** Whether a reply of the lead may have given the person order `w`'s answer already, for this result or an earlier one. */
const toldOf = async (tx: Tx, r: ProjectRef, w: string) =>
  (await tx`select 1 from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId} and ${w} = any(told) limit 1`).length > 0;

async function siblingRuns(tx: Tx, project: ProjectRef, thread: ThreadRef, workstreamId: string): Promise<Set<string>> {
  const rows = await tx<{ run_id: string }[]>`select run_id from lead_run_inputs
    where machine_id = ${project.machineId} and project_id = ${project.projectId}
      and thread_machine = ${thread.machineId} and thread_id = ${thread.threadId}
      and research_results && array(select workstream_id || ':' || (data ->> 'taskId') || ':' || ended_at from tasks
        where machine_id = ${project.machineId} and project_id = ${project.projectId} and workstream_id = ${workstreamId}
          and data ->> 'kind' = 'read' and state = 'done' order by ended_at desc fetch first 1 row with ties)`;
  return new Set(rows.map((row) => row.run_id));
}

/**
 * Whether run `runId` of the lead's thread `threadId` published its own reply: its last text (fleetd's `turnTexts`, what
 * the mirror lands) is a final lead message in the chat, by that text's id. `texts`: the thread's messages the mirror
 * read from its machine; undefined for a hosted session, whose texts are its rows. By the run, never by when a reply
 * landed or what clock stamped it: a run's reply that lands at a later run's end stays the earlier run's.
 */
async function publishedBy(tx: Tx, r: ProjectRef, threadId: string, runId: string, texts: ThreadMessage[] | undefined): Promise<boolean> {
  const id = texts
    ? turnTexts(texts).find((m) => m.runId === runId)?.id
    : (
        await tx<{ id: string }[]>`select body ->> 'id' as id from ${computerItems(tx)} i where session_id = ${threadId} and message
          and body ->> 'role' = 'assistant' and body ->> 'runId' = ${runId} and body ->> 'text' ~ '[^[:space:]]' order by n desc limit 1`
      )[0]?.id;
  // A bubble its `reply` call posted mid-turn is its own too, by the run its source names.
  const called = leadSource(threadId, `reply:${runId}:`);
  return (await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and (source = ${id === undefined ? null : leadSource(threadId, id)} or starts_with(source, ${called})) and data ->> 'author' = 'lead' and data -> 'history' is null
    and data ->> 'state' = 'final' and ${answering(tx)} limit 1`).length > 0;
}

/** A run of the lead's session as the log has it: its id, when it began (undefined when the log doesn't say), and when
 * its window ends: its end, or the next run's start when the next began before this one's end was logged. */
type RunSpan = { run?: string; beganMs?: number; untilMs: number; foreign?: true; startSeq?: number };

/** A run's end in the session's log, of any kind (`RUN_ENDS`). */
type RunEnd = { seq: string; ms: string; type: string; run: string | null };

/** The events that end a run of a session. */
export const RUN_ENDS = ["thread.completed", "thread.failed", "thread.interrupted", "thread.usage_limited"];

/** The lead's run `span` of `thread`, from the log: what each wake was bound to, the wakes logged while it went, whether
 * a person's message joined it (one whose own send started as a run of its own is that run's), and which orders it
 * closed after it began: an earlier run's close is never this one's; `replied`, `beganMs` and `boundTo` are its own.
 * `started`: the runs the session started in the window; `floor`: the end logged before the first of them. */
async function turnOf(tx: Tx, r: ProjectRef, thread: ThreadRef, span: RunSpan, floor: number, started: Set<string>, run: Pick<OwedTurn, "replied" | "boundTo" | "cut" | "failed">): Promise<OwedTurn> {
  const until = span.untilMs;
  const from = span.beganMs ?? floor + 1;
  const woken = await tx<{ orders: unknown; named: unknown; ms: string }[]>`select data #> '{data,orders}' as orders,
    data #> '{data,workstreamIds}' as named, created_ms as ms from events where type = 'lead.woken' and machine_id = ${r.machineId} and project_id = ${r.projectId}
      and created_ms > ${floor} and created_ms <= ${until} order by seq`;
  const wake = (w: { orders: unknown; named: unknown }) => ({
    ...(Array.isArray(w.orders) ? { orders: w.orders as string[] } : {}),
    ...(Array.isArray(w.named) ? { named: w.named as string[] } : {}),
  });
  // A run whose own start isn't logged, after another run's that is (a machine back from away): what closed after that
  // start is that run's as likely as this one's, so never this one's.
  const closed = span.foreign ? [] : (
    await tx<{ w: string | null }[]>`select data #>> '{data,workstreamId}' as w from events where type = 'workstream.done'
      and machine_id = ${r.machineId} and project_id = ${r.projectId} and created_ms > ${floor} and created_ms >= ${from} and created_ms <= ${until}`
  ).flatMap((x) => x.w ?? []);
  const people = await tx<{ id: string }[]>`select data ->> 'messageId' as id from chat_messages where machine_id = ${r.machineId}
    and project_id = ${r.projectId} and created_ms > ${floor} and created_ms <= ${until} and data ->> 'author' = 'human' and data -> 'history' is null`;
  const human = people.some((m) => {
    const own = sendRunId(thread, chatRequestId(m.id));
    return own === span.run || !started.has(own);
  });
  return {
    ...(span.run === undefined ? {} : { run: span.run }),
    wakes: woken.map(wake),
    ...(span.startSeq === undefined ? {} : { startSeq: span.startSeq }),
    ...(span.beganMs === undefined ? {} : { beganMs: span.beganMs, joined: woken.filter((w) => Number(w.ms) >= span.beganMs!).map(wake) }),
    human,
    closed,
    ...run,
  };
}

/**
 * At each mirror that read the lead's session `thread` (its replies landed in this transaction): every research answer
 * still owed is settled by a published reply attributed to it (./owed_rules.ts) in any run that completed since its
 * result was raised and wasn't looked at yet, or let go (`retired`), or asked for once. Missed ends are looked at here
 * too: an end whose machine couldn't be read, or one mirrored while the next turn already ran. `texts`: the session's
 * messages the mirror read (`publishedBy`). `through`: the newest end logged before that read began; a later one is
 * its own mirror's, as its reply may not be in `texts`. `later`: a turn of the lead is still to come (it runs, or a run
 * of the session is queued): asking waits for its end, which may answer; settling doesn't wait. `runs`: the session's
 * runs and their statuses as the mirror read them: a run that didn't complete is no chance to answer (`cut`).
 */
export async function owedCheck(tx: Tx, clock: Clock, r: ProjectRef, thread: ThreadRef, texts: ThreadMessage[] | undefined, later: boolean, through: number, runs: readonly { id: string; status: string; supersededBy?: string }[] = []): Promise<void> {
  const rows = await tx<{ w: string; asked: string | null; raised: string; checked: string | null; request: string | null; ended: string; retried: boolean; results: string[]; partial: boolean }[]>`
    select workstream_id as w, asked_seq as asked, raised_ms as raised, checked_seq as checked, ask_request as request,
      ended_at as ended, ask_retried as retried, result_runs as results, result_fold is null as partial from lead_owed
    where machine_id = ${r.machineId} and project_id = ${r.projectId} order by ended_at, workstream_id for update`;
  if (rows.length === 0) return;
  const settle = (w: string) => tx`delete from lead_owed where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${w}`;
  // The session's run ends since the oldest result, oldest first, from the oldest end every row has looked at: each
  // kind, as runs that went back to back may have completed before a later one failed or was interrupted.
  const from = rows.every((o) => o.checked !== null) ? Math.min(...rows.map((o) => Number(o.checked))) : 0;
  const endsFrom = (lo: number) => tx<RunEnd[]>`select seq, created_ms as ms, type,
    data #>> '{data,runId}' as run from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
      and type in ${tx(RUN_ENDS)} and created_ms >= ${Math.min(...rows.map((o) => Number(o.raised)))} and seq >= ${lo}
      and seq <= ${through} order by seq`;
  const ends = await endsFrom(from);
  // A send not yet delivered is a turn still to come as well.
  const waiting = later || (await tx`select 1 from queued_writes where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} limit 1`).length > 0;
  const status = new Map(runs.map((run) => [run.id, run.status]));
  // A send's run, followed to the run that completed it: a later send that took it over mid-turn (`supersededBy`).
  const next = new Map(runs.flatMap((run) => (run.supersededBy === undefined ? [] : [[run.id, run.supersededBy] as const])));
  const completing = (run: string) => {
    for (let hops = 0; next.has(run) && hops < 50; hops++) run = next.get(run)!;
    return run;
  };
  const turns = new Map<string, Promise<OwedTurn[]>>();
  const turnsAt = (end: RunEnd) => {
    let t = turns.get(end.seq);
    if (!t) turns.set(end.seq, (t = runTurns(tx, r, thread, end, texts, status)));
    return t;
  };
  for (const row of rows) {
    const { w, raised, checked, request } = row;
    let asked = row.asked === null ? null : Number(row.asked);
    const [order] = await tx<{ state: string; title: string | null }[]>`select state, data ->> 'title' as title from workstreams
      where n = ${numberOf("W", w) ?? 0} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    if (order === undefined || retired(order.state)) {
      await settle(w);
      continue;
    }
    const title = order.title ?? w;
    // A closed order's close, by its seq: an ask taken before it is given back once (`askSpent`).
    const [done] = askAlone(order.state)
      ? await tx<{ seq: string | null; ms: string | null }[]>`select max(seq) as seq, max(created_ms) as ms from events where type = 'workstream.done'
          and machine_id = ${r.machineId} and project_id = ${r.projectId} and data #>> '{data,workstreamId}' = ${w}`
      : [];
    const closedAt = done && Number(done.seq ?? 0);
    // A closed order's ask, sent after its close, by its send's run (`askSent`): that run is the ask's own.
    const sentAsk = request === null ? undefined : sendRunId(thread, request);
    const completedAsk = sentAsk === undefined ? undefined : completing(sentAsk);
    const askRun = closedAt !== undefined && askSpent(asked, closedAt) ? completedAsk : undefined;
    // An ask taken while the order was open is answered by any reply since the lead had it, up to the close: since its
    // run's start, else that run's end; neither logged (it joined a turn), since the first end after it went, once the
    // session says its run completed. Never while it is queued, behind however many turns. Its run in a session the lead
    // moved to is the one it was handed on as; when the earlier session had taken it, any run of the new one had it.
    let askBeganMs: number | undefined;
    // The session ended the ask's run without completing it, maybe before any turn took it (a Stop withdraws what waits).
    let askCut = false;
    if (sentAsk !== undefined && askRun === undefined) {
      const bound = (await tx<{ run: string }[]>`select run_id as run from lead_run_inputs where thread_machine = ${thread.machineId}
        and thread_id = ${thread.threadId} and run_id = any(${tx.array([sentAsk, ...row.results], "text")})`).map((i) => i.run);
      const its = bound.includes(sentAsk) ? [sentAsk] : bound;
      const states = its.map((run) => status.get(completing(run)));
      const over = states.includes("completed");
      askCut = states.length > 0 && states.every((s) => s === "interrupted" || s === "failed");
      const own = tx`data #>> '{data,runId}' = any(${tx.array(its.flatMap((run) => [run, completing(run)]), "text")})`;
      const [began] = await tx<{ ms: string | null }[]>`select coalesce(min(created_ms) filter (where type = 'thread.started' and ${own}),
          min(created_ms) filter (where ${own}), min(created_ms) filter (where ${its.length > 0
            ? tx`${over} and type <> 'thread.started'`
            : tx`not exists (select 1 from queued_writes where client_request_id = ${request})
              and not exists (select 1 from events x where x.type = 'write.expired' and x.created_ms >= ${Number(raised)}
                and x.data #>> '{data,clientRequestId}' = ${request})`})) as ms
          from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and seq > ${asked ?? 0}
            and type in ${tx(["thread.started", ...RUN_ENDS])}`;
      if (began?.ms != null) askBeganMs = Number(began.ms);
    }
    // The runs that had the order's last result or its ask. A partial result has no final send: credit the
    // completed sibling's send or its completing run only for an explicit close, even in a batch.
    const siblings = row.partial && closedAt !== undefined ? await siblingRuns(tx, r, thread, w) : undefined;
    if (siblings) for (const run of [...siblings]) siblings.add(completing(run));
    const carriers = new Set(row.results.map(completing));
    if (completedAsk !== undefined) carriers.add(completedAsk);
    // The first end of a run that had it: the lead had the result by then, so a run whose own start is logged after it
    // may close the order with its answer (a person's follow-up asking for the verdict). Read only for a run that did
    // close it: no index has an end's run, so it reads every run end of the team since the result.
    let had: Promise<number | undefined> | undefined;
    const hadAt = () => (had ??= (async () => {
      if (carriers.size === 0) return undefined;
      const [first] = await tx<{ seq: string | null }[]>`select min(seq) as seq from events where type in ${tx(RUN_ENDS)}
        and created_ms >= ${Number(raised)} and data #>> '{data,runId}' = any(${tx.array([...carriers], "text")})`;
      return first?.seq == null ? undefined : Number(first.seq);
    })());
    const since = ends.filter((e) => Number(e.ms) >= Number(raised));
    let settled = false;
    const retryable = closedAt === undefined && sentAsk !== undefined && !row.retried;
    let interrupted = retryable && askCut;
    let askTook = false;
    let told = await toldOf(tx, r, w);
    for (const end of since) {
      if (checked !== null && Number(end.seq) <= Number(checked)) continue;
      for (const turn of await turnsAt(end)) {
        const partialClose = turn.run !== undefined && siblings?.has(turn.run) === true && (turn.credited ?? turn.closed).includes(w);
        const carried = turn.run !== undefined && carriers.has(turn.run);
        // What `settledBy` asks it for: a run that closed the order with a reply and didn't carry its result.
        const closedLater = turn.startSeq !== undefined && turn.replied && !carried && !partialClose && turn.closed.includes(w);
        const after = closedLater && turn.startSeq! > ((await hadAt()) ?? Infinity);
        const ofAsk = turn.run !== undefined && (turn.run === sentAsk || turn.run === completedAsk);
        // The person's message took the ask's run over: once, its reply is theirs alone, and the ask goes again.
        const taken = ofAsk && sentAsk !== completedAsk && !row.retried;
        const beforeClose = closedAt === undefined || (turn.beganMs !== undefined && turn.beganMs <= Number(done?.ms ?? 0));
        const sinceAsk = askBeganMs !== undefined && turn.beganMs !== undefined && turn.beganMs >= askBeganMs && beforeClose;
        const whole = !turn.cut && !taken;
        const hadAsk = whole && (ofAsk || sinceAsk);
        if (hadAsk) askTook = true;
        const did = settledBy(turn, w, carried || partialClose, askRun, after, hadAsk && !interrupted);
        const maybe = did === "told" && beforeClose && whole;
        if (maybe) told = true;
        else if (did !== undefined && did !== "told") settled = true;
        if ((maybe || settled) && turn.run !== undefined) {
          await tx`update lead_run_inputs set told = array_append(told, ${w}::text) where machine_id = ${r.machineId} and project_id = ${r.projectId}
            and thread_machine = ${thread.machineId} and thread_id = ${thread.threadId} and run_id = ${turn.run} and not ${w} = any(told)`;
        }
        if (retryable && ofAsk && !settled && (turn.cut || turn.human || taken)) interrupted = true;
      }
      if (settled) break;
    }
    // A reply may have given it: the close says it did, as does a turn that took the ask and had nothing to add.
    if (settled || (told && (closedAt !== undefined || (askTook && !interrupted)))) {
      await settle(w);
      continue;
    }
    const newest = since.at(-1)?.seq;
    if (newest !== undefined && newest !== checked) {
      await tx`update lead_owed set checked_seq = ${newest} where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${w}`;
    }
    // Its result line, or the ask, still on its way: the turn that takes it decides.
    const [pending] = await tx`select 1 from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and trigger ->> 'workstreamId' = ${w} and trigger ->> 'line' in ('task_result', ${OWED_LINE}) limit 1`;
    if (pending) continue;
    // An ask the offline queue gave up on (its TTL, or the node refused it) never reached the lead: given back once, to
    // go again (../leads/follow.ts reads the session at its expiry). A second given up on goes no more: a closed order's
    // person is told once, and an open one's stays on the lead's state.
    if (asked !== null && request !== null && (interrupted || (await tx`select 1 from events where type = 'write.expired'
      and created_ms >= ${Number(raised)} and data #>> '{data,clientRequestId}' = ${request} limit 1`).length > 0)) {
      if (row.retried && closedAt !== undefined) {
        await undelivered(tx, clock, r, w, title, row.ended);
        await settle(w);
        continue;
      }
      if (!row.retried) {
        await tx`update lead_owed set ask_retried = true where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${w}`;
        await askBack(tx, r, w);
        asked = null;
      }
    }
    if (asked !== null && closedAt !== undefined && !askSpent(asked, closedAt)) {
      await askBack(tx, r, w);
      asked = null;
    }
    // A closed order's ask went alone (`askSent` dates it to its send), and no turn is still to come. A run of its own
    // (`ownTurn`) ended after it with no answer to it: the person is told once, in the chat, where its results are
    // saved; nothing asks again. Only turns that weren't its own ended after it (the person's message took its run, or
    // interrupted it): it is given back, to go alone again.
    // The ends after the ask, though the cursor moved past them while a turn was still to come (busy chat turns).
    if (asked !== null && closedAt !== undefined && !waiting) {
      const after: OwedTurn[] = [];
      const sinceAsk = from > asked ? (await endsFrom(asked + 1)).filter((e) => Number(e.ms) >= Number(raised)) : since;
      for (const end of sinceAsk) if (Number(end.seq) > asked) after.push(...(await turnsAt(end)));
      if (after.some((turn) => ownTurn(turn, w, askRun))) {
        await undelivered(tx, clock, r, w, title, row.ended);
        await settle(w);
        continue;
      }
      if (after.length > 0) {
        // No person's message in the runs after it (one failed, another order's news joined it, a restart cut it):
        // nothing the person did took its chance, and the same may happen again. Given back once only, as an ask the
        // queue gave up on; the next, the person is told once. Only the person's messages give it back again.
        if (!after.some((turn) => turn.human)) {
          if (row.retried) {
            await undelivered(tx, clock, r, w, title, row.ended);
            await settle(w);
            continue;
          }
        }
        await tx`update lead_owed set ask_retried = true where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${w}`;
        await askBack(tx, r, w);
        asked = null;
      }
    }
    // One ask per newest result, once a turn that took it ended and none is still to come; still owed after it, the
    // lead's state lists an open order (`owedStates`), with no ask again.
    // With no end since the result, its wake the queue gave up on (an offline machine's TTL) is as taken: no turn will.
    if (asked !== null || waiting) continue;
    if (row.partial && (await tx`select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
      and type in ${tx(RUN_ENDS)} and seq > ${through} limit 1`).length > 0) continue;
    if (!row.partial && newest === undefined && (await tx`select 1 from events where type = 'write.expired' and machine_id = ${thread.machineId}
      and thread_id = ${thread.threadId} and created_ms >= ${Number(raised)} and data #>> '{data,clientRequestId}' like 'fleetd-wake:%'
      limit 1`).length === 0) continue;
    if (await agentsLive(tx, r, w, clock.now())) continue;
    // Never before its close, so a close by no lead turn (the person's) doesn't give it back again.
    await tx`update lead_owed set asked_seq = ${Math.max(Number(newest ?? 0), closedAt ?? 0)} where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${w}`;
    await wakeLead(tx, clock, r, { kind: "line", line: OWED_LINE, workstreamId: w, text: owedLine(w, title, closedAt !== undefined, told), fold: `owed:${w}` });
  }
}

/** The person's one notice that closed order `w`'s answer didn't come: a line in the chat itself, kept with its
 * messages (an activity's notice gives way to the next reply), by fleetd, never sent to the lead as input. Once per
 * result (`source`). */
async function undelivered(tx: Tx, clock: Clock, r: ProjectRef, w: string, title: string, ended: string): Promise<void> {
  await add(tx, clock, r, { author: "agent", by: "fleetd", text: undeliveredLine(w, title, Date.parse(ended)), source: `owed:${w}:${ended}` });
}

/** The runs completed by end `end` of the lead's session as the settle rule reads them: each by its own id, its own
 * reply, when it began, and what its input was bound to (./requester.ts), with the log's window around it (`turnOf`).
 * Runs that went back to back with one end logged for them all are each judged, each window ending at the next start. */
async function runTurns(tx: Tx, r: ProjectRef, thread: ThreadRef, end: RunEnd, texts: ThreadMessage[] | undefined, status: Map<string, string>): Promise<OwedTurn[]> {
  const [before] = await tx<{ seq: string }[]>`select seq from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and type in ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited') and seq < ${end.seq} order by seq desc limit 1`;
  const starts = await tx<{ seq: string; ms: string; run: string | null }[]>`select seq, created_ms as ms, data #>> '{data,runId}' as run from events
    where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and type = 'thread.started'
      and seq > ${before?.seq ?? 0} and seq < ${end.seq} order by seq`;
  // One start logged, of a run other than the end's (a machine back from away logged the next run's end only): both
  // are judged, the logged one by its own start and reply, the end's with no start and no close.
  const other = starts.length === 1 && starts[0]!.run !== null && end.run !== null && starts[0]!.run !== end.run;
  const spans: RunSpan[] = starts.length > 1 || other
    ? starts.map((s, i) => ({ ...(s.run === null ? {} : { run: s.run }), beganMs: Number(s.ms), untilMs: i + 1 < starts.length ? Number(starts[i + 1]!.ms) : Number(end.ms) }))
    : [{
        ...(end.run === null ? {} : { run: end.run }),
        ...(starts[0] && (starts[0].run === end.run || end.run === null) ? { beganMs: Number(starts[0].ms) } : {}),
        // Its own start and its own end logged, no other run's between: every close between them is its own.
        ...(starts.length === 1 && end.run !== null && starts[0]!.run === end.run ? { startSeq: Number(starts[0]!.seq) } : {}),
        untilMs: Number(end.ms),
      }];
  if (other) spans.push({ run: end.run!, untilMs: Number(end.ms), foreign: true });
  const started = new Set(starts.flatMap((s) => s.run ?? []));
  // Every run's window reaches back to the end logged before the group, never past it: a run that isn't the last ends
  // at the next start, where the newest end is the group's own floor.
  const { floor } = await runWindow(tx, r, thread.threadId, Number(end.ms));
  // A run that didn't complete: the group's last, by its end; any, by the session's runs (one a takeover superseded,
  // its start logged, its end not).
  const cut = (span: RunSpan) => (span === spans.at(-1) && end.type !== "thread.completed") || (span.run !== undefined && (status.get(span.run) ?? "completed") !== "completed");
  const failed = (span: RunSpan) =>
    (span === spans.at(-1) && (end.type === "thread.failed" || end.type === "thread.usage_limited")) || (span.run !== undefined && status.get(span.run) === "failed");
  const out: OwedTurn[] = [];
  for (const span of spans) {
    if (span.run === undefined) {
      out.push(await turnOf(tx, r, thread, span, floor, started, { replied: false, cut: cut(span), failed: failed(span) }));
      continue;
    }
    const [input] = await tx<{ input: string }[]>`select input from lead_run_inputs where machine_id = ${r.machineId}
      and project_id = ${r.projectId} and thread_machine = ${thread.machineId} and thread_id = ${thread.threadId} and run_id = ${span.run}`;
    const took = input ? (JSON.parse(input.input) as { kind: string; workstreamId?: string; continuations?: string[] }) : undefined;
    const boundTo = took === undefined ? undefined : took.kind === "order" && took.workstreamId !== undefined ? took.workstreamId : null;
    const turn = await turnOf(tx, r, thread, span, floor, started, {
      replied: await publishedBy(tx, r, thread.threadId, span.run, texts),
      cut: cut(span),
      failed: failed(span),
      // A run bound to anything but one order alone (a person's message too) is never that order's.
      ...(boundTo === undefined ? {} : { boundTo }),
    });
    // The logged run of a reconnect's pair: the end's run, its start unlogged, went inside its window too, so a close
    // there answers by closing only when this run's input named that order (its result or ask, alone or with others),
    // never a chat's. Every close still counts against its reply answering any other order.
    if (other && !span.foreign) {
      const named = took?.kind === "order" ? [took.workstreamId] : took?.kind === "background" ? (took.continuations ?? []) : [];
      turn.credited = turn.closed.filter((w) => named.includes(w));
    }
    out.push(turn);
  }
  return out;
}

/** The SQL condition that an agent of order `w` (`t`, a task row) is live: not ended, or done and still watching a
 * Monitor of its own (its thread's `watchingUntil`, as ../tasks/still_up.ts reads it). Reviews aside. */
const live = (tx: Tx, nowMs: number) => tx`t.data ->> 'kind' is distinct from 'review' and (t.state <> all(${tx.array(ENDED, "text")})
  or (t.state = 'done' and exists (select 1 from threads th where th.machine_id = t.data #>> '{threadRef,machineId}'
    and th.thread_id = t.thread_id and th.data ->> 'watchingUntil' > ${new Date(nowMs).toISOString()})))`;

/** Whether an agent of order `w` is live again: the answer waits for the order's work to end. */
async function agentsLive(tx: Tx, r: ProjectRef, w: string, nowMs: number): Promise<boolean> {
  return (await tx`select 1 from tasks t where t.workstream_id = ${w} and t.machine_id = ${r.machineId}
    and t.project_id = ${r.projectId} and ${live(tx, nowMs)} limit 1`).length > 0;
}

/** The ask for order `workstreamId`'s answer as it may still go to its lead, worded for the order as it is now: owed,
 * the order not stopped, and none of its agents live again; `alone`, a closed order's, goes only in a wake of its own
 * (`askAlone`). Undefined when it may not go. */
export async function owedAsk(tx: Tx, clock: Clock, r: ProjectRef, workstreamId: string): Promise<{ text: string; alone: boolean } | undefined> {
  const [row] = await tx<{ state: string; title: string | null }[]>`select w.state, w.data ->> 'title' as title from lead_owed o
    join workstreams w on w.machine_id = o.machine_id and w.project_id = o.project_id and w.n = ${numberOf("W", workstreamId) ?? 0}
    where o.machine_id = ${r.machineId} and o.project_id = ${r.projectId} and o.workstream_id = ${workstreamId} and w.state <> 'stopped'`;
  if (!row || (await agentsLive(tx, r, workstreamId, clock.now()))) return undefined;
  const alone = askAlone(row.state);
  const told = await toldOf(tx, r, workstreamId);
  // Closed after a reply that may have given it: the close confirms it (`owedCheck` lets it go).
  if (alone && told) return undefined;
  return { text: owedLine(workstreamId, row.title ?? workstreamId, alone, told), alone };
}

/** Whether a closed order's ask is the lead's turn now: its wake went alone (`askSent`), and no run of the session has
 * ended since. Routine news waits for that turn's end (./lead_wakes.ts `flush`), so the run takes nothing but the ask
 * and a person's messages, which never wait: its reply is the ask's answer. */
export async function askGoing(tx: Tx, r: ProjectRef, thread: ThreadRef): Promise<boolean> {
  return (await tx`select 1 from lead_owed o join workstreams w on w.machine_id = o.machine_id and w.project_id = o.project_id
      and 'W' || w.n = o.workstream_id
    where o.machine_id = ${r.machineId} and o.project_id = ${r.projectId} and o.ask_request is not null and o.asked_seq is not null
      and w.state <> 'open' and not exists (select 1 from events e where e.machine_id = ${thread.machineId}
        and e.thread_id = ${thread.threadId} and e.type in ${tx(RUN_ENDS)} and e.seq > o.asked_seq)
    limit 1`).length > 0;
}

/** An ask for order `workstreamId` that didn't go is given back: the next check asks again, when it may. */
export async function askBack(tx: Tx, r: ProjectRef, workstreamId: string): Promise<void> {
  await tx`update lead_owed set asked_seq = null, ask_request = null where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and workstream_id = ${workstreamId}`;
}

/** The wake `request` carried the asks for `workstreamIds`: an ask whose wake expires undelivered is given back. */
export async function askSent(tx: Tx, r: ProjectRef, thread: ThreadRef, workstreamIds: string[], request: string): Promise<void> {
  if (workstreamIds.length === 0) return;
  // Spent, and dated to the send: only a turn that ends after it can be the one that took it. One given back by a wake
  // held meanwhile, still in the queue, is spent as it goes.
  await tx`update lead_owed set ask_request = ${request}, asked_seq = greatest(coalesce(asked_seq, 0), (select coalesce(max(seq), 0)
      from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and type in ${tx(RUN_ENDS)}))
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id in ${tx(workstreamIds)}`;
}

/** The lead state's lines for the project's open research orders still owed after their ask, oldest first; none while
 * an agent of the order is live again. A closed order can't be answered by closing it: it is asked for alone instead. */
export async function owedStates(tx: Tx, r: ProjectRef, nowMs: number): Promise<string[]> {
  const rows = await tx<{ w: string; at: string }[]>`select o.workstream_id as w, o.ended_at as at from lead_owed o
    join workstreams w on w.machine_id = o.machine_id and w.project_id = o.project_id and 'W' || w.n = o.workstream_id
    where o.machine_id = ${r.machineId} and o.project_id = ${r.projectId} and o.asked_seq is not null and w.state = 'open'
      and not exists (select 1 from tasks t where t.workstream_id = o.workstream_id and t.machine_id = o.machine_id
        and t.project_id = o.project_id and ${live(tx, nowMs)})
    order by o.ended_at, o.workstream_id`;
  return rows.map((o) => owedStateLine(o.w, Date.parse(o.at)));
}
