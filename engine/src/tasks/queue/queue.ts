// The offline write queue (the hub's hub/queue): additive writes to a thread (a wake firing, a
// lead's wake, a steer, a message) wait here, in order per machine, and go out when the machine can take them. Each
// ends as one `write.delivered` or `write.expired`. Interrupts and launches never come through here.
//
// What the hub keeps in memory, and where it is here:
// - A flusher per machine, started by a send and by the machine coming back, and the rows it is sending now. Here a
//   flush is the job `tasks.queue_flush` per machine, which holds no transaction while the node answers
//   (`outsideJob`), under the lease `queue:<machine>`: one flusher sends a machine's writes whichever instances run
//   jobs, and each write goes out once. A write being sent has `sending_ms`, so a withdrawn steer isn't taken back
//   from under its send.
// - A send to a connected machine with nothing queued goes out at once, inside the caller's call. Here the caller is
//   in a transaction, which a send over the machine link must not hold: every write is queued, and its flush job runs
//   at once. A send to a linked machine answers `queued: false` (it goes out in a moment), as the hub's does.
// - The steer area's `onSteerExpired` callback. Here the steer's `expired` (src/leads/steer.ts), in the transaction
//   that expires the write.
// - A chat message's write the node refused (beyond the hub, which sends it inside the person's call and
//   answers them): `onChat`'s `refused` (src/leads/chat.ts), in the transaction that drops the write, takes the
//   message back for its lead.
// - One expiry timer for the queue's earliest write. Here each write has its own `tasks.queue_expiry` job at its
//   expiry, which expires it if it is still queued.
// - The flusher waiting on a machine to come back. Here a flush that finds the machine away ends; the machine's
//   coming online queues the next (`machineBack`).
// - `sent_ms`: when a write was last handed to its node, stored before the send. A send that timed out,
//   or whose link dropped after the request went out, may have reached the node: it is sent again when the machine is
//   back, never expired undelivered on its TTL. One whose link was gone before it left is as unsent as before.
// - `overdue_ms`: such a write past its TTL is said, once, to wait for its machine to come back online
//   (`write.waiting`), by its expiry job, which looks again at its TTL until then. The steer area's `onSteerWaiting`
//   callback is `onSteer`'s `waiting` here; the chat's follower (src/chat/follow.ts) shows the message waiting.
import { modelAccountKey } from "fleetd/hub/claude_accounts/setup";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { setThreadAccountKey } from "../../vault/thread_accounts.ts";
import type { ProjectRef, ThreadRef } from "fleetd/contracts";
import { sendRunId } from "../executor/run_id.ts";
import { thread as storedThread } from "../executor/store.ts";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import type { RunInfo } from "fleetd/shared/sessions";
import { ToolError } from "fleetd/shared/errors";
import { acquireLease, addJob, append, eventsFirst, type Job, messageKind, outsideJob, perInstance, releaseLease, type Run, type Service, type Tx } from "../../area.ts";
import { machineLink } from "../../link/area.ts";
import { executors, READ_TIMEOUT_MS } from "../executor/index.ts";
import type { TurnAccount } from "../../vault/turn_account.ts";
import { hold } from "../usage/usage.ts";
import { finishDelivery } from "../../train/delivery.ts";
import { finishDraft } from "../../orders/draft_delivery.ts";
import { adoptWrites, legacyDrafts, stopLegacyWrites } from "../../leads/legacy_drafts.ts";
import { recordActivity } from "../../chat/activity.ts";
import { reminderWait, retell } from "../../chat/messages.ts";
import type { HeldSteer } from "../steers.ts";

/** How long a write to an offline machine waits in the queue. */
export const DEFAULT_TTL_MS = 24 * 3600 * 1000;
/** A send that takes longer is tried again; the run id makes the retry harmless. */
const SEND_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 5000;
/** How long a flush holds its machine's lease; it renews it before each write. */
const FLUSH_LEASE_SECONDS = 60;
export const FLUSH_JOB = "tasks.queue_flush";
export const EXPIRY_JOB = "tasks.queue_expiry";
messageKind(FLUSH_JOB);

export type SendMode = "plain" | "boundary" | "now";
/** How a write reaches a running thread: plain (wakes, nudges), or as a steer. */
export type SendOpts = TurnAccount & { mode?: SendMode; steer?: string; riders?: string[]; leadGroup?: string; startRetry?: true };
type FollowWait = { project: ProjectRef; reminder?: string; reason: string };
type SendSchedule = SendOpts & { retrySeq?: number; draftReceipt?: true; followWait?: FollowWait };
export type SendResult = { runId?: string; queued: boolean; queuedUntil?: string };

/** Why a send didn't reach the node (the hub's queue `WriteError`). */
export class WriteError extends Error {
  constructor(
    readonly kind: "MachineNotConnected" | "ThreadNotFound" | "NodeRequestFailed",
    message: string,
    readonly fix?: string,
    /** A MachineNotConnected whose request went out before the link dropped: the node may have taken it. */
    readonly handed = false,
  ) {
    super(message);
    this.name = "WriteError";
  }

  /** The error tag, as event data carries it. */
  get tag(): string {
    return this.kind;
  }
}

/** How a write reaches its thread: the executor's send call, from any instance. A test swaps it. `sendNow` is the
 * node's own answer to a "now" send: "stopped" when it ended the turn under way to take this one in. */
export type Sender = (service: Service, team: string, r: ThreadRef, message: string, clientRequestId: string, opts: SendSchedule) => Promise<{ runId?: string; sendNow?: string }>;

