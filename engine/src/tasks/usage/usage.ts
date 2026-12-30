// The usage layer (the hub's hub/usage/service.ts). A lead or task thread that hits a usage
// limit is parked and sent one "continue" at its reset, leads first, then reviews, then writers. When one login fails
// the same way on two threads within 10 minutes (or its proxy has no account at all), a breaker pauses new turns
// there with one usage.breaker event, until the reset or usage_resume. A limit that names no reset, or whose reset a
// proxy named, is tried on one parked thread after 1, 2, 5, 10 and then every 15 minutes. The rules are the hub's own
// UsageState, imported; what drives it is written again here, because the hub's service runs in its one process:
//
// - UsageState in memory, rebuilt from the event log at start: the team's usage_state row (./state.ts). A team's
//   first op rebuilds it from the team's events as the hub's start does (`replay`).
// - The op lock (a promise chain) that runs the follower, the ticks and the resumes one at a time: the row's lock.
//   Two instances resuming one machine resume it once: the second finds nothing left parked.
// - The follower's cursor: the row's `cursor`. Every op first folds in the thread events after it (`pump`), as the
//   hub's `resume` and `status` drain first.
// - The follower, woken by each append: `limitHit` folds a limit in, in the executor's own transaction, so a pause
//   set through one instance holds the launches every other decides from then on; any other new event of a team
//   with something open is folded in at the team's notice (`follow`), so a turn that completes lifts what it proves
//   over, as the hub's does.
// - A timer at each reset and check (`schedule`): a `tasks.usage_tick` job due then, run under the jobs' lease on one
//   instance, which another takes over when its instance dies.
// - The lead's 10-minute bound: the `resumedBy` times the state keeps, read and written under the row's lock.
import type { HubEvent, LoginKind, UsageAccount, UsageBreaker, UsageStatus } from "fleetd/contracts";
import { accountFromKey } from "fleetd/hub/claude_accounts/setup";
import { MAX_DATA_BYTES } from "fleetd/hub/store/new_event";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { limitOfEvent } from "fleetd/hub/usage/classify";
import { loginKey, type MachineUsage, onCheck, type Owner, type ParkedThread, type Resumed, resumedEvent, resumedEvents, splitLogin, type ThreadKey, UsageState } from "fleetd/hub/usage/state";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, type NewEvent, numberOf, perInstance, type Run, type Service, type Tx } from "../../area.ts";
import { hiddenHere, NOTHING, seeingAll } from "../../hidden.ts";
import { outageWait } from "../../projects/outage.ts";
import { endpointKey } from "../../projects/connections.ts";
import { isAccountStop, ranOn } from "../../vault/account_stop.ts";
import { bySystem, viewing } from "../../viewer.ts";
import { sendRunId } from "../executor/run_id.ts";
import { FOLLOW, RETRY_SECONDS, retryDue } from "../tasks.ts";
import { continueId, continues } from "./port.ts";
import { type Held, lock, read, save } from "./state.ts";

export async function waitingOnLimit(tx: Tx, key: string | undefined, pause: string): Promise<string> {
  const [provider, person] = key?.includes(":") ? key.split(":") : ["claude", key];
  if (!person || person === "hub" || key?.startsWith("@")) return pause;
  const [row] = await tx<{ name: string }[]>`select name from people where person_id = ${person.split(".")[0]}`;
  const name = row?.name ?? "the person who asked";
  const account = provider === "google" ? "Google sign-in" : provider === "openai" ? "ChatGPT sign-in" : provider === "xai" ? "Grok subscription" : "Claude account";
  return `Waiting for ${name}'s ${account}: ${pause.replace(/^usage: /, "").split(" (")[0]}.`;
}

export const TICK = "tasks.usage_tick";

/** What the hub's start replays (its REPLAYED), and what its follower follows after (FOLLOWED). */
const REPLAYED = ["thread.usage_limited", "thread.started", "thread.completed", "thread.failed", "thread.interrupted", "usage.breaker", "usage.resumed"];
const FOLLOWED = REPLAYED.slice(0, 5);
const PAGE = 100;
const ENDED = ["done", "failed", "cancelled"];

/** An op: a transaction as the team, holding its usage row. */
type Op = Run & { held: Held };

