// What actually entered a lead turn. These rows come from the sender, not the lead call, wake text, the chat's
// delivery badge or the order a reply is routed to. A queued send has its own id but is not in the turn yet.
import { ORDER_LINES } from "fleetd/hub/leads/owed_rules";
import type { ChatMessage, ModelChip, PersonRef, ProjectRef, Task, ThreadRef, Workstream } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { companyOf } from "fleetd/shared/ai_models";
import type { PcTurnContext, PcTurnInput, PcTurnMessage, PcTurnOrder } from "fleetd/shared/personal_computer";
import type { RunInfo } from "fleetd/shared/sessions";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { CallRuns, Service, Tx } from "../area.ts";
import { numberOf } from "../auth.ts";
import { INCIDENT_LINE } from "../orders/incident.ts";
import { computerRuns, computerSessions } from "../plugs.ts";
import { builtFrom } from "../plugs/frame.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import type { Trigger } from "./lead_wakes.ts";

export type Origin =
  | { kind: "chat"; messageIds: string[]; carried?: string[]; later?: ChatMessage[][] }
  | { kind: "steer"; personId: string }
  | { kind: "scheduled"; personId: string | null }
  | { kind: "order"; workstreamId: string }
  | { kind: "background"; payerOrder?: string; continuations?: string[]; changes?: string[]; funding?: (string | null)[]; hello?: true }
  // `sent`: the message a model switch sent what it carried with (./start.ts): the lead may answer it by name
  // (./reply.ts), and the run speaks for its sender no more than for anyone.
  | { kind: "unknown"; asked?: readonly string[]; sent?: readonly string[]; later?: ChatMessage[][]; continuations?: string[] };
const unknown: Origin = { kind: "unknown" };

/** A start can carry several unanswered messages. Every one must agree, including those without a person. */
export function chatOrigin(r: ProjectRef, messages: ChatMessage[]): Origin {
  if (!messages.length || messages.some((m) => m.projectRef?.machineId !== r.machineId || m.projectRef.projectId !== r.projectId || m.history !== undefined)) return unknown;
  return { kind: "chat", messageIds: messages.map((m) => m.messageId) };
}

/** A trigger that carries on its own order's work: an intent, its task's news, its research's ask (./owed_rules.ts), or
 * its incident's stall (orders/incident.ts). */
const continues = (t: Trigger) => t.kind === "intent" || ORDER_LINES.has(t.line) || t.line === INCIDENT_LINE;

export function wakeOrigin(triggers: Trigger[], asked?: readonly string[]): Origin {
  const order = triggers[0]?.workstreamId;
  if (order && triggers.every((t) => t.workstreamId === order && continues(t))) {
    return { kind: "order", workstreamId: order };
  }
  // Coalescing never confers consent. Each actionable input can still continue its own work.
  const payerOrder = triggers.find(t => t.reviewLimit && t.workstreamId)?.workstreamId;
  const continuations = new Set(triggers.flatMap((t) => t.workstreamId && !t.reviewLimit && (continues(t) || (t.kind === "line" && ["train", "human"].includes(t.line))) ? [t.workstreamId] : []));
  if (triggers.some((t) => t.kind === "line" && (t.line === "unanswered" || t.line === "cut_off"))) return { kind: "unknown", ...(asked?.length ? { asked } : {}), ...(continuations.size ? { continuations: [...continuations] } : {}) };
  // A train line about one change can continue that change's own review and writer, as it is stored, and nothing else.
  const changes = new Set(triggers.flatMap((t) => t.kind === "line" && t.line === "train" && t.changeId ? [t.changeId] : []));
  const people = triggers.flatMap((trigger) => trigger.kind === "line" && trigger.line === "human" ? trigger.funding ?? [null] : []);
  return { kind: "background", ...(payerOrder ? { payerOrder } : {}), ...(continuations.size ? { continuations: [...continuations], funding: [...new Set(people)] } : {}), ...(changes.size ? { changes: [...changes] } : {}) };
}

/**
 * Binds run `runId` to `origin`, who the run speaks for. `entered`: the chat messages that went into the run with its
 * text (a launch's first prompt), kept beside the origin whatever it is (./mirror.ts reads which turn a message was
 * in): which messages entered a run is no permission to act on them, and an `unknown` origin keeps them all the same.
 * `asked`: the message an unanswered ask is about (./unanswered.ts), kept the same way, for whether a failed turn held
 * it (`failedTurnFor`); it names no turn a reply was in and no one the run speaks for.
 */