/** The hub's executor `sendWith`: a session's `send` call, patient with a busy node. */
const EXECUTOR_SEND: Sender = async (service, team, r, message, clientRequestId, opts) => {
  const runId = sendRunId(r, clientRequestId);
  if (message === "") throw new WriteError("NodeRequestFailed", "the message is empty");
  try {
    const executor = executors(service);
    const dispatch = opts.retrySeq === undefined && !opts.draftReceipt ? executor.callPatient : executor.call;
    const out = await dispatch.call(executor,
      team,
      r.machineId,
      "send",
      {
        op: "send",
        sessionId: r.threadId,
        runId,
        text: message,
        ...(opts.startRetry ? { startRetry: true as const } : {}),
        ...(opts.claudeAccount ? { claudeAccount: opts.claudeAccount } : {}),
        ...(opts.modelAccount ? { modelAccount: opts.modelAccount } : {}),
        ...(opts.usageRetry ? { usageRetry: true } : {}),
        ...(opts.keyFallback ? { keyFallback: opts.keyFallback } : {}),
        ...(opts.leadGroup ? { leadGroup: opts.leadGroup } : {}),
        ...(opts.mode !== undefined && opts.mode !== "plain" ? { mode: opts.mode } : {}),
        ...(opts.steer !== undefined ? { steer: { id: opts.steer, ...(opts.riders?.length ? { riders: opts.riders } : {}) } } : {}),
      },
      READ_TIMEOUT_MS,
      { trackHandoff: opts.draftReceipt },
    );
    if (out.kind !== "sent") return { runId };
    return { runId: out.runId, ...(typeof out.sendNow === "string" ? { sendNow: out.sendNow } : {}) };
  } catch (error) {
    const e = error as { kind?: string; message?: string; extra?: { fix?: string; handed?: boolean } };
    if (e.kind === "not_connected") throw new WriteError("MachineNotConnected", e.message ?? "", undefined, e.extra?.handed === true);
    if (e.kind === "thread_not_found") throw new WriteError("ThreadNotFound", e.message ?? "");
    throw new WriteError("NodeRequestFailed", e.message ?? String(error), e.extra?.fix);
  }
};

/** What this instance's queue goes through: the executor's send, or a test's. */
export const sender = perInstance((): { send: Sender } => ({ send: EXECUTOR_SEND }));

/**
 * What a steer's write ending undelivered does to its steer, in the transaction that ends it (the hub's
 * `onSteerExpired`): the leads area sets it as the instance starts. The queue doesn't import the leads area, which
 * imports it.
 */
export const onSteer = perInstance(
  (): {
    authorize: (tx: Tx, thread: ThreadRef, wake: string | null, steer?: HeldSteer) => Promise<void>;
    expired: (tx: Tx, clock: Clock, steerId: string, reason: "ttl" | "refused") => Promise<void>;
    /** A queued steer the node may have passed its TTL: it waits for `machineId` to come back online (`onSteerWaiting`). */
    waiting: (tx: Tx, clock: Clock, steerId: string, machineId: string) => Promise<void>;
  } => ({ authorize: async () => {}, expired: async () => {}, waiting: async () => {} }),
);

/** The client request id of a person's chat message's write (src/leads/chat.ts), from its message's id. */
export const chatRequestId = (messageId: string) => `chat:${messageId}`;
export const REDELIVERY = "operator-redeliver:";

/**
 * What a chat message's write the node refused does, in the transaction that drops it: the leads area sets it as the
 * instance starts, and takes the message back (a fresh lead, or a line saying why).
 */
export const onChat = perInstance((): {
  redeliver?: (tx: Tx, thread: ThreadRef, run: string, messageId: string, runs: RunInfo[]) => Promise<boolean>;
  claimRetry?: (tx: Tx, thread: ThreadRef, seq: number, run: string) => Promise<boolean>;
  settleRetry?: (tx: Tx, clock: Clock, run: string, confirmedSeq?: number) => Promise<void>;
  schedule?: (tx: Tx, thread: ThreadRef, run: string, opts: SendOpts, capabilities: readonly string[], request: string) => Promise<SendOpts | "payer" | undefined>;
  accepted?: (tx: Tx, thread: ThreadRef, run: string) => Promise<void>;
  refused: (tx: Tx, clock: Clock, messageId: string, thread: ThreadRef, error: WriteError) => Promise<void>;
  undelivered?: (tx: Tx, runId: string, request: string) => Promise<unknown>;
  requeue?: (tx: Tx, runId: string, request: string) => Promise<void>;
  prepare?: (tx: Tx, now: number, runId: string, request: string, base: string, mainRedOnly: boolean | null) => Promise<string>;
} => ({ refused: async () => {} }));

/**
 * A "now" write the node answered it stopped the turn under way for, in the transaction that delivers it: the leads
 * area keeps it as the run's separate start (src/leads/requester.ts). Only the node's answer says so, never the mode
 * the write asked for.
 */
export const onStopped = perInstance((): { stopped: (tx: Tx, thread: ThreadRef, runId: string) => Promise<void> } => ({ stopped: async () => {} }));

type Row = {
  write_id: string;
  machine_id: string;
  thread_id: string;
  client_request_id: string;
  message: string;
  wake_id: string | null;
  queued_ms: string;
  expires_ms: string;
  mode: string | null;
  steer_id: string | null;
  steer_riders: string[] | null;
  /** When it was last handed to the node: from then on the node may have it, so it never expires undelivered. */
  sent_ms: string | null;
  /** When such a write passed its TTL, and `write.waiting` said it waits for its machine to come back online. */
  overdue_ms: string | null;
};

