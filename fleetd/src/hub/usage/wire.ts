// The usage layer over the real hub: who owns a thread, which Claude account
// it runs on, the write queue's "continue", and the machine's login from its runner. `usage(hub)` is the seam.
import type { HubEvent, LoginKind, TaskId } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { bindUnlistedUsageInputs } from "../chat/flow.ts";
import { ClaudeAccountStore, whoseForTask } from "../claude_accounts/index.ts";
import { accountFromKey, modelAccountKey } from "../../shared/account_key.ts";
import { CAP_ACCOUNT_SLOTS } from "../../shared/node_link.ts";
import { endpointName } from "../connections/index.ts";
import { current } from "../leads/payer.ts";
import { setRoomReader, windowsRoom } from "../claude_accounts/room.ts";
import type { Room } from "../claude_accounts/setup.ts";
import { link } from "../link/server.ts";
import { executors, READ_TIMEOUT_MS } from "../executor/index.ts";
import { SIGNED_IN_LINE } from "../leads/cut_off.ts";
import { leads } from "../leads/index.ts";
import { threadMachineOf } from "../leads/stored.ts";
import { queuePorts } from "../leads/seams.ts";
import { runningLogin } from "../leads/usage.ts";
import { localUsageKey, ModelAccountStore, providerFor } from "../model_accounts/index.ts";
import { prompts } from "../prompts/store.ts";
import { reviewCanResume } from "../reviews/run.ts";
import { events, type WaitResult } from "../store/events.ts";
import { parseMs } from "../store/time.ts";
import { ENDED_STATES, TaskRecords } from "../tasks/records.ts";
import { isCreditsGoneMessage } from "./classify.ts";
import { heldOn } from "./ran_on.ts";
import { type Reading, REPLAYED, Usage } from "./service.ts";
import { loginKey, type Owner, type ThreadKey, type UsageState } from "./state.ts";

/** `RunnerInfo.loginKind`: "subscription", "api_key", "token" (a gateway with its own base URL) or "none". */
export function loginKindOf(runnerLoginKind: string | undefined): LoginKind {
  switch (runnerLoginKind) {
    case "subscription":
      return "subscription";
    case "api_key":
      return "api_key";
    case "token":
      return "custom_base_url";
    default:
      return "unknown";
  }
}

/** setTimeout's longest wait; a longer one sleeps again. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Resolves after `ms`, or never once the hub stops. */
function hubSleep(hub: Hub, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const signal = hub.shutdown.signal;
    if (signal.aborted) return;
    const step = Math.min(ms, MAX_TIMER_MS);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      if (ms > step) void hubSleep(hub, ms - step).then(resolve);
      else resolve();
    }, step);
    const stop = () => clearTimeout(timer);
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** The thread is a lead's current one. */
function isLeadThread(hub: Hub, machineId: string, threadId: string): boolean {
  try {
    return leads(hub)
      .records.leadsList()
      .some((l) => threadMachineOf(l) === machineId && l.threadId === threadId && !leads(hub).records.handingOff(l.projectRef));
  } catch (error) {
    console.warn("usage: listing leads failed:", error);
    return false;
  }
}

function ownerOf(hub: Hub, thread: ThreadKey): Owner | undefined {
  try {
    const stored = TaskRecords.byThread(hub.db.conn, thread);
    if (stored) {
      const task = stored.task;
      if (task.threadRef?.machineId !== thread.machineId || task.threadRef.threadId !== thread.threadId) return undefined;
      if (task.recovery?.mode === "fresh" && task.recovery.nextAt !== undefined) return undefined;
      return { kind: task.kind, taskId: task.taskId };
    }
  } catch (error) {
    console.warn("usage: reading a thread's task failed:", error);
  }
  return isLeadThread(hub, thread.machineId, thread.threadId) ? { kind: "lead" } : undefined;
}

function accountOf(hub: Hub, thread: ThreadKey): string | undefined {
  try {
    // As recorded: Claude's `hub` or person id, another provider's under its name (`google:hub`).
    return runningLogin(hub, thread).account;
  } catch (error) {
    console.warn("usage: reading a thread's Claude account failed:", error);
    return undefined;
  }
}

