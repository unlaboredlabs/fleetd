// What a session said: thread_tail, actions_list (the hub's executor/tools.ts) and agent_work (its agents/tools.ts).
// None of it is rows: the instance holding the machine's socket follows the session in memory, as the hub's Views
// do, and any instance asks it (`executors(service).views`, src/tasks/executor/views.ts). So these are `outside`
// tools: a short transaction reads the grants and what is kept of the machine and the thread, and the read on the
// machine runs with no transaction open.
//
// The hub's refusals for an executor's failure (fleetd/hub/executor/rules, hub/api/refusals) and agent_work's paging
// (fleetd/hub/agents/paging) are imported.
import type { ActionsListInput, ActionsListOutput, AgentWorkInput, AgentWorkOutput, ThreadRef, ThreadTailInput, ThreadTailOutput } from "fleetd/contracts";
import { cursorOf, fitPage, parseCursor, stepOf, WORK_PAGE_MAX_BYTES } from "fleetd/hub/agents/paging";
import { cap, clip, offline, unknownThread } from "fleetd/hub/api/refusals";
import { fromExecutor } from "fleetd/hub/executor/rules";
import { toThread } from "fleetd/hub/executor/shell_mapper";
import { ToolError } from "fleetd/shared/errors";
import { type Call, requireRole, type Tx } from "../../area.ts";
import { requireSharedSession } from "../../artifacts/memory_sessions.ts";
import { executors } from "../executor/index.ts";
import { liveSince, thread } from "../executor/store.ts";
import { keptWork } from "../kept.ts";
import { freshness, markStale } from "./fresh.ts";

type Outside = Omit<Call, "tx">;

/** A tail message's longest text. */
const TAIL_TEXT = 2000;

export { fromExecutor };

/**
 * A transcript is read from its machine, not from a row. So that a session the viewer may not read is refused as one
 * that isn't there, whoever a bot is hidden from needs the session's row, which is hidden with its bot.
 */
export async function requireSeenSession(tx: Tx, r: ThreadRef): Promise<void> {
  await requireSharedSession(tx, r);
  const [row] = await tx<{ seen: boolean }[]>`select current_setting('fleetd.hidden') = '{}' or exists (select 1 from threads where machine_id = ${r.machineId} and thread_id = ${r.threadId}) as seen`;
  if (!row?.seen) throw unknownThread(r);
}

async function onMachine<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw fromExecutor(error);
  }
}

export async function threadTail({ service, team, caller, clock }: Outside, input: ThreadTailInput): Promise<ThreadTailOutput> {
  requireRole(caller, "read", input.machineId);
  const r: ThreadRef = { machineId: input.machineId, threadId: input.threadId };
  const n = Math.max(0, input.n ?? 10);
  const kept = await service.db.transaction(team, async (tx) => {
    await requireSeenSession(tx, r);
    return { ...(await freshness(tx, clock, input.machineId)), stored: await thread(tx, r) };
  });
  if (kept.stale) {
    // Only the summaries are kept, so offline the tail is the latest message the summary holds.
    if (!kept.stored) throw unknownThread(r);
    const t = kept.stored.thread;
    const wantsMessages = input.kinds === undefined || input.kinds.includes("message");
    const tail = t.latestMessageTail;
    return {
      items: wantsMessages && tail !== "" ? [{ kind: "message", at: t.lastProgressAt, role: "assistant", text: clip(tail, TAIL_TEXT) }] : [],
      thread: markStale(t, true, kept.asOf),
      next: `Cached as of ${kept.asOf}: ${input.machineId} is offline, so only the latest message is available.`,
    } as ThreadTailOutput;
  }
  const kinds = input.kinds?.map((k) => (k === "message" ? "message" : "action"));
  const tail = await onMachine(() => executors(service).views.tail(team, r, n, kinds));
  const items = cap(tail.items, n);
  const rows = items.items.map((row) => (row.kind === "message" ? { kind: "message", at: row.at, role: row.role, text: clip(row.text, TAIL_TEXT) } : row));
  const truncated = items.truncated ?? (tail.truncated ? true : undefined);
  return { items: rows, thread: toThread(tail.thread), ...(truncated ? { truncated: true } : {}) } as ThreadTailOutput;
}

export async function actionsList({ service, team, caller, clock }: Outside, input: ActionsListInput): Promise<ActionsListOutput> {
  requireRole(caller, "read", input.machineId);
  const r: ThreadRef = { machineId: input.machineId, threadId: input.threadId };
  const { stale } = await service.db.transaction(team, async (tx) => {
    await requireSeenSession(tx, r);
    return freshness(tx, clock, input.machineId);
  });
  if (stale) throw offline(input.machineId);
  const limit = Math.max(0, input.limit ?? 50);
  const shown = cap(await onMachine(() => executors(service).views.actions(team, r, limit, input.failedOnly === true)), limit);
  return { actions: shown.items, ...(shown.truncated ? { truncated: true } : {}) } as ActionsListOutput;
}

export async function agentWork({ service, team, caller }: Outside, input: AgentWorkInput): Promise<AgentWorkOutput> {
  requireRole(caller, "read", input.machineId);
  let before: [string, string] | undefined;
  if (input.before !== undefined) {
    before = parseCursor(input.before);
    if (!before) throw new ToolError("invalid", "That cursor is not one agent_work gave.", "Pass the `before` of an earlier agent_work answer, or leave it out for the newest steps.");
  }
  const limit = Math.max(1, input.limit ?? 20);
  const r: ThreadRef = { machineId: input.machineId, threadId: input.threadId };
  // An ended task's session reads from what was kept of it, its machine asked for none (the hub's agent_work).
  const { kept, live } = await service.db.transaction(team, async (tx) => {
    await requireSeenSession(tx, r);
    return { kept: await keptWork(tx, r, before, limit), live: await liveSince(tx, input.machineId) };
  });
  if (kept) return kept;
  if (live === undefined) throw offline(input.machineId);
  const work = await onMachine(() => executors(service).views.work(team, r, before, limit));
  const steps = work.rows.flatMap(([id, row]) => {
    const step = stepOf(id, row);
    return step ? [step] : [];
  });
  const [page, cut] = fitPage(steps, WORK_PAGE_MAX_BYTES);
  const oldest = page[0];
  return { steps: page, ...(oldest && (work.more || cut) ? { before: cursorOf(oldest) } : {}), running: work.running };
}