export async function bindRun(tx: Tx, r: ProjectRef, thread: ThreadRef, runId: string, origin: Origin, entered?: readonly string[], asked?: readonly string[], cut?: number, launchIntents?: string[]): Promise<void> {
  await tx`delete from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId} and recorded_at < now() - interval '30 days'`;
  // A chat origin's own messages are those that entered: kept once. An origin read back from another run's record
  // brings none of that run's, nor what that run asked about or failed with.
  const { entered: _, asked: _asked, later: _later, failedIn: _failed, ...bare } = origin as Origin & { entered?: unknown; asked?: unknown; later?: unknown; failedIn?: unknown };
  const input = { ...(entered?.length && bare.kind !== "chat" ? { ...bare, entered } : bare), ...(asked?.length ? { asked } : {}) };
  // Retried deliveries never replace one principal with another, even on an id collision.
  const { version } = builtFrom();
  const build = cut !== undefined && /^[0-9a-f]{40}$/.test(version) ? version : null;
  await tx`insert into lead_run_inputs (machine_id, project_id, thread_machine, thread_id, run_id, input, recovery_cut_seq, recovery_binding_build, launch_intents)
    values (${r.machineId}, ${r.projectId}, ${thread.machineId}, ${thread.threadId}, ${runId}, ${JSON.stringify(input)}, ${cut ?? null}, ${build}, ${launchIntents ? tx.array(launchIntents, "text") : null})
    on conflict (team_id, machine_id, project_id, thread_machine, thread_id, run_id) do update set input = '{"kind":"unknown"}', recovery_cut_seq = null, recovery_binding_build = null, launch_intents = null
    where lead_run_inputs.input <> excluded.input`;
}

export const bindSend = (tx: Tx, r: ProjectRef, thread: ThreadRef, request: string, origin: Origin, asked?: readonly string[], cut?: number) =>
  bindRun(tx, r, thread, sendRunId(thread, request), origin, undefined, asked, cut);

/** A moved lead runs on its thread's machine. The hosted rows alone say there whether a turn runs and which: the
 * machine stream's copy is written behind them, so at a turn's first call it may still say it is starting, and a new
 * session may have none.
 * Older linked nodes can prove only their first run from a summary alone. */
export async function active(tx: Tx, r: ProjectRef, threadId: string, via?: string) {
  const [row] = await tx<{ machine: string; model: string | null; link: string | null; ids: unknown; active: string | null; prior: Edge[] | null; stopped: string[] | null; complete: boolean; first: boolean; latest: string | null }[]>`
    select o.machine, m.link_id as link, coalesce(h.summary ->> 'model', t.data ->> 'model') as model,
      t.tracked @> '{"turnInputsComplete":true}' as complete, t.tracked @> '{"legacyFirstRun":true}' as first,
      t.tracked ->> 'legacyLatestRunId' as latest,
      case when o.machine = ${RUNNER_ID} then runs.ids else t.tracked -> 'turnRunIds' end as ids, runs.prior, runs.stopped,
      case when h.session_id is not null then h.summary ->> 'activeRunId' else t.tracked ->> 'activeRunId' end as active
    from leads l cross join lateral (select coalesce(l.thread_machine, l.machine_id) as machine) o
    left join threads t on t.machine_id = o.machine and t.thread_id = l.thread_id
    left join machine_links m on m.machine_id = o.machine
    left join ${computerSessions(tx)} h on o.machine = ${RUNNER_ID} and h.session_id = l.thread_id
    left join lateral (
      select jsonb_agg(run_id order by run_id) filter (where info ->> 'status' in ('running', 'waiting')) as ids,
        jsonb_agg(jsonb_build_object('id', run_id, 'supersededBy', info ->> 'supersededBy')) filter (where info ? 'supersededBy') as prior,
        jsonb_agg(run_id) filter (where stopped_previous) as stopped
      from ${computerRuns(tx)} r where session_id = h.session_id
    ) runs on true
    where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId} and l.thread_id = ${threadId}
      and (${via ?? null}::text is null or o.machine = ${via ?? null})
      and (h.session_id is not null or (m.connection_id is not null and m.live_link = m.link_id and m.caught_up is not null
        and not coalesce((t.data ->> 'stale')::boolean, false) and t.data ->> 'status' in ('running', 'waiting') and t.tracked ->> 'activeRunStarting' = 'false'))`;
  if (!row?.active || !Array.isArray(row.ids) || !row.ids.every((id) => typeof id === "string" && id)) return undefined;
  const hosted = row.machine === RUNNER_ID;
  const follow = !hosted && !row.complete && !row.first;
  if (follow && (!row.latest || !row.model)) return undefined;
  const ids = follow && !row.ids.length ? [row.active] : row.ids as string[];
  if (!ids.includes(row.active) || new Set(ids).size !== ids.length) return undefined;
  const combined = companyOf(row.model ?? "") !== "claude";
  const prior = hosted && combined ? predecessors(ids, row.prior ?? [], new Set(row.stopped ?? [])) : [];
  return { machine: row.machine, link: row.link, ids, run: row.active, combined, prior, latest: follow ? row.latest : undefined };
}

// A provider may consume several boundary inputs together, ending each run as superseded by the next. Walk only
// explicit links to a running input, never other history or ordinals. The set also bounds malformed cycles.
type Edge = Pick<RunInfo, "id" | "supersededBy"> & { supersededByStop?: true };
export function predecessors(ids: string[], runs: Edge[], stopped: Set<string>): string[] {
  const previous = new Map<string, string[]>();
  for (const { id, supersededBy, supersededByStop } of runs) {
    // A verified stop starts a separate prompt. A requested mode alone is not evidence that it took effect.
    if (!supersededBy || supersededByStop || stopped.has(supersededBy)) continue;
    const group = previous.get(supersededBy) ?? [];
    group.push(id);
    previous.set(supersededBy, group);
  }
  const all = new Set(ids);
  for (const id of all) for (const prior of previous.get(id) ?? []) all.add(prior);
  return [...all].slice(ids.length).sort();
}