const optsOf = (r: Row): SendOpts => ({
  mode: r.mode === "boundary" ? "boundary" : r.mode === "now" ? "now" : "plain",
  ...(r.steer_id === null ? {} : { steer: r.steer_id }),
  ...(r.steer_riders ? { riders: r.steer_riders } : {}),
});

/** JS `Math.round` for the non-negative values used here. */
const ago = (ms: number) => (ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round(ms / 3_600_000)} h`);

/** Why a linked machine can't take a write at all (its runner can't run), so a send fails now in its words. */
async function refusal(tx: Tx, machineId: string): Promise<WriteError | undefined> {
  const link = await machineLink(tx, machineId);
  if (!link?.linked || link.ready) return undefined;
  const [row] = await tx<{ problem: string | null }[]>`select runner ->> 'problem' as problem from machine_links where machine_id = ${machineId}`;
  const problem = row?.problem ?? undefined;
  return problem === undefined ? undefined : new WriteError("NodeRequestFailed", `the node on ${machineId} refused or failed the send request: ${problem}`);
}

/**
 * Queues `message` for the thread, in the caller's transaction, and flushes its machine at once: delivered in a moment
 * when the machine is linked (`queued: false`), else when it comes back (`queued: true`). `clientRequestId` names the
 * node's run, so a retried send is delivered once. Throws a WriteError for a linked machine that can't take it.
 * Only what the asker sees: it only says whether this write may still wait; the job sends them in order.
 */
export async function send(run: { tx: Tx; clock: Clock }, target: ThreadRef, message: string, clientRequestId: string, wakeId?: string, opts: SendOpts = {}): Promise<SendResult> {
  const { tx, clock } = run;
  const refused = await refusal(tx, target.machineId);
  if (refused) throw refused;
  const now = clock.now();
  const ttl = clientRequestId.startsWith(REDELIVERY) ? 60_000 : DEFAULT_TTL_MS;
  await tx`
    insert into queued_writes (machine_id, thread_id, client_request_id, message, wake_id, queued_ms, expires_ms, mode, steer_id, steer_riders)
    values (${target.machineId}, ${target.threadId}, ${clientRequestId}, ${message}, ${wakeId ?? null}, ${now}, ${now + ttl},
      ${opts.mode === "boundary" || opts.mode === "now" ? opts.mode : null}, ${opts.steer ?? null}, ${opts.riders?.length ? JSON.stringify(opts.riders) : null}::text::jsonb)
    on conflict (team_id, client_request_id) do nothing`;
  const [row] = await tx<{ write_id: string; expires_ms: string }[]>`select write_id, expires_ms from queued_writes where client_request_id = ${clientRequestId}`;
  const expires = Number(row?.expires_ms ?? now + ttl);
  if (row) await tx`
    insert into jobs (job_id, kind, data, due_at)
    values (${initialExpiryId(tx, tx`${row.write_id}::text`)}, ${EXPIRY_JOB}, ${{ writeId: row.write_id }}::jsonb,
      now() + make_interval(secs => ${Math.max(0, (expires - now) / 1000)}))
    on conflict (team_id, job_id) do nothing`;
  // A sleeping lead with a new selection wakes only for real work. The queue stays frozen until publication.
  const [switching] = await tx<{ machine_id: string; project_id: string; started: boolean; reserved: boolean }[]>`select l.machine_id, l.project_id,
      (l.switch_id is not null or l.switch_due = 3 or (l.switch_due = 0 and l.switch_candidate_ms is not null)) as started,
      (l.switch_due = 0 and l.switch_candidate is not null) as reserved from leads l
    where coalesce(l.thread_machine, l.machine_id) = ${target.machineId} and l.thread_id = ${target.threadId}
      and (l.switch_due in (1, 2, 3)
        or (l.switch_candidate is not null and (l.switch_candidate_ms is null
          or exists (select 1 from threads t where t.machine_id = coalesce(l.thread_machine, l.machine_id)
            and t.thread_id = l.thread_id and t.data ->> 'asleep' = 'true'
            and coalesce(t.data ->> 'status', '') not in ('running', 'waiting')))))`;
  if (!switching?.reserved) await addJob(tx, FLUSH_JOB, { machineId: target.machineId });
  if (switching) {
    if (!switching.started) await addJob(tx, switching.reserved ? "leads.switch_wait" : "leads.switch", { projectRef: { machineId: switching.machine_id, projectId: switching.project_id } });
    return { queued: true, queuedUntil: isoMs(expires) };
  }
  const ahead = await tx`select 1 from queued_writes where machine_id = ${target.machineId} and write_id < ${row?.write_id ?? 0} limit 1`;
  const linked = (await machineLink(tx, target.machineId))?.linked === true;
  if (linked && ahead.length === 0) return { runId: sendRunId(target, clientRequestId), queued: false };
  return { queued: true, queuedUntil: isoMs(expires) };
}

/** Whether the queue still holds the steer's write. */
export async function hasSteer(tx: Tx, steer: string): Promise<boolean> {
  return (await tx`select 1 from queued_writes where steer_id = ${steer} limit 1`).length > 0;
}

const initialExpiryId = (tx: Tx, id: Bun.SQL.Query<unknown>) => tx`md5('tasks.queue_expiry:' || ${id})::uuid`;

function removeWrites(tx: Tx, condition: Bun.SQL.Query<unknown>) {
  return tx<{ sent_ms: string | null; draft_id: string | null; wait: FollowWait | null; client_request_id: string; steer_id: string | null; message: string }[]>`
    with gone as (
      delete from queued_writes where ${condition} returning write_id, sent_ms, draft_id, client_request_id, send_schedule -> 'followWait' as wait, steer_id, message
    ), cleared as (
      delete from jobs where job_id = any(array(select ${initialExpiryId(tx, tx`write_id::text`)} from gone))
        and data ->> 'writeId' = any(array(select write_id::text from gone))
        and kind = ${EXPIRY_JOB} and due_at > statement_timestamp() and attempts = 0
        and claim is null and leased_until is null and started_at is null
    ) select sent_ms, draft_id, wait, client_request_id, steer_id, message from gone order by write_id`;
}

/** No retry after Stop, even if a send lost its reply. Only writes never handed out prove non-delivery. */
export async function stopSteerWrites(tx: Tx, order: string, taskId: string): Promise<Set<string>> {
  const gone = await removeWrites(tx, tx`steer_id in (select 'S' || n from steers where workstream_id = ${order} and task_id = ${taskId})`);
  return new Set(gone.flatMap(r => r.sent_ms === null && r.steer_id ? [r.steer_id] : []));
}

export function unsentSteers(tx: Tx, thread: ThreadRef) {
  return removeWrites(tx, tx`machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and steer_id is not null and sent_ms is null`);
}

/** Drops a steer still waiting for its machine; true when this call did. One being sent now is not dropped. */
export async function withdrawSteer(tx: Tx, clock: Clock, steer: string): Promise<boolean> {
  const gone = await removeWrites(tx, tx`steer_id = ${steer} and (sending_ms is null or sending_ms < ${clock.now()})`);
  return gone.length > 0;
}

/** Drops chat messages' own writes, and other requests named whole, that haven't gone to the thread's machine. One being sent now stays. */
export async function withdrawUnsent(tx: Tx, clock: Clock, thread: ThreadRef, requests: readonly string[]): Promise<void> {
  if (requests.length) await removeWrites(tx, tx`machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and client_request_id = any(${tx.array([...requests], "text")}) and sent_ms is null and (sending_ms is null or sending_ms < ${clock.now()})`);
}

/** One of the thread's messages (no steer, no order's draft) was handed to its machine, which hasn't said it has it: `withdrawUnsent` leaves it, and its turn may start. */
export const handedOver = async (tx: Tx, thread: ThreadRef): Promise<boolean> =>
  (await tx`select 1 from queued_writes where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and sent_ms is not null
    and steer_id is null and draft_id is null limit 1`).length > 0;

export async function withdrawUsage(tx: Tx, thread: ThreadRef): Promise<string[]> {
  const gone = await removeWrites(tx, tx`machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and client_request_id like 'fleetd-usage:%'`);
  return gone.map(row => sendRunId(thread, row.client_request_id));
}

/** Why the usage layer holds the thread's turns now; undefined when it doesn't. */
export const usageHold = (tx: Tx, clock: Clock, thread: ThreadRef) => hold(tx, clock, thread);

/**
 * A machine that came back (online, linked): its queue flushes. What the link's follower calls.
 * Only what the asker sees: the computer's own job sends every bot's writes, and each write queues it.
 */
export async function machineBack(tx: Tx, machineId: string, delay = 0): Promise<void> {
  if ((await tx`select 1 from queued_writes where machine_id = ${machineId} limit 1`).length > 0) await addJob(tx, FLUSH_JOB, { machineId }, delay);
}

const fields = (row: Row): Record<string, unknown> => ({
  clientRequestId: row.client_request_id,
  queuedAt: isoMs(Number(row.queued_ms)),
  ...(row.wake_id === null ? {} : { wakeId: row.wake_id }),
});

async function accepted(tx: Tx, row: Row, thread: ThreadRef, runId: string): Promise<boolean> {
  const stored = await storedThread(tx, thread);
  const tracked = stored?.tracked;
  if (stored?.lastRunId === runId || tracked?.runId === runId || tracked?.activeRunId === runId || tracked?.turnRunIds?.includes(runId)) return true;
  return !!row.steer_id && (await tx`select 1 from steers where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and run_id = ${runId} and delivered_ms is not null limit 1`).length > 0;
}

async function delivered(tx: Tx, clock: Clock, row: Row, runId?: string): Promise<void> {
  const [delivered] = await removeWrites(tx, tx`write_id = ${row.write_id}`);
  if (delivered?.draft_id) await finishDraft(tx, delivered.draft_id, "accepted");
  await finishDelivery(tx, clock, row.client_request_id);
  const now = clock.now();
  await append(tx, clock, {
    at: isoMs(now),
    type: "write.delivered",
    machineId: row.machine_id,
    threadId: row.thread_id,
    summary: `Queued message to thread ${row.thread_id} on ${row.machine_id} delivered after ${ago(now - Number(row.queued_ms))}`,
    data: { ...fields(row), ...(runId === undefined ? {} : { runId }) },
  });
  if (row.client_request_id.startsWith("fleetd-wake:")) {
    const removed = await tx<{ machine_id: string; project_id: string; waited: boolean }[]>`delete from lead_triggers where trigger ->> 'payerRequest' = ${row.client_request_id}
      returning machine_id, project_id, jsonb_typeof(trigger -> 'payerWait') = 'string' as waited`;
    const wake = removed.find(row => row.waited);
    if (wake) await retell(tx, clock, { machineId: wake.machine_id, projectId: wake.project_id });
  }
}

async function clearFollowWait(tx: Tx, clock: Clock, wait: FollowWait) {
  if (wait.reminder) await reminderWait(tx, clock, wait.reminder);
  else await retell(tx, clock, wait.project);
}

/** Ends a write as expired, once: true when this call removed it. */
async function expire(service: Service, tx: Tx, clock: Clock, row: Row, reason: "ttl" | "refused" | "revoked", error?: WriteError): Promise<boolean> {
  const gone = await removeWrites(tx, tx`write_id = ${row.write_id}`);
  if (gone.length === 0) return false;
  if (gone[0]?.wait) await clearFollowWait(tx, clock, gone[0].wait);
  if (gone[0]?.draft_id) await finishDraft(tx, gone[0].draft_id, reason === "revoked" ? "uncertain" : "unsent");
  await finishDelivery(tx, clock, row.client_request_id, reason);
  const now = clock.now();
  const [t, m] = [row.thread_id, row.machine_id];
  const summary = reason === "revoked"
    ? `Queued message to thread ${t} on ${m} not retried: permission changed after a possible delivery`
    : reason === "ttl"
      ? `Queued message to thread ${t} on ${m} expired undelivered after ${ago(now - Number(row.queued_ms))}`
      : `Queued message to thread ${t} on ${m} dropped: the node refused it`;
  const data: Record<string, unknown> = { ...fields(row), reason };
  if (row.steer_id !== null) data.steerId = row.steer_id;
  await append(tx, clock, { at: isoMs(now), type: "write.expired", machineId: m, threadId: t, summary, data });
  // A steer's write: the steer says so in the same transaction (the hub's `onSteerExpired`), so nothing closes it
  // another way first.
  if (row.steer_id !== null && reason !== "revoked") {
    for (const id of [...(row.steer_riders ?? []), row.steer_id]) await onSteer(service).expired(tx, clock, id, reason);
  }
  const chat = chatRequestId("");
  if (reason === "ttl" && row.client_request_id.startsWith("fleetd-wake:")) {
    await tx`update lead_follow_up set request = '' where request = ${row.client_request_id}`;
  }
  if ((reason === "ttl" || reason === "refused") && (row.client_request_id.startsWith(chat) || row.client_request_id.startsWith("fleetd-wake:"))) {
    await onChat(service).undelivered?.(tx, sendRunId({ machineId: m, threadId: t }, row.client_request_id), row.client_request_id);
  }
  if (error !== undefined && row.client_request_id.startsWith(chat)) {
    await onChat(service).refused(tx, clock, row.client_request_id.slice(chat.length), { machineId: m, threadId: t }, error);
  }
  return true;
}

async function settleStoppedWake(tx: Tx, service: Service, row: Row) {
  const stopped = await stopLegacyWrites(tx, service, row.write_id);
  if (!stopped) return false;
  if (row.sent_ms !== null) {
    const thread = { machineId: row.machine_id, threadId: row.thread_id };
    const run = sendRunId(thread, row.client_request_id);
    if (await accepted(tx, row, thread, run)) await delivered(tx, service.clock, row, run);
    else {
      await expire(service, tx, service.clock, row, "revoked");
      await recordActivity(tx, service.clock, stopped.bot, { source: `draft:${stopped.id}`, kind: "lead", tone: "warning", label: "Delivery unconfirmed",
        text: `Order ${stopped.id} may have reached its lead. Delivery wasn't confirmed.` });
    }
  }
  return true;
}