const nowMs = (op: Run) => op.clock.now();

/** A task's thread (with its kind and id) or a lead's current thread; undefined for any other thread. */
async function ownerOf(tx: Tx, thread: ThreadKey): Promise<Owner | undefined> {
  const [task] = await tx<{ kind: Owner["kind"]; task_id: string }[]>`
    select data ->> 'kind' as kind, data ->> 'taskId' as task_id from tasks
    where thread_id = ${thread.threadId} and data #>> '{threadRef,machineId}' = ${thread.machineId} limit 1`;
  if (task) return { kind: task.kind, taskId: task.task_id };
  return (await isLeadThread(tx, thread)) ? { kind: "lead" } : undefined;
}

async function isLeadThread(tx: Tx, thread: ThreadKey): Promise<boolean> {
  const rows = await tx`select 1 from leads where coalesce(thread_machine, machine_id) = ${thread.machineId} and thread_id = ${thread.threadId} limit 1`;
  return rows.length > 0;
}

/** The task has not ended or been cancelled; for a lead, the thread is still its current one. */
async function stillParked({ tx, clock }: Op, p: ParkedThread): Promise<boolean | "switching"> {
  if (p.kind === "lead") {
    const [lead] = await tx<{ account: string | null; switching: boolean }[]>`select a.account, l.switch_due = 1 and l.capacity_switch ->> 'thread' = l.thread_id as switching
      from leads l left join thread_accounts a on a.machine_id = coalesce(l.thread_machine, l.machine_id) and a.thread_id = l.thread_id
      where coalesce(l.thread_machine, l.machine_id) = ${p.thread.machineId} and l.thread_id = ${p.thread.threadId} and l.switch_id is null`;
    // Its thread's account isn't carried in a transfer; an added endpoint's work has no other to have moved to.
    if (!lead || (p.login !== loginKey(p.thread.machineId, lead.account || undefined) && !(lead.account === null && splitLogin(p.login)[1]?.startsWith("@")))) return false;
    return lead.switching ? "switching" : true;
  }
  const n = p.taskId === undefined ? undefined : numberOf("T", p.taskId);
  if (n === undefined) return false;
  if (p.kind === "review" && p.taskId) {
    const { currentReviewer } = await import("../../train/plan.ts");
    if (!await currentReviewer(tx, p.taskId, clock.now())) return false;
  }
  const [row] = await tx<{ state: string }[]>`select state from tasks where n = ${n} and thread_id = ${p.thread.threadId}
    and data #>> '{threadRef,machineId}' = ${p.thread.machineId} and capacity_switch ->> 'thread' is distinct from thread_id`;
  return row !== undefined && !ENDED.includes(row.state);
}

/**
 * The account an event's limit counts for: its thread's on record. One of a team's own machine that names another
 * counts as an account stop does (`ranOn`, src/vault/account_stop.ts): for the one it names when that account's row
 * says the machine holds it, else for no login, the machine's own neither (`null`). One of fleetd's computers counts
 * for the account it names, which the service wrote itself. None is the machine's own login.
 */
async function usageKey(tx: Tx, event: HubEvent, accounts: Map<string, string>): Promise<string | undefined | null> {
  const thread = threadOf(event);
  if (thread === undefined) return undefined;
  const data = event.data as { usageAccount?: unknown; model?: string } | undefined;
  const recorded = accounts.get(thread) ?? endpointKey(data?.model);
  const named = typeof data?.usageAccount === "string" ? data.usageAccount : undefined;
  if (named === undefined || named === recorded) return recorded;
  return event.machineId === RUNNER_ID ? named : ((await ranOn(tx, event)).account ?? null);
}

const threadOf = (e: { machineId?: string; threadId?: string }) => (e.machineId !== undefined && e.threadId !== undefined ? `${e.machineId}/${e.threadId}` : undefined);

/** The Claude account (by key) each event's thread was launched on; none for the machine's own login. */
async function accountsOf(tx: Tx, events: HubEvent[]): Promise<Map<string, string>> {
  const threads = [...new Set(events.flatMap((e) => (e.threadId === undefined ? [] : [e.threadId])))];
  if (threads.length === 0) return new Map();
  // No thread id holds a comma, and a text parameter passes any pooler.
  const rows = await tx<{ machine_id: string; thread_id: string; account: string }[]>`
    select machine_id, thread_id, account from thread_accounts where account <> '' and thread_id = any (string_to_array(${threads.join(",")}, ','))`;
  return new Map(rows.map((r) => [`${r.machine_id}/${r.thread_id}`, r.account]));
}