// A call can wait between dispatch and its write. Bind it to the same turn at both ends, never the next requester.
const dispatched = Symbol("lead turn");
type Turn = NonNullable<Awaited<ReturnType<typeof active>>>;
type Progress = Exclude<CallRuns, string[]>;
type Binding = { turn: Turn; followed?: { current: string[]; prior: string[] } } | null;
// What `fromMail` judges the call by, when it isn't bound above: other checks stay as strict or as open as they are.
const mailJudged = Symbol("lead turn, for a mail's work");
// What the link named as a call came that could be bound to no turn: a turn read at its write is the call's only on
// that link and, where runs were named, with those runs.
const named = Symbol("what the link named");
type Caller = LeadCaller & { [dispatched]?: Binding; [mailJudged]?: Binding; [named]?: { link: string; runs: string[] } };
export function dispatchedRuns(caller: Caller): string[] {
  const binding = caller[dispatched];
  if (!binding) return [];
  const { current, prior } = binding.followed ?? { current: binding.turn.ids, prior: binding.turn.prior };
  return [...current, ...prior];
}
/** What the link said as the call came: `runs` (executor `runsAtCall`), and `turn`, for a mail's work (`turnAtCall`). */
export type Receipt = { link: number; runs?: CallRuns; turn?: string[] };

export async function progressBinding(tx: Tx, thread: ThreadRef, link: number, run: string, expected?: { project: ProjectRef; updatedAt: string }) {
  const rows = await tx<{ machine_id: string; project_id: string; workstream: string | null; binding: string; last_progress_at: string; epoch: string | null }[]>`
    select l.machine_id, l.project_id, 'W' || w.n as workstream, t.last_progress_at, t.tracked ->> 'progressEpoch' as epoch,
      jsonb_build_array(l.machine_id, l.project_id, l.session_generation, t.machine_id, t.thread_id, t.project_id,
        m.connection_id, m.link_id, m.caught_up, t.tracked, t.data -> 'model', t.data -> 'status',
        i.run_id, i.input, i.stopped_previous, i.xmin, p.person_id)::text as binding
    from machine_links m join threads t on t.machine_id = m.machine_id
    join leads l on coalesce(l.thread_machine, l.machine_id) = t.machine_id and l.thread_id = t.thread_id
    join lead_run_inputs i on i.machine_id = l.machine_id and i.project_id = l.project_id
      and i.thread_machine = t.machine_id and i.thread_id = t.thread_id and i.run_id = ${run}
    join workstreams w on w.machine_id = l.machine_id and w.project_id = l.project_id and 'W' || w.n = case
      when i.input::jsonb ->> 'kind' = 'order' then i.input::jsonb ->> 'workstreamId'
      when i.input::jsonb ->> 'kind' = 'background' and i.input::jsonb -> 'funding' = '[]'
        and i.input::jsonb -> 'continuations' = jsonb_build_array(i.input::jsonb #>> '{continuations,0}') then i.input::jsonb #>> '{continuations,0}' end
    join people p on p.person_id = w.data #>> '{startedBy,personId}' and p.removed_ms is null
    where t.machine_id = ${thread.machineId} and t.thread_id = ${thread.threadId}
      and not exists (select 1 from leads other where coalesce(other.thread_machine, other.machine_id) = t.machine_id
        and other.thread_id = t.thread_id and (other.machine_id, other.project_id) <> (l.machine_id, l.project_id))
      and m.link_id = ${link} and m.live_link = m.link_id and m.connection_id is not null and m.caught_up is not null
      and t.data ->> 'status' in ('running', 'waiting') and t.data @> '{"stale":false}'
      and t.tracked @> '{"activeRunStarting":false,"turnInputsComplete":true}' and t.tracked ->> 'activeRunId' = ${run}
      and t.tracked -> 'turnRunIds' = ${[run]}::jsonb
    `;
  const row = rows[0];
  if (!row?.epoch || rows.length !== 1) return;
  if (expected && (row.machine_id !== expected.project.machineId || row.project_id !== expected.project.projectId || row.last_progress_at < expected.updatedAt)) return;
  return { order: row.workstream, epoch: row.epoch, binding: new Bun.CryptoHasher("sha256").update(row.binding).digest("hex") };
}

async function matchesProgress(tx: Tx, caller: Caller, link: number, progress: Progress) {
  if (!caller.threadId || !caller.via || caller.via === RUNNER_ID) return false;
  const thread = { machineId: caller.via, threadId: caller.threadId };
  const current = await progressBinding(tx, thread, link, progress.run, { project: caller.projectRef, updatedAt: progress.updatedAt });
  return current?.binding === progress.binding && current.order === progress.order;
}

/** Keeps what the link named as the call came, for a call that is bound to no turn. */
export function nameCall(caller: Caller, received?: Receipt): void {
  if (received) caller[named] = { link: String(received.link), runs: Array.isArray(received.runs) ? received.runs : received.runs ? [received.runs.run] : [] };
}