function roomOn(hub: Hub, u: Usage, key: string, connectedAt?: string): Room | undefined {
  const reading = windowsRoom(link(hub).accountLimits(), key, hub.clock.now(), connectedAt);
  const paused = u.limited(key);
  if (!paused) return reading;
  const until = [reading?.until, paused.until].filter(Boolean).sort().at(-1);
  return { ...reading, limited: true, ...(until ? { until } : {}) };
}

/**
 * Whether the thread's next turn would go on another account of whoever pays for it, one not at a limit on
 * its machine: a task's, its order's starter's; a lead's, whoever its turns have been. Only where the node takes each
 * turn's account (CAP_ACCOUNT_SLOTS); a thread on the machine's own login stays as it is.
 */
function movesOn(hub: Hub, thread: ThreadKey): boolean {
  try {
    if (!link(hub).can(thread.machineId, CAP_ACCOUNT_SLOTS)) return false;
    const store = new ClaudeAccountStore(hub.db);
    const was = store.threadAccountKey(thread.machineId, thread.threadId);
    if (was === undefined) return false;
    const account = accountFromKey(was.slice(was.indexOf(":") + 1));
    if (account?.kind !== "person") return false;
    const provider = was.includes(":") ? providerFor(was.split(":")[0]) : undefined;
    const setup = provider ? new ModelAccountStore(hub.db, provider).setup() : store.setup();
    if (!setup.room(account, thread.machineId)?.limited) return false;
    const task = TaskRecords.byThread(hub.db.conn, thread)?.task;
    const payer = task ? whoseForTask(hub.db, setup, task.workstreamId) : current(hub, thread);
    const on = setup.runsOn(payer, thread.machineId, was);
    return on.kind === "account" && modelAccountKey(setup.provider, on.account) !== was && !setup.room(on.account, thread.machineId)?.limited;
  } catch (error) {
    console.warn("usage: reading a thread's next account failed:", error);
    return false;
  }
}

const REPLAY_TYPES = REPLAYED.map((t) => `'${t}'`).join(", ");
const UA_EXPR = `CASE WHEN json_type(data, '$.data.usageAccount') = 'text' THEN json_extract(data, '$.data.usageAccount') END`;
const MODEL_EXPR = `CASE WHEN json_type(data, '$.data.model') = 'text' THEN json_extract(data, '$.data.model') END`;
const TID_EXPR = `json_extract(data, '$.threadId')`;
const MARKER_WHERE = `type IN ('thread.usage_limited', 'usage.breaker', 'usage.resumed')
    OR (type = 'thread.interrupted' AND json_extract(data, '$.data.reason') = 'usage_stopped')
    OR (type = 'thread.failed' AND json_extract(data, '$.data.error.class') IN ('invalid_request', 'other') AND json_type(data, '$.data.error.message') = 'text')`;

const REPLAY_SQL = `SELECT seq, type, machine_id AS machineId, ${TID_EXPR} AS threadId, json_extract(data, '$.at') AS at,
    ${UA_EXPR} AS usageAccount,
    ${MODEL_EXPR} AS model,
    CASE WHEN seq IN (
      SELECT seq FROM events INDEXED BY events_usage_markers
      WHERE (${MARKER_WHERE}) AND seq > ?1 ORDER BY seq LIMIT ?2
    ) THEN data END AS full
  FROM events INDEXED BY events_usage_pages
  WHERE type IN (${REPLAY_TYPES}) AND seq > ?1 ORDER BY seq LIMIT ?2`;

function replayPage(hub: Hub, after: number, limit: number): WaitResult {
  const rows = hub.db.all<{
    seq: number;
    type: HubEvent["type"];
    machineId: string | null;
    threadId: string | null;
    at: string;
    usageAccount: string | null;
    model: string | null;
    full: string | null;
  }>(REPLAY_SQL, [after, limit + 1]);
  const more = rows.length > limit;
  if (more) rows.pop();
  const page = rows.map(({ seq, type, machineId, threadId, at, usageAccount, model, full }): HubEvent =>
    full === null
      ? { seq, type, at, machineId: machineId ?? undefined, threadId: threadId ?? undefined, summary: "", data: { usageAccount, model } }
      : { ...JSON.parse(full), seq },
  );
  const last = page.at(-1)?.seq ?? after;
  return { events: page, more, cursor: more ? last : Math.max(last, events(hub).head()) };
}

type ReplayTuple = { machineId: string; ua: string | null; model: string | null };