type Row = { seq: string; data: Omit<HubEvent, "seq"> };
const eventOf = (row: Row): HubEvent => ({ ...row.data, seq: Number(row.seq) }) as HubEvent;

const nativeModelKeys = "modelAccountKey" in (resumedEvent("machine@openai:hub", isoMs(0), [], true, "reset")!.data as object);

function applyNotice(state: UsageState, event: HubEvent): void {
  const { machineId } = event;
  const data = event.data as { modelAccountKey?: string; threads?: Resumed[] } | undefined;
  if (nativeModelKeys || !machineId || typeof data?.modelAccountKey !== "string" || !data.modelAccountKey.includes(":")) {
    state.apply(event, undefined, undefined);
    return;
  }
  const notice = { ...event, machineId: loginKey(machineId, data.modelAccountKey) };
  state.apply(notice, undefined, undefined);
  notice.machineId = machineId;
  if (event.type === "usage.resumed") {
    for (const { threadId } of data.threads ?? []) state.take({ machineId, threadId });
  }
}

/** The event as the log holds it now (trimmed as append trims), applied to the state: the hub's `emit`. */
async function emit(op: Op, event: NewEvent, login: string): Promise<void> {
  const key = splitLogin(login)[1];
  if (!nativeModelKeys && key?.includes(":")) {
    const data = event.data as Record<string, unknown>;
    data.modelAccountKey ??= key;
    const threads = data.threads;
    while (Array.isArray(threads) && threads.length && Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES) threads.pop();
  }
  await append(op.tx, op.clock, event);
  // A lifted pause lets queued tasks start (the hub's tasks follow `usage.resumed`).
  if (event.type === "usage.resumed") {
    await addJob(op.tx, FOLLOW, {});
    await retryDue(op.tx);
  }
  // The team's event counter stays locked until commit, so the newest row is the one just written.
  const [row] = await op.tx<Row[]>`select seq, data from events order by seq desc limit 1`;
  if (row) applyNotice(op.held.state, eventOf(row));
}

/** A tick at `at`: the `tasks.usage_tick` job, once per time. Ticks are never cancelled: one with nothing due does nothing. */
async function schedule(op: Run, at: string): Promise<void> {
  const t = parseMs(at);
  const wait = t === undefined ? 0 : Math.max(t - nowMs(op), 0);
  const [found] = await op.tx`select 1 from jobs where kind = ${TICK} and data ->> 'at' = ${at} limit 1`;
  if (!found) await addJob(op.tx, TICK, { at }, Math.ceil(wait / 1000));
}

/**
 * The hub's start, for a team whose state has no row yet: its events folded in with nothing acted on, then a tick at
 * every pending reset and check. Not the events this transaction wrote: they are new, and `pump` takes them.
 */
async function replay(op: Op): Promise<void> {
  const { tx, held } = op;
  for (;;) {
    const rows = await tx<Row[]>`
      select seq, data from events
      where seq > ${held.cursor} and type = any (string_to_array(${REPLAYED.join(",")}, ',')) and xmin <> pg_current_xact_id()::xid
      order by seq limit ${PAGE}`;
    const events = rows.map(eventOf);
    const accounts = await accountsOf(tx, events);
    for (const event of events) {
      const owner = isLimit(event) && event.machineId !== undefined && event.threadId !== undefined ? await ownerOf(tx, { machineId: event.machineId, threadId: event.threadId }) : undefined;
      if (event.type === "usage.breaker" || event.type === "usage.resumed") applyNotice(held.state, event);
      else {
        const account = await usageKey(tx, event, accounts);
        if (account !== null && limits(event, account)) held.state.apply(event, owner, account);
      }
      if (event.type === "thread.interrupted" && event.machineId && event.threadId && (event.data as { reason?: string })?.reason === "usage_stopped") {
        held.state.take({ machineId: event.machineId, threadId: event.threadId });
      }
      held.cursor = event.seq;
    }
    if (rows.length < PAGE) break;
  }
  const s = held.state;
  for (const login of s.logins()) {
    const usage = s.machines.get(login);
    for (const limit of usage?.exhausted.values() ?? []) {
      const at = limit.checkAt ?? limit.until;
      if (at !== undefined && at > nowMs(op)) await schedule(op, isoMs(at));
    }
    const b = usage?.breaker;
    if (b?.until !== undefined) await schedule(op, b.until);
    if (b?.checkAt !== undefined) await schedule(op, b.checkAt);
  }
  for (const p of s.allParked()) {
    if (p.parked.resumeAt !== undefined) await schedule(op, p.parked.resumeAt);
    if (p.parked.checkAt !== undefined) await schedule(op, p.parked.checkAt);
  }
}