export async function retireStoppedWakes(tx: Tx, service: Service, thread: ThreadRef) {
  const rows = await tx<Row[]>`select write_id, machine_id, thread_id, client_request_id, message, wake_id, queued_ms, expires_ms,
      mode, steer_id, steer_riders, sent_ms, overdue_ms from queued_writes where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and draft_id is null and client_request_id like 'fleetd-wake:%' for update`;
  for (const row of rows) await settleStoppedWake(tx, service, row);
}

/**
 * A write the node may have passed its TTL (the hub's queue `overdue`): it never expires (the node may have it), so the
 * person is told, once, that it waits for its machine to come back online. `write.delivered` (or `write.expired`,
 * refused) still ends it.
 */
async function overdue(service: Service, tx: Tx, clock: Clock, row: Row): Promise<void> {
  const now = clock.now();
  const marked = await tx`update queued_writes set overdue_ms = ${now} where write_id = ${row.write_id} and overdue_ms is null and sent_ms is not null returning 1`;
  if (marked.length === 0) return;
  const [t, m] = [row.thread_id, row.machine_id];
  const data: Record<string, unknown> = { ...fields(row) };
  if (row.steer_id !== null) data.steerId = row.steer_id;
  const summary = `Queued message to thread ${t} on ${m} waits for ${m} to come back online after ${ago(now - Number(row.queued_ms))}`;
  await append(tx, clock, { at: isoMs(now), type: "write.waiting", machineId: m, threadId: t, summary, data });
  if (row.steer_id !== null) await onSteer(service).waiting(tx, clock, row.steer_id, m);
}