export async function bindCall(tx: Tx, caller: Caller, received?: Receipt, op?: string): Promise<void> {
  if (caller.agent.kind !== "lead" || !caller.threadId) return;
  const turn = await active(tx, caller.projectRef, caller.threadId, caller.via);
  nameCall(caller, received);
  if (received?.runs && !Array.isArray(received.runs)) {
    const progress = received.runs;
    caller[dispatched] = op === "task_message" && turn?.link === String(received.link) && turn.ids.length === 1 && turn.run === progress.run &&
      await matchesProgress(tx, caller, received.link, progress) ? { turn } : null;
    return;
  }
  const stale = received && (turn?.link !== String(received.link) || (received.runs && JSON.stringify(received.runs) !== JSON.stringify(turn.ids)));
  caller[dispatched] = !turn || stale ? null : { turn };
}

/** Binds a call to the turn it was made in for `fromMail` alone. */
export async function bindMail(tx: Tx, caller: Caller, received?: Receipt): Promise<void> {
  if (caller.agent.kind !== "lead" || !caller.threadId) return;
  if (caller[dispatched]) return void (caller[mailJudged] = caller[dispatched]);
  const turn = await active(tx, caller.projectRef, caller.threadId, caller.via);
  const stale = received && (turn?.link !== String(received.link) || JSON.stringify(received.turn ?? []) !== JSON.stringify(turn.ids));
  caller[mailJudged] = !turn || stale ? null : { turn };
}

/** A linked runner's full run records live in its followed view, not its summary. Read outside transactions.
 * Missing or stale snapshots cannot establish a sole sender. No new read for hosted or complete summaries. */
export async function bindLinkedInputs(service: Service, team: string, caller: Caller): Promise<void> {
  const binding = caller[dispatched] ?? caller[mailJudged];
  if (!binding?.turn.latest || !caller.threadId) return;
  const { machine, ids, run: active, latest, combined } = binding.turn;
  try {
    const { executors } = await import("../tasks/executor/index.ts");
    const runs: (RunInfo & { carriedRunIds?: string[] | null })[] = await executors(service).views.runs(team, { machineId: machine, threadId: caller.threadId });
    runs.sort((left, right) => left.ordinal - right.ordinal);
    if (!runs.some((run) => run.id === latest) || runs.some((run, index) => run.ordinal !== index + 1)) return;
    const running = runs.filter((r) => r.status === "running" || r.status === "waiting");
    if (!running.some((run) => run.id === active)) return;
    const stopped = combined ? await service.db.transaction(team, (tx) => tx<{ run_id: string }[]>`select run_id from steers
      where machine_id = ${machine} and thread_id = ${caller.threadId!} and mode = 'now' and data ->> 'how' = 'stopped'
      union select run_id from lead_run_inputs where thread_machine = ${machine} and thread_id = ${caller.threadId!} and stopped_previous`) : [];
    const current = running.map((run) => run.id);
    const included = new Set(current);
    if (combined) for (const id of predecessors(current, runs, new Set(stopped.map((receipt) => receipt.run_id)))) included.add(id);
    const contributing = runs.filter((run) => included.has(run.id));
    const legacy = contributing.find((run) => run.carriedRunIds === undefined);
    if (legacy) {
      let start = Math.max(0, legacy.ordinal - 2);
      while (start > 0 && runs[start]!.status === "interrupted" && !runs[start]!.startedAt) start--;
      const nearby = runs.slice(start).filter(run => !included.has(run.id));
      if (nearby.some(run => run.failure?.class === "sandbox" || (!run.startedAt && run.status === "failed"))) return;
      const interrupted = nearby.filter(run => !run.startedAt && run.status === "interrupted").map(run => run.id);
      if (interrupted.length) {
        const withdrawn = await service.db.transaction(team, tx => tx<{ run_id: string }[]>`select run_id from steers
          where machine_id = ${machine} and thread_id = ${caller.threadId!} and run_id = any(${tx.array(interrupted, "text")})
          group by run_id having bool_and(stage = 'withdrawn')`);
        if (withdrawn.length !== interrupted.length) return;
      }
    }
    for (const run of contributing) {
      if (run.carriedRunIds === null) return;
      for (const id of run.carriedRunIds ?? []) included.add(id);
    }
    if (!ids.every((id) => included.has(id))) return;
    binding.followed = { current, prior: [...included].filter((id) => !ids.includes(id)) };
  } catch {
    // The request remains unverified until the session can be read again.
  }
}

/** The linked node answered that this run's "now" send stopped the turn under way (a chat's stop and send, or a
 * steer's). It marks only an input already bound to that run, and never binds or changes who sent it. */
export async function recordLinkedStop(tx: Tx, thread: ThreadRef, runId: string): Promise<void> {
  if (thread.machineId === RUNNER_ID) return;
  await tx`update lead_run_inputs set stopped_previous = true where thread_machine = ${thread.machineId} and thread_id = ${thread.threadId} and run_id = ${runId}`;
}

export type Requester = { person?: PersonRef; relayed?: PersonRef; messages?: ChatMessage[]; order?: string; continuations?: string[]; background?: boolean };