/** A limit this layer waits out; an account stop isn't one (src/vault/account_stop.ts). */
const limits = (event: HubEvent, account: string | undefined) => event.type !== "thread.usage_limited" || !isAccountStop(event, account);

const isLimit = (event: HubEvent) => event.type === "thread.usage_limited" && limitOfEvent(event) !== undefined;

/** The hub's `onLive`: one followed event, and what it sets off. */
async function onLive(op: Op, event: HubEvent, account: string | undefined): Promise<void> {
  if (!limits(event, account)) return;
  const state = op.held.state;
  const lifted = state.liftedBy(event, account);
  const machineId = event.machineId;
  const owner = isLimit(event) && machineId !== undefined && event.threadId !== undefined ? await ownerOf(op.tx, { machineId, threadId: event.threadId }) : undefined;
  state.apply(event, owner, account);
  if (lifted) {
    await resumeThreads(op, lifted.machineId, lifted.threads, lifted.breakerCleared, "turn");
    return;
  }
  if (machineId === undefined) return;
  const login = loginKey(machineId, account);
  // A probe that came back as an ordinary failure has its own recovery. Don't hold that
  // retry behind the login's fifteen-minute wait for the probe to finish.
  const prior = state.machines.get(login)?.breaker;
  if (event.type === "thread.failed" && event.threadId && prior?.class === "pool_exhausted" && !prior.until && prior.probe?.threadId === event.threadId) {
    await resumeThreads(op, login, [], true, "unchecked");
    if (state.parkedOn(login).length) await addJob(op.tx, TICK, {});
  }
  if (event.type !== "thread.usage_limited") return;
  const park = event.threadId === undefined ? undefined : state.parked({ machineId, threadId: event.threadId });
  const wait = park && await outageWait(op.tx, event);
  if (park && wait !== undefined) park.checkAt = isoMs(nowMs(op) + wait);
  const trip = state.trip(login, isoMs(nowMs(op)));
  if (trip) {
    await emit(op, trip[0], login);
    if (trip[1] !== undefined) await schedule(op, trip[1]);
  }
  const resumeAt = limitOfEvent(event)?.resumeAt;
  if (resumeAt !== undefined) await schedule(op, resumeAt);
  if (park?.checkAt !== undefined) await schedule(op, park.checkAt);
  // Keep the single probe per login. When it fails, give the next due thread a turn.
  const breaker = state.machines.get(login)?.breaker;
  if (breaker?.class === "pool_exhausted" && !breaker.until) {
    for (const p of state.parkedOn(login)) {
      if (p.parked.checkAt && (!breaker.checkAt || p.parked.checkAt < breaker.checkAt)) breaker.checkAt = p.parked.checkAt;
    }
  }
  if (breaker?.checkAt !== undefined) await schedule(op, breaker.checkAt);
  await moveParked(op, login);
}

async function moveParked(op: Op, only?: string): Promise<void> {
  const state = op.held.state;
  const logins = new Set(state.allParked().map(park => park.login).filter(login => {
    const account = splitLogin(login)[1]?.split(":").at(-1);
    return (!only || login === only) && account && accountFromKey(account)?.kind === "person";
  }));
  if (!logins.size) return;
  const { continuation } = await import("../../vault/turn_account.ts");
  await save(op.tx, op.held);
  for (const login of logins) {
    const key = splitLogin(login)[1];
    const movable: ParkedThread[] = [];
    for (const park of state.parkedOn(login)) {
      const next = await continuation(op.tx, park.thread, false, key);
      if (next.key && next.key !== key) movable.push(park);
    }
    if (movable.length) await resumeThreads(op, login, movable, false, "account");
  }
}