/**
 * `tasks.queue_expiry`: the write, if still queued and not being sent, expires. One handed to the node before (`sent_ms`)
 * never expires here (the hub's expiry loop): the node may have it, and its flush sends it again when the
 * machine is back, the node answering for a run it has. Past its TTL it is said to wait for its machine instead
 * (`overdue`), and its job ends then.
 */
export async function expiryJob({ tx, clock, service }: Run, job: Job): Promise<void> {
  const { writeId } = job.data as { writeId?: string };
  if (writeId === undefined) return;
  const [row] = await tx<(Row & { sending_ms: string | null })[]>`select team_id, write_id, machine_id, thread_id, client_request_id, message, wake_id, queued_ms, expires_ms, mode, steer_id, steer_riders, sending_ms, sent_ms, overdue_ms from queued_writes where write_id = ${writeId} for update`;
  if (!row || row.overdue_ms !== null) return;
  if (row.machine_id.startsWith("launch:")) {
    if ((await tx`select 1 from leases where name like 'lead:%' and starts_with(${row.machine_id}, 'launch:' || holder || ':')
      and expires_at > statement_timestamp()`).length) {
      await addJob(tx, EXPIRY_JOB, { writeId }, 30);
      return;
    }
    const [parked] = await removeWrites(tx, tx`write_id = ${writeId}`);
    if (parked?.draft_id) await finishDraft(tx, parked.draft_id, "uncertain");
    return;
  }
  // A lead switch owns the write until the new generation can take it. Its time offline must not expire it.
  if ((await tx`select 1 from leads l where coalesce(l.thread_machine, l.machine_id) = ${row.machine_id} and l.thread_id = ${row.thread_id}
    and (l.switch_due in (1, 3) or (l.switch_due = 2 and ${row.sent_ms === null})
      or (l.switch_candidate is not null and exists (select 1 from threads t where t.machine_id = coalesce(l.thread_machine, l.machine_id)
        and t.thread_id = l.thread_id and t.data ->> 'asleep' = 'true'
        and coalesce(t.data ->> 'status', '') not in ('running', 'waiting'))))`).length) {
    await tx`update queued_writes set expires_ms = ${clock.now() + DEFAULT_TTL_MS} where write_id = ${writeId}`;
    await addJob(tx, EXPIRY_JOB, { writeId }, DEFAULT_TTL_MS / 1000);
    return;
  }
  // Being sent now: its flush ends it.
  if (row.sending_ms !== null && Number(row.sending_ms) >= clock.now()) {
    await addJob(tx, EXPIRY_JOB, { writeId }, SEND_TIMEOUT_MS / 1000);
    return;
  }
  if (Number(row.expires_ms) <= clock.now()) {
    if (row.sent_ms !== null) await overdue(service, tx, clock, row);
    else await expire(service, tx, clock, row, "ttl");
  } else await addJob(tx, EXPIRY_JOB, { writeId }, (Number(row.expires_ms) - clock.now()) / 1000);
}