/** The send that gives a joined message its person's own turn (./own_turn.ts). */
export const ownRequestId = (messageId: string): string => `own:${messageId}`;

type Entered = { run_id: string; origin: Origin };

/** What entered the turn a call was made in, and which of it is current; undefined when that can't be proven whole. */
async function entered(tx: Tx, caller: Caller, binding = caller[dispatched]): Promise<{ rows: Entered[]; currentIds: string[] } | undefined> {
  const { projectRef: r, threadId } = caller;
  if (caller.agent.kind !== "lead" || !threadId) return;
  // A session hosted on another machine calls through that one (./calls.ts `attribute`).
  const turn = await active(tx, r, threadId, binding?.turn.machine ?? caller.via);
  if (!turn || binding === null || (binding && JSON.stringify(binding.turn) !== JSON.stringify(turn))) return;
  const prior = turn.latest ? binding?.followed?.prior : turn.prior;
  if (!prior) return;
  const runIds = [...turn.ids, ...prior];
  const currentIds = turn.machine === RUNNER_ID ? turn.ids : binding?.followed?.current ?? [turn.run];
  const rows = await tx<Entered[]>`select run_id, input::jsonb as origin from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and thread_machine = ${turn.machine} and thread_id = ${threadId} and run_id = any(${tx.array(runIds, "text")})`;
  return rows.length === runIds.length ? { rows, currentIds } : undefined;
}

export async function requester(tx: Tx, caller: Caller): Promise<Requester> {
  const turn = await entered(tx, caller);
  return turn ? actsFor(tx, caller.projectRef, turn.rows, turn.currentIds) : {};
}

/** How long after an order a mail started has ended a turn that can't be read may still be about it. */
const MAIL_RECENT = "1 hour";

/**
 * Whether the call is of work a new mail started (src/automations/mail.ts): an agent's on such an order, or a lead's
 * in a turn that any such order entered. Nothing goes out from it, whatever else is in the turn and however the bot
 * asks. A turn that can't be read counts as one while such an order is open or has just ended.
 */
export async function fromMail(tx: Tx, caller: Caller): Promise<boolean> {
  const { projectRef: r, agent } = caller;
  const [any] = await tx`select 1 from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId} and from_mail limit 1`;
  if (!any) return false;
  if (agent.kind === "task") {
    const rows = await tx`select 1 from tasks t join workstreams w on t.workstream_id = 'W' || w.n where t.n = ${numberOf("T", agent.taskId) ?? 0} and w.from_mail`;
    return rows.length > 0;
  }
  if (agent.kind !== "lead") return false;
  const turn = await entered(tx, caller, caller[mailJudged]);
  const orders = new Set<string>();
  const changes = new Set<string>();
  let read = turn !== undefined;
  for (const { origin } of turn?.rows ?? []) {
    if (origin.kind === "order") orders.add(origin.workstreamId);
    else if (origin.kind === "background") {
      const named = [...(origin.continuations ?? []), ...(origin.payerOrder ? [origin.payerOrder] : [])];
      for (const id of named) orders.add(id);
      for (const id of origin.changes ?? []) changes.add(id);
      if (!named.length && !origin.changes?.length) read = false;
    } else if (origin.kind === "unknown") read = false;
  }
  const [found] = await tx<{ mail: boolean }[]>`select exists (select 1 from workstreams w where w.machine_id = ${r.machineId} and w.project_id = ${r.projectId} and w.from_mail
      and ('W' || w.n = any(${tx.array([...orders], "text")})
        or 'W' || w.n in (select workstream_id from changes where 'C' || n = any(${tx.array([...changes], "text")}))
        or (${!read} and (w.state = 'open' or (w.data ->> 'updatedAt')::timestamptz > now() - ${MAIL_RECENT}::interval)))) as mail`;
  return found!.mail;
}

const routine = (origin: Origin) => origin.kind === "order" || origin.kind === "background";

/** The one person whose messages joined the background work the lead's turn began as, and those messages. The turn
 * itself acts for nobody (`requester`): ./own_turn.ts gives those messages a turn that does. */
export async function joinedPerson(tx: Tx, caller: Caller): Promise<{ person: PersonRef; messages: ChatMessage[] } | undefined> {
  const turn = await entered(tx, caller);
  const said = turn?.rows.filter(({ origin }) => !routine(origin)) ?? [];
  if (!said.length || said.length === turn!.rows.length || !said.every(({ origin }) => origin.kind === "chat")) return;
  // All of them: what a later message superseded in this turn is that person's word all the same.
  const { person, messages } = await actsFor(tx, caller.projectRef, said, said.map(({ run_id }) => run_id));
  return person && messages?.length ? { person, messages } : undefined;
}