function findFirstMarkerSeq(hub: Hub): number {
  let after = 0;
  for (;;) {
    const rows = hub.db.all<{ seq: number; type: string; msg: string | null }>(
      `SELECT seq, type, CASE WHEN type = 'thread.failed' THEN json_extract(data, '$.data.error.message') END AS msg
       FROM events INDEXED BY events_usage_markers
       WHERE (${MARKER_WHERE}) AND seq > ?1
       ORDER BY seq LIMIT 200`,
      [after],
    );
    if (rows.length === 0) return Infinity;
    for (const row of rows) {
      if (row.type !== "thread.failed" || isCreditsGoneMessage(row.msg)) return row.seq;
    }
    after = rows.at(-1)!.seq;
  }
}

function one<T>(hub: Hub, sql: string, params: (string | number)[] = []): T | undefined {
  return (hub.db.conn.query<T, (string | number)[]>(sql).get(...params) ?? undefined) as T | undefined;
}

function distinctReplayTuples(hub: Hub): ReplayTuple[] {
  const where = `type IN (${REPLAY_TYPES})`;
  const tuples: ReplayTuple[] = [];
  let lastM: string | null = null;
  for (;;) {
    const mRow: { m: string } | undefined = lastM === null
      ? one<{ m: string }>(hub, `SELECT machine_id AS m FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id IS NOT NULL ORDER BY machine_id LIMIT 1`)
      : one<{ m: string }>(hub, `SELECT machine_id AS m FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id > ?1 ORDER BY machine_id LIMIT 1`, [lastM]);
    if (!mRow) break;
    const m: string = mRow.m;
    lastM = m;
    const uas: (string | null)[] = [];
    if (one(hub, `SELECT 1 FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id = ?1 AND ${UA_EXPR} IS NULL LIMIT 1`, [m])) {
      uas.push(null);
    }
    let lastUa: string | null = null;
    for (;;) {
      const uaRow: { ua: string } | undefined = lastUa === null
        ? one<{ ua: string }>(hub, `SELECT ${UA_EXPR} AS ua FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id = ?1 AND ${UA_EXPR} >= '' ORDER BY ${UA_EXPR} LIMIT 1`, [m])
        : one<{ ua: string }>(hub, `SELECT ${UA_EXPR} AS ua FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id = ?1 AND ${UA_EXPR} > ?2 ORDER BY ${UA_EXPR} LIMIT 1`, [m, lastUa]);
      if (!uaRow) break;
      uas.push(uaRow.ua);
      lastUa = uaRow.ua;
    }
    for (const ua of uas) {
      const uaCond = ua === null ? `${UA_EXPR} IS NULL` : `${UA_EXPR} = ?2`;
      const uaArgs: string[] = ua === null ? [m] : [m, ua];
      if (one(hub, `SELECT 1 FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id = ?1 AND ${uaCond} AND ${MODEL_EXPR} IS NULL LIMIT 1`, uaArgs)) {
        tuples.push({ machineId: m, ua, model: null });
      }
      let lastModel: string | null = null;
      for (;;) {
        const modelRow: { model: string } | undefined = lastModel === null
          ? one<{ model: string }>(hub, `SELECT ${MODEL_EXPR} AS model FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id = ?1 AND ${uaCond} AND ${MODEL_EXPR} >= '' ORDER BY ${MODEL_EXPR} LIMIT 1`, uaArgs)
          : one<{ model: string }>(hub, `SELECT ${MODEL_EXPR} AS model FROM events INDEXED BY events_usage_replay WHERE ${where} AND machine_id = ?1 AND ${uaCond} AND ${MODEL_EXPR} > ?${uaArgs.length + 1} ORDER BY ${MODEL_EXPR} LIMIT 1`, [...uaArgs, lastModel]);
        if (!modelRow) break;
        tuples.push({ machineId: m, ua, model: modelRow.model });
        lastModel = modelRow.model;
      }
    }
  }
  return tuples;
}

function hasEventBefore(hub: Hub, type: HubEvent["type"], maxSeq: number): boolean {
  return maxSeq === Infinity
    ? one(hub, `SELECT 1 FROM events WHERE type = ?1 LIMIT 1`, [type]) !== undefined
    : one(hub, `SELECT 1 FROM events WHERE type = ?1 AND seq <= ?2 LIMIT 1`, [type, maxSeq]) !== undefined;
}