/** Folds in every followed event after the cursor, this transaction's own among them. */
async function pump(op: Op): Promise<void> {
  const { tx, held } = op;
  for (;;) {
    const rows = await tx<Row[]>`
      select seq, data from events where seq > ${held.cursor} and type = any (string_to_array(${FOLLOWED.join(",")}, ','))
      order by seq limit ${PAGE}`;
    const events = rows.map(eventOf);
    const accounts = await accountsOf(tx, events);
    for (const event of events) {
      const account = await usageKey(op.tx, event, accounts);
      if (account !== null) await onLive(op, event, account);
      held.cursor = event.seq;
    }
    if (rows.length < PAGE) return;
  }
}

/**
 * Runs `work` holding the team's usage row, with every event so far folded in, and writes the state back. The row holds
 * the paused threads of every bot, so all of them are seen meanwhile, whoever set it off: a thread or an event that
 * wasn't would be dropped from it for good.
 */
async function withState<T>(run: Run, work: (op: Op) => Promise<T>): Promise<T> {
  const hidden = await hiddenHere(run.tx);
  if (hidden === NOTHING) return await withEvery(run, work);
  return await viewing(bySystem("a login's pause holds every bot that runs on it"), () => seeingAll(run.tx, hidden, () => withEvery(run, work)));
}

async function withEvery<T>(run: Run, work: (op: Op) => Promise<T>): Promise<T> {
  const held = await lock(run.tx);
  const op: Op = { ...run, held };
  if (held.fresh) await replay(op);
  await pump(op);
  // A proxy's reset the row kept from before such resets were checked gets its first check now, as the hub's start
  // gives one: the pause then clears once the proxy serves again, not days later at the reset it named.
  for (const at of op.held.state.recheckProxyResets(nowMs(op))) await schedule(op, at);
  const out = await work(op);
  await save(run.tx, held);
  return out;
}

