// The usage layer over the real hub: who owns a thread, which Claude account
// it runs on, the write queue's "continue", and the machine's login from its runner. `usage(hub)` is the seam.
import type { HubEvent, LoginKind, TaskId } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { bindUnlistedUsageInputs } from "../chat/flow.ts";
import { ClaudeAccountStore, whoseForTask } from "../claude_accounts/index.ts";
import { accountFromKey, modelAccountKey } from "../../shared/account_key.ts";
import { CAP_ACCOUNT_SLOTS } from "../../shared/node_link.ts";
import { current } from "../leads/payer.ts";
import { setRoomReader, windowsRoom } from "../claude_accounts/room.ts";
import type { Room } from "../claude_accounts/setup.ts";
import { link } from "../link/server.ts";
import { executors, READ_TIMEOUT_MS } from "../executor/index.ts";
import { leads } from "../leads/index.ts";
import { threadMachineOf } from "../leads/stored.ts";
import { queuePorts } from "../leads/seams.ts";
import { runningLogin } from "../leads/usage.ts";
import { localUsageKey, ModelAccountStore, providerFor } from "../model_accounts/index.ts";
import { prompts } from "../prompts/store.ts";
import { reviewCanResume } from "../reviews/run.ts";
import { events, type WaitResult } from "../store/events.ts";
import { ENDED_STATES, TaskRecords } from "../tasks/records.ts";
import { type Reading, REPLAYED, Usage } from "./service.ts";
import type { Owner, ThreadKey } from "./state.ts";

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

const REPLAY_SQL = `SELECT seq, type, machine_id AS machineId, json_extract(data, '$.threadId') AS threadId, json_extract(data, '$.at') AS at,
    CASE WHEN json_type(data, '$.data.usageAccount') = 'text' THEN json_extract(data, '$.data.usageAccount') END AS usageAccount,
    CASE WHEN json_type(data, '$.data.model') = 'text' THEN json_extract(data, '$.data.model') END AS model,
    CASE WHEN type NOT IN ('thread.started', 'thread.completed') THEN data END AS full
  FROM events INDEXED BY events_usage_replay
  WHERE type IN ('${REPLAYED.join("', '")}') AND seq > ?1 ORDER BY seq LIMIT ?2`;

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

/** The hub's usage layer: `usage(hub).gate(machineId)`. Its loops (loops.ts) replay and follow the log. */
export const usage = (hub: Hub): Usage =>
  hub.area(
    "usage",
    (h) => {
      const meter = new Usage({
        events: events(h),
        replayPage: (after, limit) => replayPage(h, after, limit),
        clock: h.clock,
        sleep: (ms) => hubSleep(h, ms),
        ownerOf: (thread) => ownerOf(h, thread),
        probeQueued: (thread) => {
          const task = TaskRecords.byThread(h.db.conn, thread)?.task;
          return task?.state === "queued" && !!task.parked && task.threadRef?.threadId === thread.threadId && task.threadRef.machineId === thread.machineId;
        },
        accountOf: (thread) => accountOf(h, thread),
        allAccounts: () => {
          try {
            const keys = new ClaudeAccountStore(h.db).allThreadAccountKeys();
            const local = h.db.all<{ machine_id: string; thread_id: string; model: string | null }>(
              `SELECT machine_id, thread_id, json_extract(data, '$.model') AS model FROM threads t
               WHERE NOT EXISTS (SELECT 1 FROM thread_accounts a WHERE a.machine_id = t.machine_id AND a.thread_id = t.thread_id)
               AND json_valid(data)`,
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