function tupleWhere(t: ReplayTuple): { cond: string; args: (string | number)[] } {
  const args: (string | number)[] = [t.machineId];
  let cond = `type IN (${REPLAY_TYPES}) AND machine_id = ?1`;
  if (t.ua === null) cond += ` AND ${UA_EXPR} IS NULL`;
  else {
    args.push(t.ua);
    cond += ` AND ${UA_EXPR} = ?${args.length}`;
  }
  if (t.model === null) cond += ` AND ${MODEL_EXPR} IS NULL`;
  else {
    args.push(t.model);
    cond += ` AND ${MODEL_EXPR} = ?${args.length}`;
  }
  return { cond, args };
}

function replayFast(hub: Hub, state: UsageState, replayAccounts?: Map<string, string>): { cursor: number; done: boolean } | undefined {
  const firstMarker = findFirstMarkerSeq(hub);
  if (firstMarker <= 1) return undefined;
  const done = firstMarker === Infinity;
  const maxSeq = done ? Infinity : firstMarker - 1;
  const cursor = done ? events(hub).head() : maxSeq;
  if (cursor <= 0) return { cursor: 0, done };

  const accounts = replayAccounts ?? new Map<string, string>();
  const tuples = distinctReplayTuples(hub);
  if (tuples.length === 0) return { cursor, done };

  // Fast path A: no thread.started, failed, interrupted, or account overrides before the end -> every tuple is a completed login.
  const hasStarted = hasEventBefore(hub, "thread.started", maxSeq);
  if (!hasStarted && accounts.size === 0 && done && !hasEventBefore(hub, "thread.failed", maxSeq) && !hasEventBefore(hub, "thread.interrupted", maxSeq)) {
    for (const t of tuples) {
      const acc = t.ua ?? localUsageKey(t.model ?? undefined);
      if (acc === undefined) {
        state.seedLogin(t.machineId);
        continue;
      }
      const { cond, args } = tupleWhere(t);
      if (one(hub, `SELECT 1 FROM events INDEXED BY events_usage_replay WHERE ${cond} AND ${TID_EXPR} IS NULL LIMIT 1`, args)) {
        state.seedLogin(t.machineId);
      }
      if (one(hub, `SELECT 1 FROM events INDEXED BY events_usage_replay WHERE ${cond} AND ${TID_EXPR} IS NOT NULL LIMIT 1`, args)) {
        state.seedLogin(loginKey(t.machineId, acc));
      }
    }
    return { cursor, done: true };
  }

  // Group tuples by machine and detect whether any two tuples on a machine can map to the same login.
  const byMachine = new Map<string, ReplayTuple[]>();
  for (const t of tuples) {
    let list = byMachine.get(t.machineId);
    if (!list) byMachine.set(t.machineId, (list = []));
    list.push(t);
  }
  const overrideMachines = new Set<string>();
  for (const key of accounts.keys()) {
    const sep = key.indexOf("\0");
    if (sep > 0) overrideMachines.add(key.slice(0, sep));
  }

  const CHUNK = 500;
  for (const [machineId, mTuples] of byMachine) {
    let collides = overrideMachines.has(machineId);
    if (!collides) {
      const seenAcc = new Set<string | undefined>();
      for (const t of mTuples) {
        const acc = t.ua ?? localUsageKey(t.model ?? undefined);
        if (seenAcc.has(acc)) {
          collides = true;
          break;
        }
        seenAcc.add(acc);
      }
    }

    let machineNullSeeded = false;
    const checkNullTid = (cond: string, args: (string | number)[]) => {
      if (machineNullSeeded) return;
      const seqClause = done ? "" : ` AND seq <= ?${args.length + 1}`;
      const qArgs = done ? args : [...args, maxSeq];
      if (one(hub, `SELECT 1 FROM events INDEXED BY events_usage_replay WHERE ${cond} AND ${TID_EXPR} IS NULL AND type = 'thread.completed'${seqClause} LIMIT 1`, qArgs)) {
        state.seedLogin(machineId);
        machineNullSeeded = true;
      }
    };

    if (!collides) {
      for (const t of mTuples) {
        const acc = t.ua ?? localUsageKey(t.model ?? undefined);
        const login = loginKey(machineId, acc);
        const { cond, args } = tupleWhere(t);
        checkNullTid(cond, args);
        const seqClause = done ? "" : ` AND seq <= ?${args.length + 1}`;
        const qArgs = done ? args : [...args, maxSeq];
        const rows = hub.db.all<{ ev: number; seen: number }>(
          `SELECT MAX(seq * 2 + (type = 'thread.started')) AS ev,
                  MAX(type IN ('thread.started', 'thread.completed')) AS seen
           FROM events INDEXED BY events_usage_replay
           WHERE ${cond} AND ${TID_EXPR} IS NOT NULL${seqClause}
           GROUP BY ${TID_EXPR}`,
          qArgs,
        );
        let loginSeen = false;
        const openSeqs: number[] = [];
        for (const r of rows) {
          if (r.seen) loginSeen = true;
          if ((r.ev & 1) === 1) openSeqs.push((r.ev - 1) / 2);
        }
        if (loginSeen) state.seedLogin(login);
        for (let i = 0; i < openSeqs.length; i += CHUNK) {
          const slice = openSeqs.slice(i, i + CHUNK);
          const placeholders = slice.map((_, idx) => `?${idx + 1}`).join(", ");
          const openRows = hub.db.all<{ tid: string | null; at: string }>(
            `SELECT ${TID_EXPR} AS tid, json_extract(data, '$.at') AS at FROM events WHERE seq IN (${placeholders})`,
            slice,
          );
          for (const r of openRows) {
            if (r.tid !== null) state.seedLogin(login, r.tid, parseMs(r.at) ?? 0);
          }
        }
      }
    } else {
      const candidateBySeq = new Map<number, { isStart: boolean; seen: boolean }>();
      for (const t of mTuples) {
        const { cond, args } = tupleWhere(t);
        checkNullTid(cond, args);
        const seqClause = done ? "" : ` AND seq <= ?${args.length + 1}`;
        const qArgs = done ? args : [...args, maxSeq];
        const rows = hub.db.all<{ ev: number; seen: number }>(
          `SELECT MAX(seq * 2 + (type = 'thread.started')) AS ev,
                  MAX(type IN ('thread.started', 'thread.completed')) AS seen
           FROM events INDEXED BY events_usage_replay
           WHERE ${cond} AND ${TID_EXPR} IS NOT NULL${seqClause}
           GROUP BY ${TID_EXPR}`,
          qArgs,
        );
        for (const r of rows) {
          const isStart = (r.ev & 1) === 1;
          const seq = (r.ev - (r.ev & 1)) / 2;
          candidateBySeq.set(seq, { isStart, seen: r.seen === 1 });
        }
      }
      const seqs = [...candidateBySeq.keys()];
      const latestByLoginThread = new Map<string, { login: string; tid: string; seq: number; isStart: boolean; atMs: number }>();
      for (let i = 0; i < seqs.length; i += CHUNK) {
        const slice = seqs.slice(i, i + CHUNK);
        const placeholders = slice.map((_, idx) => `?${idx + 1}`).join(", ");
        const details = hub.db.all<{ seq: number; tid: string | null; at: string; ua: string | null; model: string | null }>(
          `SELECT seq, ${TID_EXPR} AS tid, json_extract(data, '$.at') AS at, ${UA_EXPR} AS ua, ${MODEL_EXPR} AS model
           FROM events WHERE seq IN (${placeholders})`,
          slice,
        );
        for (const d of details) {
          if (d.tid === null) continue;
          const meta = candidateBySeq.get(d.seq)!;
          const acc = d.ua ?? accounts.get(`${machineId}\0${d.tid}`) ?? localUsageKey(d.model ?? undefined);
          const login = loginKey(machineId, acc);
          if (meta.seen) state.seedLogin(login);
          const key = `${login}\0${d.tid}`;
          const prev = latestByLoginThread.get(key);
          if (!prev || d.seq > prev.seq) {
            latestByLoginThread.set(key, { login, tid: d.tid, seq: d.seq, isStart: meta.isStart, atMs: meta.isStart ? (parseMs(d.at) ?? 0) : 0 });
          }
        }
      }
      for (const entry of latestByLoginThread.values()) {
        if (entry.isStart) state.seedLogin(entry.login, entry.tid, entry.atMs);
      }
    }
  }

  return { cursor, done };
}