/** Sends one parked thread "continue", unless its task ended or its lead moved on. */
async function sendContinue(op: Op, p: ParkedThread): Promise<Resumed | undefined> {
  const current = await stillParked(op, p);
  if (current === "switching") return undefined;
  op.held.state.take(p.thread);
  if (!current) return undefined;
  // The id names this park, so a resend is delivered once.
  const id = continueId(p.thread, p.parked.since);
  // A savepoint, so a send that fails leaves the resume's transaction usable.
  await op.tx`savepoint usage_continue`;
  try {
    const queued = await continues(op.service).send(op.tx, op.team, p.thread, id, p.taskId);
    await op.tx`release savepoint usage_continue`;
    return { threadId: p.thread.threadId, kind: p.kind, ...(p.taskId ? { taskId: p.taskId } : {}), ...(queued === "task" ? { limitSeq: p.limitSeq, queued: true } : {}) };
  } catch (error) {
    await op.tx`rollback to savepoint usage_continue`;
    if (p.kind === "review" && p.taskId) {
      const { resumeRefused } = await import("../../train/plan.ts");
      await resumeRefused(op.tx, p.taskId, op.clock.now());
    }
    console.warn(`usage: continue not delivered to ${p.thread.machineId}/${p.thread.threadId}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** Sends "continue" in priority order and tells it in one usage.resumed event. How many went out. */
async function resumeThreads(op: Op, login: string, list: ParkedThread[], breakerCleared: boolean, by: string): Promise<number> {
  const sent: Resumed[] = [];
  for (const p of UsageState.inOrder(list)) {
    const r = await sendContinue(op, p);
    if (r) sent.push(r);
  }
  for (const event of resumedEvents(login, isoMs(nowMs(op)), sent, breakerCleared, by)) await emit(op, event, login);
  return sent.length;
}

/**
 * A check of a breaker with no reset: the first thread still parked is sent "continue" and named in a usage.resumed
 * `check` event, which keeps the breaker open and sets the next check. With nothing left to try, the breaker clears.
 */
async function check(op: Op, login: string, parked: ParkedThread[]): Promise<void> {
  const probe = op.held.state.machines.get(login)?.breaker?.probe;
  if (probe && !probe.completed && !probe.limited) {
    const [waiting] = await op.tx`select 1 from tasks where thread_id = ${probe.threadId} and data #>> '{threadRef,machineId}' = ${splitLogin(login)[0]}
      and state = 'queued' and data -> 'parked' is not null`;
    if (waiting) return schedule(op, isoMs(nowMs(op) + RETRY_SECONDS * 1000));
  }
  for (const p of UsageState.inOrder(parked)) {
    // Another thread on this login can be due sooner, even if this one has higher priority.
    if (p.parked.class === "pool_exhausted" && !p.parked.resumeAt && p.parked.checkAt && Date.parse(p.parked.checkAt) > nowMs(op)) continue;
    const sent = await sendContinue(op, p);
    if (!sent) continue;
    const event = resumedEvent(login, isoMs(nowMs(op)), [sent], false, "check");
    if (event) await emit(op, event, login);
    const next = op.held.state.machines.get(login)?.breaker?.checkAt;
    if (next !== undefined) await schedule(op, next);
    return;
  }
  const event = resumedEvent(login, isoMs(nowMs(op)), [], true, "unchecked");
  if (event) await emit(op, event, login);
}

export async function reconnected(run: Run, key: string): Promise<void> {
  if (!(await run.tx`select 1 from usage_state`).length) return;
  await withState(run, async op => {
    for (const [login, state] of op.held.state.machines) {
      if (splitLogin(login)[1] !== key) continue;
      const parked = op.held.state.parkedOn(login);
      if (!state.breaker && !state.exhausted.size && !state.recent.length && !parked.length) continue;
      await resumeThreads(op, login, parked, true, "signin");
    }
    await moveParked(op);
  });
}

/** The `tasks.usage_tick` job: resumes whatever is due now (everything a lapsed breaker held, parks past their reset or check, checks). */
export async function tick(run: Run, at: string | undefined): Promise<void> {
  const due = at === undefined ? undefined : parseMs(at);
  // The job's time is the database's: one that came before the instance's clock reaches its time comes back then.
  if (due !== undefined && due > nowMs(run)) {
    await addJob(run.tx, TICK, { at }, Math.ceil((due - nowMs(run)) / 1000));
    return;
  }
  await withState(run, async (op) => {
    for (const d of op.held.state.due(nowMs(op))) {
      if (d.inFlightUntil !== undefined) {
        await schedule(op, d.inFlightUntil);
        continue;
      }
      if (d.check && !d.breakerCleared) {
        await check(op, d.machineId, d.threads);
        continue;
      }
      const by = d.check || d.threads.some((p) => onCheck(p, nowMs(op))) ? "check" : "reset";
      // A thread still limited parks again on its next turn, with the reset its limit names.
      await resumeThreads(op, d.machineId, d.threads, d.breakerCleared, by);
    }
    await moveParked(op);
  });
}

/**
 * Before a transaction that works in savepoints (the executor's) appends a thread.usage_limited event: the team's
 * state has its row from here, with what came before folded in as the hub's start does. A row first made by
 * `limitHit` after such an append would take the limit as one of the past too, since what a savepoint wrote does
 * not carry the transaction's own id (`replay`), and would act on nothing of it.
 */
export async function ready(run: Run): Promise<void> {
  await withState(run, async () => {});
}

/**
 * A thread reported a limit: the executor calls this in the transaction that appended its thread.usage_limited
 * event. The thread is parked, the login's breaker trips when the limits call for it (its usage.breaker event in this
 * transaction), and a tick is set at the reset or check. From its commit, `held` says so on every instance.
 */
export async function limitHit(run: Run, _machineId: string, _threadId: string, _event: HubEvent): Promise<void> {
  // The event is already a row of this transaction: the fold takes it in order with every other.
  await withState(run, async () => {});
}

async function limitedTurn(tx: Tx, thread: ThreadKey, latest?: number) {
  let limitSeq: number | undefined;
  let run: string | undefined;
  const inputs = new Set<string>();
  scan: for (;;) {
    const rows = await tx<{ seq: string; type: string; at: string; run: string | null; inputs: string[] | null }[]>`
      select seq, type, data ->> 'at' as at, data #>> '{data,runId}' as run, data #> '{data,turnRunIds}' as inputs from events
      where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and seq <= ${limitSeq === undefined ? latest ?? Number.MAX_SAFE_INTEGER : limitSeq - 1}
        and type in ('thread.usage_limited', 'thread.completed', 'thread.failed', 'thread.interrupted')
      order by seq desc limit ${PAGE}`;
    for (const row of rows) {
      if (row.type !== "thread.usage_limited") break scan;
      if (run && run !== row.run) {
        const probe = sendRunId(thread, continueId(thread, row.at));
        if (run !== probe && !inputs.has(probe)) break scan;
      }
      limitSeq = Number(row.seq);
      for (const id of row.inputs ?? []) inputs.add(id);
      if (!row.run) break scan;
      run = row.run;
    }
    if (rows.length < PAGE) break;
  }
  return { limitSeq, turnRunIds: [...inputs] };
}

export async function stopParkedLead(tx: Tx, clock: Clock, projectId: string, thread: ThreadKey, withdrawn: string[]) {
  const held = (await tx`select 1 from usage_state where open`).length ? await lock(tx) : undefined;
  const parked = held?.state.allParked().find(park => park.kind === "lead" && park.thread.machineId === thread.machineId && park.thread.threadId === thread.threadId);
  if (!parked && !withdrawn.length) return;
  const turn = await limitedTurn(tx, thread, parked?.limitSeq);
  if (held && parked) {
    held.state.take(thread);
    await save(tx, held);
  }
  await append(tx, clock, {
    at: isoMs(clock.now()), type: "thread.interrupted", ...thread, projectId,
    summary: "Stopped the paused lead turn.", data: { reason: "usage_stopped", ...(withdrawn.length ? { stoppedRunIds: withdrawn } : {}) },
  });
  await append(tx, clock, {
    at: isoMs(clock.now()), type: "usage.resumed", machineId: thread.machineId, projectId,
    summary: "Removed the stopped lead from the usage pause.", data: { breakerCleared: false, threads: [] },
  });
  return { thread, ...turn };
}

/**
 * Why a new turn may not start on the machine's login (its own, or `account`'s there) now, as a queued reason
 * ("usage: paused until Tue 09:00 UTC (rate limit on devbox's login)"); undefined when it may. The hub's `gateFor`.
 * A read: it waits for no op under way, and sees the state as the last one committed it.
 */
export async function held(tx: Tx, clock: Clock, machineId: string, account?: string, retry?: ThreadKey): Promise<string | undefined> {
  const state = await read(tx);
  const login = loginKey(machineId, account);
  const probe = state.machines.get(login)?.breaker?.probe;
  if (retry && probe && probe.threadId === retry.threadId && !probe.completed && !probe.limited && !state.parked(retry)) return undefined;
  return state.gate(login, clock.now());
}

/** Batched `held` across many machines in one `read(tx)` instead of one per machine. */
export async function heldMany(tx: Tx, clock: Clock, machineIds: readonly string[]) {
  const out = new Map<string, { reason: string; since: string }>();
  if (machineIds.length === 0) return out;
  const state = await read(tx);
  const now = clock.now();
  for (const id of machineIds) {
    const login = loginKey(id);
    const reason = state.gate(login, now);
    const since = state.machines.get(login)?.breaker?.since;
    if (reason && since) out.set(id, { reason, since });
  }
  return out;
}

/** `gate` of the thread's own login, or why this thread is parked: lead wakes wait while it is set. The hub's `hold`. */
export async function hold(tx: Tx, clock: Clock, thread: ThreadKey): Promise<string | undefined> {
  const [row] = await tx<{ account: string }[]>`select account from thread_accounts where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}`;
  return (await read(tx)).hold(thread, row?.account || undefined, clock.now());
}

/** A team has new events: when something a turn could lift is open, fold them in now (the hub's follower). */
export function follow(service: Service, team: string, types?: ReadonlySet<string>): void {
  if (types !== undefined && !FOLLOWED.some((t) => types.has(t))) return;
  const running = following(service);
  if (running.has(team)) {
    running.set(team, true);
    return;
  }
  running.set(team, false);
  void (async () => {
    do {
      running.set(team, false);
      await service.db.transaction(team, async (tx) => {
        const [row] = await tx<{ open: boolean }[]>`select open from usage_state`;
        if (row?.open) await withState({ tx, team, clock: service.clock, service }, async () => {});
      });
    } while (running.get(team));
  })()
    .catch((error) => console.warn(`usage: following the events failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => running.delete(team));
}