/**
 * `tasks.queue_flush`: the machine's queue delivered in order, with no transaction held while the node answers.
 * Another instance's flush of the machine holds its lease, and this one ends.
 */
export const flushJob = outsideJob(async ({ team, service }, job) => {
  await flush(service, team, (job.data as { machineId: string }).machineId);
});

const TIMED_OUT = Symbol("timed out");
function within<T>(ms: number, p: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Delivers one machine's queue in order while it is linked, holding its lease; ends when the queue is empty or the machine away. */
async function flush(service: Service, team: string, machineId: string): Promise<void> {
  if (machineId.startsWith("launch:")) return;
  const { db, clock } = service;
  const lease = `queue:${machineId}`;
  const holder = `${service.instance.id}:${crypto.randomUUID()}`;
  const deferred = new Set<string>();
  /** Threads whose wake, or a person's own turn (../../leads/own_turn.ts), waits: a chat message goes ahead of it, into the turn it waits for. */
  const deferredWakes = new Set<string>();
  const payerWaits: string[] = [];
  let verified: { write: string; link: number; runs: RunInfo[] } | undefined;
  const deferredNow = new Set<string>();
  try {
    for (;;) {
      // Renewed before each write: another instance's flush of the machine waits it out, or ends.
      const step = await db.transaction(team, async (tx) => {
        if (!(await acquireLease(tx, lease, holder, FLUSH_LEASE_SECONDS))) {
          // Another instance flushes the machine: looked at again shortly, so a write it missed as it ended isn't left.
          await addJob(tx, FLUSH_JOB, { machineId }, RETRY_DELAY_MS / 1000);
          return { kind: "elsewhere" as const };
        }
        if ((await tx`select 1 from queued_writes where machine_id = ${machineId}
          and draft_id is null and (client_request_id like 'fleetd-wake:%' or client_request_id like 'fleetd-usage:%') limit 1`).length) await eventsFirst(tx);
        const [row] = await tx<(Row & { main_red_only: boolean | null; send_schedule: SendSchedule | null; draft_id: string | null })[]>`select team_id, write_id, machine_id, thread_id, client_request_id, message, wake_id, queued_ms, expires_ms, mode, steer_id, steer_riders, sending_ms, sent_ms, overdue_ms, main_red_only, send_schedule, draft_id from queued_writes q where machine_id = ${machineId}
          and (mode = 'now' or thread_id <> all(${tx.array([...deferred], "text")}))
          and (starts_with(client_request_id, ${chatRequestId("")}) or thread_id <> all(${tx.array([...deferredWakes], "text")}))
          and thread_id <> all(${tx.array([...deferredNow], "text")})
          and write_id <> all(${tx.array(payerWaits, "int8")})
          and not exists (select 1 from leads l where coalesce(l.thread_machine, l.machine_id) = q.machine_id and l.thread_id = q.thread_id
            and (l.switch_due in (1, 3) or (l.switch_due = 2 and q.sent_ms is null)
              or (l.switch_candidate is not null and exists (select 1 from threads t where t.machine_id = coalesce(l.thread_machine, l.machine_id)
                and t.thread_id = l.thread_id and t.data ->> 'asleep' = 'true'
                and coalesce(t.data ->> 'status', '') not in ('running', 'waiting')))))
          order by starts_with(client_request_id, 'fleetd-switch:') desc, write_id limit 1 for update`;
        if (!row) return { kind: "empty" as const };
        const legacyWake = !row.draft_id && row.client_request_id.startsWith("fleetd-wake:");
        if (legacyWake && await settleStoppedWake(tx, service, row)) return { kind: "next" as const };
        if (legacyWake && legacyDrafts(service).enabled) {
          const [lead] = await tx`select machine_id, project_id from leads where coalesce(thread_machine, machine_id) = ${machineId} and thread_id = ${row.thread_id}`;
          if (lead) row.draft_id = await adoptWrites(tx, service, { machineId: lead.machine_id, projectId: lead.project_id }, row.write_id) ?? null;
          if (row.draft_id && !(await tx`select 1 from queued_writes where write_id = ${row.write_id} and machine_id = ${machineId}`).length) return { kind: "next" as const };
        }
        const [draft] = row.draft_id ? await tx`select state, draft_retired, draft_event from workstreams where 'W' || n = ${row.draft_id}` : [];
        if (row.draft_id && (!draft?.draft_event || draft.state !== "open" || draft.draft_retired)) {
          await removeWrites(tx, tx`write_id = ${row.write_id}`);
          return { kind: "next" as const };
        }
        if (row.sent_ms !== null && draft?.draft_event && row.draft_id) {
          const thread = { machineId, threadId: row.thread_id };
          const run = sendRunId(thread, row.client_request_id);
          if (await accepted(tx, row, thread, run)) await delivered(tx, clock, row, run);
          else {
            await removeWrites(tx, tx`write_id = ${row.write_id}`);
            await finishDraft(tx, row.draft_id, "uncertain");
          }
          return { kind: "next" as const };
        }
        // One handed to the node before may have reached it: it goes again (the node answers for a run it has), never
        // expired as undelivered.
        if (Number(row.expires_ms) <= clock.now() && row.sent_ms === null) {
          await expire(service, tx, clock, row, "ttl");
          return { kind: "next" as const };
        }
        const link = await machineLink(tx, machineId);
        if (!link?.linked) return { kind: "away" as const };
        if (row.wake_id || row.steer_id) {
          const thread = { machineId, threadId: row.thread_id };
          const steer = row.steer_id ? { id: row.steer_id, riders: row.steer_riders ?? [] } : undefined;
          try {
            await onSteer(service).authorize(tx, thread, row.wake_id, steer);
          } catch (error) {
            if (!(error instanceof ToolError)) throw error;
            const runId = sendRunId(thread, row.client_request_id);
            if (row.sent_ms !== null && await accepted(tx, row, thread, runId)) await delivered(tx, clock, row, runId);
            else await expire(service, tx, clock, row, row.sent_ms === null ? "refused" : "revoked");
            return { kind: "next" as const };
          }
        }
        // Stored before the node can have it, so an instance that dies during the send still knows it may have gone.
        const request = row.client_request_id;
        const base = row.message;
        const retry = row.send_schedule?.retrySeq;
        const thread = { machineId, threadId: row.thread_id };
        if (request.startsWith(REDELIVERY)) {
          const run = sendRunId(thread, request);
          if (row.sent_ms === null && (verified?.write !== row.write_id || verified.link !== link.linkId)) {
            return { kind: "verify" as const, thread, write: row.write_id, link: link.linkId };
          }
          if (row.sent_ms !== null || !await onChat(service).redeliver?.(tx, thread, run, request.slice(REDELIVERY.length), verified?.runs ?? [])) {
            if (row.sent_ms !== null && await accepted(tx, row, thread, run)) await delivered(tx, clock, row, run);
            else await expire(service, tx, clock, row, row.sent_ms === null ? "refused" : "revoked");
            return { kind: "next" as const };
          }
        }
        if (retry !== undefined && row.sent_ms !== null) {
          await onChat(service).settleRetry?.(tx, clock, sendRunId(thread, request));
          await removeWrites(tx, tx`write_id = ${row.write_id}`);
          return { kind: "next" as const };
        }
        let planned = row.sent_ms === null && retry === undefined ? null : row.send_schedule;
        const schedule = onChat(service).schedule;
        if (row.sent_ms === null && schedule) {
          const opts = await schedule(tx, thread, sendRunId(thread, request), optsOf(row), link.capabilities, request);
          if (opts === "payer") {
            payerWaits.push(row.write_id);
            return { kind: "next" as const };
          }
          if (!opts) {
            (row.mode === "now" || request.startsWith("fleetd-switch:") ? deferredNow : request.startsWith("fleetd-wake:") || request.startsWith("own:") ? deferredWakes : deferred).add(row.thread_id);
            return { kind: "next" as const };
          }
          if (opts.leadGroup || opts.claudeAccount || opts.modelAccount) planned = { ...planned, ...opts };
        }
        if (retry !== undefined && !(await onChat(service).claimRetry?.(tx, thread, retry, sendRunId(thread, request)))) {
          await removeWrites(tx, tx`write_id = ${row.write_id}`);
          return { kind: "next" as const };
        }
        const prepare = onChat(service).prepare;
        if (prepare && row.sent_ms === null && (request.startsWith(chatRequestId("")) || request.startsWith("fleetd-wake:"))) {
          const run = sendRunId({ machineId, threadId: row.thread_id }, request);
          row.message = await prepare(tx, clock.now(), run, request, base, row.main_red_only);
          if (row.main_red_only && row.message === base) {
            await removeWrites(tx, tx`write_id = ${row.write_id}`);
            return { kind: "next" as const };
          }
        }
        const account = planned?.modelAccount?.account ?? planned?.claudeAccount;
        if (account && machineId !== RUNNER_ID && row.sent_ms === null) {
          await setThreadAccountKey(tx, machineId, row.thread_id, modelAccountKey(planned?.modelAccount?.provider ?? "claude", account));
        }
        await tx`update queued_writes set message = ${row.message}, send_schedule = ${planned}, sending_ms = ${clock.now() + SEND_TIMEOUT_MS * 2}, sent_ms = ${clock.now()} where write_id = ${row.write_id}`;
        if (row.send_schedule?.followWait) await clearFollowWait(tx, clock, row.send_schedule.followWait);
        const startRetry = planned?.retrySeq !== undefined && row.message === base && link.capabilities.includes("lead_group");
        return { kind: "send" as const, row, base, opts: { ...optsOf(row), ...planned, ...(startRetry ? { startRetry: true as const } : {}), ...(draft?.draft_event ? { draftReceipt: true as const } : {}) } };
      });
      if (step.kind === "elsewhere" || step.kind === "empty" || step.kind === "away") return;
      if (step.kind === "next") continue;
      if (step.kind === "verify") {
        const runs = await executors(service).views.runs(team, step.thread).catch(() => []);
        verified = { write: step.write, link: step.link, runs };
        continue;
      }
      const { row } = step;
      let result: Awaited<ReturnType<Sender>> | typeof TIMED_OUT | Error;
      try {
        result = await within(SEND_TIMEOUT_MS, sender(service).send(service, team, { machineId, threadId: row.thread_id }, row.message, row.client_request_id, step.opts));
      } catch (error) {
        result = error as Error;
      }
      const ended = await db.transaction(team, async (tx) => {
        const legacyWake = !row.draft_id && row.client_request_id.startsWith("fleetd-wake:");
        // The switch and the lead follower can already hold the events counter when they lock the lead.
        // Take it before the write and linkedAccepted's lead update, not at write.delivered afterwards.
        await eventsFirst(tx);
        // A late acknowledgement of the old session must not delete or expire its replacement's write.
        if (!(await tx`select 1 from queued_writes where write_id = ${row.write_id} and machine_id = ${machineId} and thread_id = ${row.thread_id} for update`).length) return "next";
        // Retirement reconciles an in-flight send against the stopped session's completed runs.
        if ((await tx`select 1 from leads where coalesce(thread_machine, machine_id) = ${machineId} and thread_id = ${row.thread_id} and switch_due in (1, 3)`).length) return "next";
        // Lost the connection mid-send, or refused by a node that has since gone: it waits for the machine again.
        const lost = result instanceof WriteError && result.kind === "MachineNotConnected";
        if (step.opts.retrySeq !== undefined) {
          const uncertain = result === TIMED_OUT || (result instanceof Error && (!lost || (result as WriteError).handed));
          const run = sendRunId({ machineId, threadId: row.thread_id }, row.client_request_id);
          await onChat(service).settleRetry?.(tx, clock, run, uncertain ? undefined : step.opts.retrySeq);
          if (uncertain) {
            await removeWrites(tx, tx`write_id = ${row.write_id}`);
            return "next";
          }
        }
        const away = result instanceof Error && (lost || (await machineLink(tx, machineId))?.linked !== true);
        // Timed out, or refused by a node that went: it may have it all the same, and keeps `sent_ms`.
        if (result === TIMED_OUT || away) {
          if (step.opts.draftReceipt && row.draft_id && (!lost || (result as WriteError).handed)) {
            await removeWrites(tx, tx`write_id = ${row.write_id}`);
            await finishDraft(tx, row.draft_id, "uncertain");
            return "next";
          }
          await tx`update queued_writes set sending_ms = null where write_id = ${row.write_id}`;
          // It never left: as unsent as before, and its expiry job (which runs until its TTL) expires it then.
          if (lost && !(result as WriteError).handed && row.sent_ms === null) {
            await tx`update queued_writes set sent_ms = null, message = ${step.base} where write_id = ${row.write_id}`;
            if (legacyWake && await stopLegacyWrites(tx, service, row.write_id)) return "next";
            if (row.message !== step.base) {
              const run = sendRunId({ machineId, threadId: row.thread_id }, row.client_request_id);
              await onChat(service).requeue?.(tx, run, row.client_request_id);
            }
          }
          return away ? "away" : "retry";
        }
        if (result instanceof Error) {
          console.warn(`write queue: the node on ${machineId} refused a queued message to ${row.thread_id}: ${result.message}`);
          await expire(service, tx, clock, row, "refused", result instanceof WriteError ? result : new WriteError("NodeRequestFailed", result.message));
          return "next";
        }
        if (row.mode === "now" && result.sendNow === "stopped") {
          const thread = { machineId, threadId: row.thread_id };
          await onStopped(service).stopped(tx, thread, result.runId ?? sendRunId(thread, row.client_request_id));
        }
        const thread = { machineId, threadId: row.thread_id };
        await onChat(service).accepted?.(tx, thread, sendRunId(thread, row.client_request_id));
        await delivered(tx, clock, row, result.runId);
        return "next";
      });
      if (ended === "away") return;
      if (ended === "retry") await Bun.sleep(RETRY_DELAY_MS);
    }
  } finally {
    await db.transaction(team, (tx) => releaseLease(tx, lease, holder)).catch(() => {});
  }
}