/** Whom runs with these inputs act for together. */
async function actsFor(tx: Tx, r: ProjectRef, rows: Entered[], currentIds: string[]): Promise<Requester> {
  const inputs = rows.map((row) => row.origin);
  const first = inputs[0];
  if (!first) return {};
  if (first.kind === "order" && inputs.every((i) => i.kind === "order" && i.workstreamId === first.workstreamId)) {
    const [order] = await tx`select 1 from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and n = ${numberOf("W", first.workstreamId) ?? 0}`;
    return order ? { order: first.workstreamId } : {};
  }
  if (inputs.every(routine)) {
    // Only the current runs' continuations say which orders the turn is about.
    const current = rows.filter(({ run_id }) => currentIds.includes(run_id)).map(({ origin }) => origin);
    const continuations = current.flatMap((i) => i.kind === "order" ? [i.workstreamId] : i.kind === "background" ? i.continuations ?? [] : []);
    return { background: true, continuations: [...new Set(continuations)] };
  }
  if (!inputs.every((i) => i.kind === "steer" || (i.kind === "chat" && i.messageIds.length))) return {};
  const ids = new Set(inputs.flatMap((i) => i.kind === "chat" ? i.messageIds : []));
  const ns = [...ids].map((id) => /^m[1-9][0-9]{0,15}$/.test(id) ? Number(id.slice(1)) : 0);
  const messages = !ns.length ? [] : (await tx<{ data: ChatMessage }[]>`select data from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 0 and n = any(${tx.array(ns, "int8")}) order by seq`).map((row) => row.data);
  if (messages.length !== ids.size || messages.some((m) => !ids.has(m.messageId) || m.history !== undefined)) return {};
  if (inputs.every((i) => i.kind === "chat") && messages.every((m) => m.author === "agent")) return { background: true };
  const personId = first.kind === "steer" ? first.personId : messages[0]?.person?.personId;
  if (!personId || inputs.some((i) => i.kind === "steer" && i.personId !== personId)) return {};
  if (!messages.every((m) => m.author === "human" && m.person?.personId === personId)) return {};
  const [present] = await tx<{ name: string }[]>`select name from people where person_id = ${personId} and removed_ms is null`;
  if (!present) return {};
  const person = { personId, name: present.name };
  // Relayed text can use the sender's own account, but is not their word for permissions or memory.
  if (messages.some((m) => m.client === "share" || m.client === "shortcuts")) return { relayed: person };
  // Superseded inputs can veto a different requester. They are never additional words of approval.
  if (rows.every(({ run_id }) => currentIds.includes(run_id))) return { person, messages };
  const current = new Set(rows.flatMap(({ run_id, origin }) => currentIds.includes(run_id) && origin.kind === "chat" ? origin.messageIds : []));
  return { person, messages: messages.filter((m) => current.has(m.messageId)) };
}

/**
 * Builds the dispatch-bound `PcTurnContext` for `resolvePersonalComputerTurnOwner` inside the caller's transaction.
 * Re-verifies the active turn against the dispatched binding and loads only dispatch-bound inputs (`lead_run_inputs`),
 * never prompt text or model arguments.
 */