/** Per team, a follow under way on this instance, and whether another notice came meanwhile. */
const following = perInstance(() => new Map<string, boolean>());

/** A login's breaker as usage_status shows it, keys in the hub's order. */
function breakerView(m: MachineUsage | undefined): UsageBreaker {
  const b = m?.breaker;
  if (!b) return { state: "closed" };
  const view: Record<string, unknown> = { state: "open", class: b.class, since: b.since };
  if (b.until !== undefined) view.until = b.until;
  if (b.checkAt !== undefined) view.checkAt = b.checkAt;
  if (b.proxy) view.proxy = true;
  view.message = b.message;
  return view as UsageBreaker;
}

/** The machine's login, as its runner reports it: a failure (offline) reads as unknown. */
export type Reading = { login: LoginKind } | { error: string };

/** The machine's usage view, with every event so far folded in: the hub's `status`. */
export function status(op: { held: Held }, machineId: string, reading: Reading): UsageStatus {
  const s = op.held.state;
  const accounts: UsageAccount[] = [];
  for (const login of s.loginsOf(machineId)) {
    const key = splitLogin(login)[1];
    const account = key === undefined ? undefined : accountFromKey(key);
    if (!account) continue;
    accounts.push({ account, breaker: breakerView(s.machines.get(login)), parked: s.countsOn(login) });
  }
  const m = s.machines.get(machineId);
  return {
    machineId,
    login: "login" in reading ? reading.login : "unknown",
    breaker: breakerView(m),
    parked: s.countsOn(machineId),
    ...(accounts.length > 0 ? { accounts } : {}),
    lastEvents: m ? [...m.lastEvents] : [],
  };
}