/** The hub's usage layer: `usage(hub).gate(machineId)`. Its loops (loops.ts) replay and follow the log. */
export const usage = (hub: Hub): Usage =>
  hub.area(
    "usage",
    (h) => {
      const meter = new Usage({
        events: events(h),
        replayPage: (after, limit) => replayPage(h, after, limit),
        replayFast: (state, replayAccounts) => replayFast(h, state, replayAccounts),
        endpointName: (account) => endpointName(h.db.conn, account),
        clock: h.clock,
        sleep: (ms) => hubSleep(h, ms),
        ownerOf: (thread) => ownerOf(h, thread),
        probeQueued: (thread) => {
          const task = TaskRecords.byThread(h.db.conn, thread)?.task;
          return task?.state === "queued" && !!task.parked && task.threadRef?.threadId === thread.threadId && task.threadRef.machineId === thread.machineId;
        },
        accountOf: (thread) => accountOf(h, thread),
        heldOn: (key, machineId) => heldOn(h, key, machineId),
        allAccounts: () => {
          try {
            const keys = new ClaudeAccountStore(h.db).allThreadAccountKeys();
            const local = h.db.all<{ machine_id: string; thread_id: string; model: string | null }>(
              `SELECT machine_id, thread_id, json_extract(data, '$.model') AS model FROM threads t
               WHERE NOT EXISTS (SELECT 1 FROM thread_accounts a WHERE a.machine_id = t.machine_id AND a.thread_id = t.thread_id)
               AND json_valid(data) AND json_type(data, '$.model') = 'text'`,
            );
            for (const row of local) {
              const key = localUsageKey(row.model ?? undefined);
              if (key) keys.set(`${row.machine_id}\0${row.thread_id}`, key);
            }
            return keys;
          } catch {
            return new Map<string, string>();
          }
        },
        stillParked: (p) => {
          if (p.kind === "lead") return isLeadThread(h, p.thread.machineId, p.thread.threadId);
          if (p.taskId === undefined) return false;
          try {
            const stored = TaskRecords.get(h.db.conn, p.taskId as TaskId);
            if (!stored || ENDED_STATES.includes(stored.task.state)) return false;
            const task = stored.task;
            if (task.threadRef?.threadId !== p.thread.threadId || task.threadRef.machineId !== p.thread.machineId) return false;
            if (task.recovery?.mode === "fresh" && task.recovery.nextAt !== undefined) return false;
            return task.kind !== "review" || reviewCanResume(h.db, task.taskId);
          } catch (error) {
            console.warn("usage: reading a task failed:", error);
            return false;
          }
        },
        movesOn: (thread) => movesOn(h, thread),
        // An order waiting for its payer's limit to reset looks again (lead_wakes.ts `wakeOwed`).
        lifted: () => {
          const area = leads(h);
          for (const lead of area.records.leadsList()) area.wakes.wakeOwed(lead.projectRef);
        },
        sendContinue: async (thread, id, queueTask) => {
          if (queueTask) return "queued";
          // A lead whose next turn starts a fresh session (its account moved, on a node that keeps a session on one)
          // goes on as any wake of its does; a check's own turn is sent straight, as wakes wait until it is through.
          const lead = leads(h).records.leadByThread(thread.machineId, thread.threadId);
          if (lead && meter.hold(thread) === undefined && leads(h).freshDue(lead.projectRef)) {
            leads(h).wakes.trigger(lead.projectRef, { kind: "line", line: "cut_off", text: SIGNED_IN_LINE });
            return;
          }
          const message = prompts(h.db).forThread(thread.machineId, thread.threadId).render("usage.continue", {});
          bindUnlistedUsageInputs(h, thread, id);
          await queuePorts(h).send(thread, message, id);
        },
      });
      setRoomReader(h.db, (key, _machine, connectedAt) => roomOn(h, meter, key, connectedAt));
      return meter;
    },
  );

/** The machine's login, from its runner; an error (with the executor's message) when the machine is offline. */
export async function readLogin(hub: Hub, machineId: string): Promise<Reading> {
  try {
    const out = await executors(hub).call(machineId, "read", { op: "runner_info" }, READ_TIMEOUT_MS);
    if (out.kind !== "runner_info") return { error: "the node sent no runner info" };
    return { login: loginKindOf(out.loginKind) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