export async function personalComputerTurnContext(tx: Tx, caller: Caller, extraPeople: readonly string[] = []): Promise<PcTurnContext> {
  const deny = (): PcTurnContext => ({
    callerKind: caller.agent.kind,
    synchronized: false,
    inputs: [],
    isActiveMember: () => false,
  });
  const { projectRef: r, threadId } = caller;
  if (caller.agent.kind !== "lead" || !threadId) return deny();
  const turn = await active(tx, r, threadId, caller.via);
  const binding = caller[dispatched];
  if (!turn || binding === null || (binding && JSON.stringify(binding.turn) !== JSON.stringify(turn))) return deny();
  const prior = turn.latest ? binding?.followed?.prior : turn.prior;
  if (!prior) return deny();
  const runIds = [...turn.ids, ...prior];
  if (runIds.length === 0) return deny();

  const rows = await tx<{ run_id: string; origin: Origin }[]>`
    select run_id, input::jsonb as origin from lead_run_inputs
    where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and thread_machine = ${turn.machine} and thread_id = ${threadId}
      and run_id = any(${tx.array(runIds, "text")})`;
  if (rows.length !== runIds.length) return deny();

  const chatIds = new Set<string>();
  const workstreamIds = new Set<string>();
  for (const { origin } of rows) {
    if (origin.kind === "chat") {
      for (const id of origin.messageIds) chatIds.add(id);
    } else if (origin.kind === "order") {
      workstreamIds.add(origin.workstreamId);
    } else if (origin.kind === "background") {
      for (const id of origin.continuations ?? []) workstreamIds.add(id);
      if (origin.payerOrder) workstreamIds.add(origin.payerOrder);
    }
  }

  const messagesById = new Map<string, { data: ChatMessage; unheld: boolean }>();
  if (chatIds.size > 0) {
    const ns = [...chatIds].map((id) => (/^m[1-9][0-9]{0,15}$/.test(id) ? Number(id.slice(1)) : 0));
    const msgRows = await tx<{ data: ChatMessage; unheld: boolean }[]>`
      select data, (held = 0) as unheld from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and n = any(${tx.array(ns, "int8")})`;
    for (const row of msgRows) messagesById.set(row.data.messageId, row);
  }

  const ordersById = new Map<string, PcTurnOrder>();
  if (workstreamIds.size > 0) {
    const ns = [...new Set([...workstreamIds].map((id) => numberOf("W", id)).filter((n): n is number => n !== undefined))];
    if (ns.length > 0) {
      const wsRows = await tx<{ n: string; machine_id: string; project_id: string; started_by: string | null }[]>`
        select n, machine_id, project_id, data #>> '{startedBy,personId}' as started_by
        from workstreams
        where n = any(${tx.array(ns, "int8")})`;
      for (const row of wsRows) {
        const workstreamId = `W${row.n}`;
        ordersById.set(workstreamId, {
          workstreamId,
          local: row.machine_id === r.machineId && row.project_id === r.projectId,
          startedByPersonId: row.started_by,
        });
      }
    }
  }
  const mapOrder = (workstreamId: string): PcTurnOrder =>
    ordersById.get(workstreamId) ?? { workstreamId, local: false, startedByPersonId: null };

  const inputs: PcTurnInput[] = [];
  const candidatePeople = new Set<string>(extraPeople);

  for (const { origin } of rows) {
    switch (origin.kind) {
      case "chat": {
        const messages: PcTurnMessage[] = origin.messageIds.map((id) => {
          const found = messagesById.get(id);
          if (
            !found ||
            !found.unheld ||
            found.data.history !== undefined ||
            found.data.turnStopped === true
          ) {
            return { author: "system", invalid: true };
          }
          if (found.data.client === "share" || found.data.client === "shortcuts") {
            return { author: found.data.author, relayed: true };
          }
          const m = found.data;
          const personId = m.person?.personId ?? null;
          if (personId) candidatePeople.add(personId);
          return {
            author: m.author,
            personId,
            fromBot: m.author === "agent" || m.lead !== undefined,
          };
        });
        inputs.push({ kind: "chat", messages });
        break;
      }
      case "steer":
        if (origin.personId) candidatePeople.add(origin.personId);
        inputs.push({ kind: "steer", personId: origin.personId });
        break;
      case "scheduled":
        if (origin.personId) candidatePeople.add(origin.personId);
        inputs.push({ kind: "wake", personId: origin.personId });
        break;
      case "order": {
        const order = mapOrder(origin.workstreamId);
        if (order.startedByPersonId) candidatePeople.add(order.startedByPersonId);
        inputs.push({ kind: "order", order });
        break;
      }
      case "background": {
        const ids = [...(origin.continuations ?? []), ...(origin.payerOrder ? [origin.payerOrder] : [])];
        const continuations = ids.map(mapOrder);
        for (const order of continuations) {
          if (order.startedByPersonId) candidatePeople.add(order.startedByPersonId);
        }
        inputs.push({ kind: "background", continuations });
        for (const personId of origin.funding ?? []) {
          if (personId) candidatePeople.add(personId);
          inputs.push({ kind: "steer", personId });
        }
        break;
      }
      case "unknown":
        inputs.push({ kind: "unknown" });
        break;
    }
  }

  const activePeople = new Set<string>();
  if (candidatePeople.size > 0) {
    const activeRows = await tx<{ person_id: string }[]>`
      select person_id from people
      where person_id = any(${tx.array([...candidatePeople], "text")}) and removed_ms is null`;
    for (const row of activeRows) activePeople.add(row.person_id);
  }

  return {
    callerKind: "lead",
    synchronized: true,
    inputs,
    isActiveMember: (personId) => activePeople.has(personId),
  };
}


/** Only these references travel to a deferred write. Neither text nor a previous permission verdict is retained.
 * They say which turn a notice belongs in and who asked (`personId`); they are no permission inside an order. */
export type OrderSource = { personId?: string; relayed?: true; order?: string; continuations?: string[] };