/** Each machine's usage view, in one op. */
export function statuses(run: Run, readings: [string, Reading][]): Promise<UsageStatus[]> {
  return withState(run, async (op) => readings.map(([machineId, reading]) => status(op, machineId, reading)));
}

/** `resume`'s work, for the machine's own login and each account's there. */
async function resumeHeld(op: Op, machineId: string, by: string): Promise<number> {
  const logins = op.held.state.loginsOf(machineId);
  if (!logins.includes(machineId)) logins.unshift(machineId);
  let resumed = 0;
  for (const login of logins) {
    const cleared = op.held.state.machines.get(login)?.breaker !== undefined;
    resumed += await resumeThreads(op, login, op.held.state.parkedOn(login), cleared, by);
  }
  return resumed;
}

/** usage_resume: closes the machine's breakers and sends "continue" to every thread parked there. With its status after. */
export function resume(run: Run, machineId: string, by: string, reading: Reading): Promise<{ resumed: number; status: UsageStatus }> {
  return withState(run, async (op) => {
    const resumed = await resumeHeld(op, machineId, by);
    return { resumed, status: status(op, machineId, reading) };
  });
}

/**
 * A lead's usage_resume: `resume`, unless a lead of any project lifted something on the machine less than `everyMs`
 * ago; then refused with which lead and when (epoch ms). `open`: a breaker of the machine was open before, its own
 * login's or an account's there (the workspace's API key on the hosted machine), each of which `resumeHeld` clears.
 */
export function resumeAsLead(
  run: Run,
  machineId: string,
  by: string,
  everyMs: number,
): Promise<{ resumed: number; open: boolean } | { refused: [string, number] }> {
  return withState(run, async (op) => {
    const s = op.held.state;
    let last: [string, number] | undefined;
    for (const login of s.loginsOf(machineId)) {
      for (const [who, at] of s.machines.get(login)?.resumedBy ?? []) {
        // A lead's `by` is `lead:<machine>/<project>`.
        if (who.startsWith("lead:") && (!last || at >= last[1])) last = [who, at];
      }
    }
    if (last && nowMs(op) - last[1] < everyMs) return { refused: last };
    const open = [machineId, ...s.loginsOf(machineId)].some((login) => s.machines.get(login)?.breaker !== undefined);
    return { resumed: await resumeHeld(op, machineId, by), open };
  });
}