/** `about`: takes the orders of the background work these people's messages joined. */
export async function orderPeople(tx: Tx, caller?: Caller, opening = false, chips?: ModelChip[][], about: string[] = []): Promise<Set<string | null> | undefined> {
  if (caller?.agent.kind === "person") return new Set([null]);
  if (caller?.agent.kind !== "lead" || !caller.threadId) return;
  const { projectRef: project, threadId } = caller;
  const turn = caller[dispatched]?.turn ?? await active(tx, project, threadId, caller.via);
  if (!turn && !opening) throw new ToolError("failed", "The lead's turn can't be read right now, so this call did nothing.", "Make the call again if it is still wanted.");
  if (!turn) return;
  const said = caller[dispatched] ? undefined : caller[named];
  if (said && (said.link !== turn.link || (said.runs.length > 0 && (said.runs.length !== turn.ids.length || !said.runs.every(id => turn.ids.includes(id)))))) {
    if (opening) return;
    throw new ToolError("failed", "The lead's turn changed while this call waited, so it did nothing.", "Make the call again if it is still wanted.");
  }
  const prior = turn.latest ? caller[dispatched]?.followed?.prior : turn.prior;
  const runs = [...new Set([...turn.ids, ...prior ?? []])];
  const rows = await tx<(Entered & { launch_intents: string[] | null })[]>`select run_id, input::jsonb as origin, launch_intents from lead_run_inputs
    where machine_id = ${project.machineId} and project_id = ${project.projectId} and thread_machine = ${turn.machine}
      and thread_id = ${threadId} and run_id = any(${tx.array(runs, "text")})`;
  if (opening && (!runs.length || rows.length !== runs.length)) return;
  const senders = new Set<string | null>();
  const current = caller[dispatched]?.followed?.current ?? turn.ids;
  for (const { run_id, origin, launch_intents } of rows) {
    if (origin.kind === "steer" || origin.kind === "scheduled") senders.add(origin.personId);
    else if (origin.kind === "chat" || origin.kind === "unknown" && (!opening || origin.asked?.length)) {
      // An input that speaks for no one keeps the messages it brought: they count as in a turn of their own, beside
      // the orders its wake or its first prompt was about.
      const ids = origin.kind === "chat" ? origin.messageIds.filter(id => !origin.carried?.includes(id))
        : [...origin.asked ?? [], ...(!opening && (origin as { entered?: string[] }).entered || [])];
      if (origin.kind === "unknown") about.push(...origin.continuations ?? [], ...launch_intents ?? []);
      const messages = await tx<{ person: string | null; chips: ModelChip[] | null }[]>`select data #>> '{person,personId}' as person,
        case when ${!!chips} and not (data @> '{"turnStopped":true}') then coalesce(data -> 'chips', '[]'::jsonb) end as chips from chat_messages
        where machine_id = ${project.machineId} and project_id = ${project.projectId} and data ->> 'author' = 'human'
          and not (data ? 'history') and n = any(${tx.array(ids.map(id => Number(id.slice(1))), "int8")})`;
      for (const message of messages) {
        senders.add(message.person);
        if (chips && message.chips && current.includes(run_id)) chips.push(message.chips);
      }
    } else if (origin.kind === "order" || origin.kind === "background") {
      about.push(...(origin.kind === "order" ? [origin.workstreamId] : origin.continuations ?? []), ...(launch_intents ?? []));
    }
  }
  if (opening) senders.delete(null);
  return opening || senders.size ? senders : undefined;
}

/** Who directs an order's work. `but`: their messages joined background work on these orders, which goes on as its
 * own wakes do, whoever wrote. */
export type OrderSenders = string | string[] | null | { people: string[]; but: string[] };

export async function orderSender(tx: Tx, caller?: Caller): Promise<Exclude<OrderSenders, string | null> | undefined> {
  const but: string[] = [];
  const senders = await orderPeople(tx, caller, false, undefined, but);
  const people = senders && [...senders].filter(person => person !== null);
  return people && (but.length ? { people, but } : people);
}

type OrderTarget = ThreadRef | Task | { machineId: string; profile?: string };

/** An added endpoint's key (`@…:local`) is the workspace's, no person's account. */
const ofPerson = (key: string | undefined) => (key?.startsWith("@") ? undefined : key);

async function sharedAccount(tx: Tx, order: Workstream, target: OrderTarget) {
  if ("taskId" in target && target.threadRef) target = target.threadRef;
  if ("threadId" in target) {
    const [row] = await tx<{ account: string }[]>`select account from thread_accounts where machine_id = ${target.machineId} and thread_id = ${target.threadId}`;
    return ofPerson(row?.account);
  }
  return ofPerson(await (await import("../tasks/launch.ts")).sharedLaunchKey(tx, order, target));
}

export async function requireOrderAccount(tx: Tx, w: Workstream, direct?: OrderSenders, target?: OrderTarget): Promise<void> {
  if (direct && typeof direct === "object" && !Array.isArray(direct)) direct = direct.but.includes(w.workstreamId) ? undefined : direct.people;
  const people = Array.isArray(direct) ? direct : direct ? [direct] : [];
  const starter = w.startedBy?.personId;
  if (starter === undefined) {
    if (direct === undefined) return;
    const key = target && (await sharedAccount(tx, w, target))?.split(":").at(-1)?.split(".")[0];
    if (target && !key) return;
    if (key && key !== "hub" && !people.includes(key)) {
      const [person] = await tx<{ name: string }[]>`select name from people where person_id = ${key}`;
      const name = person?.name ?? "another person";
      throw new ToolError("forbidden", `${w.workstreamId} runs on ${name}'s own account, so only ${name} can give its agents work.`);
    }
    if (key && key !== "hub") return;
    const [barred] = await tx`select 1 from claude_settings where key = 'members_use_hub_api' and value = '0'
      and (${key === "hub"} or exists (select 1 from claude_accounts where account in ('hub','openai','gemini','xai')))
      and not exists (select 1 from people where person_id = any(${tx.array(people, "text")}) and removed_ms is null and role in ('admin','owner'))`;
    if (barred) throw new ToolError("forbidden", `${w.workstreamId} runs on the workspace key, so only an owner or admin can give its agents work.`);
    return;
  }
  const [active] = await tx`select 1 from people where person_id = ${starter} and removed_ms is null`;
  if (active) {
    if (direct !== undefined && !people.includes(starter)) throw new ToolError("forbidden", `${w.workstreamId} runs on ${w.startedBy!.name}'s account, so only ${w.startedBy!.name} can give its agents work.`);
    return;
  }
  throw new ToolError("forbidden", "This order's starter is no longer on this workspace, so nothing runs on their account.",
    "Tell an admin it waits; never move it to another account.");
}
