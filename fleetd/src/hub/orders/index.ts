// The orders board: open workstreams joined with their agents (tasks and the project's lead), PRs, open requests and
// the trains of their repos, for the app's board and order view. Reads the
// existing stores; owns no table.
import { slots } from "../slots/index.ts";
import type {
  Change,
  Effort,
  OrderCard,
  ProjectRef,
  Task,
  ThreadRef,
  TrainLive,
  Workstream,
  WorkstreamId,
} from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { executors, peek } from "../executor/index.ts";
import { leads } from "../leads/index.ts";
import { threadOf } from "../leads/stored.ts";
import { profiles } from "../projects/profiles.ts";
import { store, type StoredThread } from "../store/hub_store.ts";
import { dbStamp, tableVersion, tasksVersion } from "../store/table_version.ts";
import { isoMs } from "../store/time.ts";
import { TaskRecords } from "../tasks/records.ts";
import { stillWaiting } from "../tasks/still_waits.ts";
import { sortCards } from "./phase.ts";
import { leadGet, leadProfile, leadThread, trainChanges } from "./sources.ts";
import {
  BOARD_ORDERS,
  BOARD_TRAINS,
  bucketTrainChanges,
  card,
  indexPrs,
  type Joined,
  type Lookups,
  type PrIndex,
  type TrainBuckets,
  trainLive,
  trainLiveFromBuckets,
} from "./cards.ts";
import { workstreamsList } from "./workstreams.ts";

export {
  BOARD_ORDERS,
  BOARD_TRAINS,
  card,
  CARD_LANES,
  CARD_PRS,
  DONE_LANES,
  indexPrs,
  type Joined,
  leadLane,
  leadLaneId,
  liveLane,
  type Lookups,
  type OrderParts,
  parkedReason,
  type PrIndex,
  prRef,
  shortTitle,
  taskLane,
  TITLE_CHARS,
  trainLive,
} from "./cards.ts";

/** Tasks read per order: far above what one order spawns. */
const ORDER_TASKS = 200;
/** Changes read per project to find its orders' PRs. */
const PROJECT_CHANGES = 200;

/** The executor's activity (T2253's `hub.area("activity")`), once its area exists. */
type ActivityLive = { live(r: ThreadRef): ReturnType<Lookups["live"]>; size(): number };

/** Exact read-grant signature for a caller so cached read views never leak across keys with different machine grants. */
export function callerReadKey(caller: Caller): string {
  if (caller.revokedAt !== undefined) return "!";
  const machines = new Set<string>();
  for (const g of caller.grants) {
    if (g.machines === "*") return "*";
    for (const m of g.machines) machines.add(m);
  }
  return [...machines].sort().join("\u0000");
}

/**
 * Exact zero-trigger stamp for read views that depend on SQLite, live tracked threads, slot placements, and live
 * activity trackers. Returns undefined while any activity tracker is live (whose output depends on the live clock).
 */
export function liveReadStamp(hub: Hub): string | undefined {
  if ((peek<ActivityLive>(hub, "activity")?.size() ?? 0) > 0) return undefined;
  let slotsVer = 0;
  try {
    slotsVer = slots(hub).version();
  } catch {
    slotsVer = -1;
  }
  return `${dbStamp(hub.db.conn)}|${executors(hub).trackedVersion()}|${slotsVer}`;
}

/** Earliest future `watchingUntil` across threads, via partial index `threads_watching`, for exact cache expiry. */
export function minWatchingUntil(hub: Hub, nowIso: string): string | undefined {
  try {
    return (
      hub.db.conn
        .query<{ u: string | null }, [string]>(
          `SELECT MIN(json_extract(data, '$.watchingUntil')) AS u FROM threads
           WHERE json_valid(data) AND json_extract(data, '$.watchingUntil') IS NOT NULL
             AND json_extract(data, '$.watchingUntil') > ?1`,
        )
        .get(nowIso)?.u ?? undefined
    );
  } catch {
    return undefined;
  }
}

export type PreloadedLookups = {
  /** Pre-fetched stored threads for all non-live threads in scope (absence means not in `threads`). */
  threads?: ReadonlyMap<string, StoredThread>;
  /** Pre-fetched lead profiles by `${machineId}\0${projectId}` (absence means null/no lead). */
  leadProfiles?: ReadonlyMap<string, string | undefined>;
  /** Pre-fetched lead execution threads by `${machineId}\0${projectId}` (absence means no lead). */
  leadThreads?: ReadonlyMap<string, ThreadRef>;
};

export function lookups(hub: Hub, stillKnown?: ReturnType<typeof stillWaiting>, preloaded?: PreloadedLookups): Lookups {
  let runs: Map<string, { model: string; effort?: Effort | undefined; fast: boolean; ultrafast?: boolean | undefined }> | undefined;
  let still = stillKnown;
  let defaultProfKnown = false;
  let defaultProf: string | undefined;
  const threads = new Map<string, ReturnType<Lookups["thread"]>>();
  const hostedCache = new Map<string, ReturnType<NonNullable<Lookups["hosted"]>>>();
  const leadProfiles = new Map<string, string | undefined>();
  const leadThreads = new Map<string, ThreadRef | undefined>();
  const defaultProfile = () => {
    if (!defaultProfKnown) {
      defaultProfKnown = true;
      try {
        defaultProf = profiles(hub).defaultProfile().name;
      } catch {
        defaultProf = undefined;
      }
    }
    return defaultProf;
  };
  return {
    thread: (r) => {
      const k = `${r.machineId}\u0000${r.threadId}`;
      if (threads.has(k)) return threads.get(k);
      const s = executors(hub).tracked(r)?.summary;
      if (s) {
        const hit = { status: s.status, ...(s.model !== undefined ? { model: s.model } : {}), ...(s.effort !== undefined ? { effort: s.effort } : {}) };
        threads.set(k, hit);
        return hit;
      }
      // Not live (a restart before its node reconnects, a session gone from its snapshot): what the execution stored,
      // as task_get reads it. Its stored status may be stale, so the task's own state says how it stands.
      const t = preloaded?.threads ? preloaded.threads.get(k)?.thread : store(hub).threadGet(r)?.thread;
      const out = t ? { ...(t.model ? { model: t.model } : {}), ...(t.effort ? { effort: t.effort } : {}) } : undefined;
      threads.set(k, out);
      return out;
    },
    live: (r) => peek<ActivityLive>(hub, "activity")?.live(r),
    hosted: (taskId) => {
      if (hostedCache.has(taskId)) return hostedCache.get(taskId);
      let out: ReturnType<NonNullable<Lookups["hosted"]>>;
      try {
        out = slots(hub).placeOf(taskId);
      } catch {
        out = undefined;
      }
      hostedCache.set(taskId, out);
      return out;
    },
    leadProfile: (r) => {
      const k = `${r.machineId}\u0000${r.projectId}`;
      if (leadProfiles.has(k)) return leadProfiles.get(k);
      const stored = preloaded?.leadProfiles ? preloaded.leadProfiles.get(k) : leadProfile(hub, r);
      const out = stored ?? defaultProfile();
      leadProfiles.set(k, out);
      return out;
    },
    leadThread: (r) => {
      const k = `${r.machineId}\u0000${r.projectId}`;
      if (leadThreads.has(k)) return leadThreads.get(k);
      const out = preloaded?.leadThreads ? preloaded.leadThreads.get(k) : leadThread(hub, r);
      leadThreads.set(k, out);
      return out;
    },
    defaultProfile,
    // Every profile once per read, not one statement per agent.
    profileRuns: (name) => {
      runs ??= new Map(profiles(hub).list().map((p) => [p.name, { model: p.model, effort: p.effort, fast: p.fast, ultrafast: p.ultrafast }]));
      return runs.get(name);
    },
    // The done tasks that still wait, once per read.
    stillWaits: (taskId) => {
      still ??= stillWaitingNow(hub);
      return still.get(taskId)?.waits;
    },
  };
}

/** Prefetches non-live thread rows for `refs` in one SQL query. */
export function prefetchThreads(hub: Hub, refs: readonly ThreadRef[]): Map<string, StoredThread> {
  const exec = executors(hub);
  const missing: ThreadRef[] = [];
  for (const r of refs) {
    if (!exec.tracked(r)?.summary) missing.push(r);
  }
  return store(hub).threadsGetMany(missing);
}

/** Every done task that still waits on a job of its own (hub/tasks/still_waits.ts), now; none when it can't be read. */
export function stillWaitingNow(hub: Hub): ReturnType<typeof stillWaiting> {
  try {
    return stillWaiting(hub.db.conn, isoMs(hub.clock.now()));
  } catch (error) {
    console.warn("orders: agents that still wait not read:", error);
    return new Map();
  }
}

/** The open orders the caller may read (and those done since `doneSince`), newest first. */
export function ordersInScope(hub: Hub, caller: Caller, project: ProjectRef | undefined, doneSince: string | undefined): Workstream[] {
  const out = workstreamsList(hub.db.conn, { ...(project ? { projectRef: project } : {}), state: "open", limit: 500 });
  if (doneSince !== undefined) {
    out.push(
      ...workstreamsList(hub.db.conn, { ...(project ? { projectRef: project } : {}), state: "done", limit: 100 }).filter((w) => w.updatedAt >= doneSince),
    );
  }
  return out.filter((w) => allows(caller, "read", w.projectRef.machineId));
}

export const orderTasks = (hub: Hub, id: WorkstreamId) => TaskRecords.list(hub.db.conn, { workstreamId: id, limit: ORDER_TASKS });

/** Every open secret or approval request, counted per workstream (top 500 newest open requests, matching `openRequests`). */
export function openRequestsByOrder(hub: Hub): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of hub.db.conn
    .query<{ w: string; c: number }, []>(
      `SELECT w, COUNT(*) AS c FROM (
         SELECT json_extract(data, '$.workstreamId') AS w FROM requests WHERE state = 'open' ORDER BY n DESC LIMIT 500
       ) WHERE w IS NOT NULL GROUP BY w`,
    )
    .all()) {
    out.set(row.w, row.c);
  }
  return out;
}

export type CachedProjectChanges = {
  readonly changes: Change[];
  readonly byWorkstream: ReadonlyMap<string, Change[]>;
  readonly byWorkstreamPrIndex: Map<string, PrIndex>;
  readonly byTaskId: ReadonlyMap<string, Change>;
  readonly byPrUrl: ReadonlyMap<string, Change>;
  readonly prIndex: PrIndex;
  readonly byRepoTrain: ReadonlyMap<string, TrainBuckets>;
};

const EMPTY_PR_INDEX: PrIndex = { list: [], byTaskId: new Map(), byPrUrl: new Map() };
const changesVersion = tableVersion("orders_changes", ["changes"]);
const recentChanges = new WeakMap<Hub, { version: string; projects: Map<string, CachedProjectChanges> }>();

export const ordersChangesVersion = (hub: Hub): string => changesVersion(hub.db.conn);

export function projectChangesIndexed(hub: Hub, project: ProjectRef, knownVersion?: string): CachedProjectChanges {
  const version = knownVersion ?? changesVersion(hub.db.conn);
  let cached = recentChanges.get(hub);
  if (cached?.version !== version) {
    cached = { version, projects: new Map() };
    recentChanges.set(hub, cached);
  }
  const key = `${project.machineId}\u0000${project.projectId}`;
  const hit = cached.projects.get(key);
  if (hit) return hit;
  const changes = trainChanges(hub, { projectRef: project, limit: PROJECT_CHANGES });
  const byWorkstream = new Map<string, Change[]>();
  const byTaskId = new Map<string, Change>();
  const byPrUrl = new Map<string, Change>();
  for (const c of changes) {
    if (c.taskId !== undefined && !byTaskId.has(c.taskId)) byTaskId.set(c.taskId, c);
    if (!byPrUrl.has(c.prUrl)) byPrUrl.set(c.prUrl, c);
    if (c.workstreamId === undefined) continue;
    let list = byWorkstream.get(c.workstreamId);
    if (!list) byWorkstream.set(c.workstreamId, (list = []));
    list.push(c);
  }
  const entry: CachedProjectChanges = {
    changes,
    byWorkstream,
    byWorkstreamPrIndex: new Map(),
    byTaskId,
    byPrUrl,
    prIndex: indexPrs(changes),
    byRepoTrain: bucketTrainChanges(changes),
  };
  if (cached.projects.size < 32) cached.projects.set(key, entry);
  return entry;
}

export function projectChanges(hub: Hub, project: ProjectRef): Change[] {
  return projectChangesIndexed(hub, project).changes;
}

const leadWorking = (hub: Hub, project: ProjectRef) => leadGet(hub, project)?.state === "working";

/** One order joined, for the board or order_get. */
export function join(hub: Hub, w: Workstream, changes: Change[], requests: number, sharedLook?: Lookups, preloadedTasks?: Task[], preloadedLeadWorking?: boolean): Joined {
  const tasks = preloadedTasks ?? orderTasks(hub, w.workstreamId);
  let look = sharedLook;
  if (!look) {
    const refs: ThreadRef[] = [];
    for (const t of tasks) if (t.threadRef) refs.push(t.threadRef);
    look = lookups(hub, undefined, { threads: prefetchThreads(hub, refs) });
  }
  return card(
    {
      workstream: w,
      tasks,
      changes: changes.filter((c) => c.workstreamId === w.workstreamId),
      openRequests: requests,
      leadWorking: preloadedLeadWorking ?? leadWorking(hub, w.projectRef),
    },
    look,
  );
}

const BOARD_TASKS_CACHE_MAX = 4;
const BOARD_TASKS_CAP = 10_000;
const recentBoard = new WeakMap<Hub, { version: string; entries: { ids: WorkstreamId[]; tasks: Map<WorkstreamId, Task[]> }[] }>();

function boardTasks(hub: Hub, ids: WorkstreamId[]): Map<WorkstreamId, Task[]> {
  const version = tasksVersion(hub.db.conn);
  let cached = recentBoard.get(hub);
  if (cached?.version !== version) {
    cached = { version, entries: [] };
    recentBoard.set(hub, cached);
  }
  for (const entry of cached.entries) {
    if (entry.ids.length === ids.length && ids.every((id, index) => id === entry.ids[index])) return entry.tasks;
  }
  const tasks = TaskRecords.byWorkstreams(hub.db.conn, ids, ORDER_TASKS);
  let count = 0;
  for (const list of tasks.values()) count += list.length;
  if (count <= BOARD_TASKS_CAP) {
    if (cached.entries.length >= BOARD_TASKS_CACHE_MAX) cached.entries.shift();
    cached.entries.push({ ids, tasks });
  }
  return tasks;
}

/** Cards for these orders, sorted for the board, and the trains of their repos. */
export function board(hub: Hub, orders: Workstream[]): { cards: OrderCard[]; trains: TrainLive[]; truncated: boolean } {
  const shown = orders.slice(0, BOARD_ORDERS);
  const requests = openRequestsByOrder(hub);
  const still = stillWaitingNow(hub);
  const tasksByOrder = boardTasks(hub, shown.map((order) => order.workstreamId));
  const keyOf = (r: ProjectRef) => `${r.machineId}\u0000${r.projectId}`;

  // Collect all thread refs needed for active/still-waiting lanes + leads of empty-task orders, in one batch.
  const threadRefs: ThreadRef[] = [];
  const emptyOrderProjects = new Set<string>();
  for (const w of shown) {
    const tasks = tasksByOrder.get(w.workstreamId) ?? [];
    if (tasks.length === 0) {
      emptyOrderProjects.add(keyOf(w.projectRef));
      continue;
    }
    for (const task of tasks) {
      if (task.state === "failed" || task.state === "cancelled" || (task.state === "done" && !still.has(task.taskId))) continue;
      if (task.threadRef) threadRefs.push(task.threadRef);
    }
  }
  const leadWorkingByProject = new Map<string, boolean>();
  if (emptyOrderProjects.size > 0) {
    const leadsArea = leads(hub);
    const storedLeads = leadsArea.records.leadsList().filter((l) => emptyOrderProjects.has(keyOf(l.projectRef)));
    const exec = executors(hub);
    const toFetch: ThreadRef[] = [];
    for (const r of threadRefs) if (!exec.tracked(r)?.summary) toFetch.push(r);
    for (const l of storedLeads) toFetch.push(threadOf(l));
    const threads = store(hub).threadsGetMany(toFetch);
    const existing = storedLeads.length > 0 ? store(hub).existingProjects() : undefined;
    for (const l of storedLeads) {
      const ref = threadOf(l);
      const t = threads.get(`${ref.machineId}\u0000${ref.threadId}`)?.thread ?? null;
      const exists = existing!.has(keyOf(l.projectRef));
      leadWorkingByProject.set(keyOf(l.projectRef), leadsArea.withState(l, { thread: t, exists }).state === "working");
    }
    const look = lookups(hub, still, { threads });
    return buildBoard(hub, orders, shown, requests, tasksByOrder, leadWorkingByProject, look);
  }
  const look = lookups(hub, still, { threads: prefetchThreads(hub, threadRefs) });
  return buildBoard(hub, orders, shown, requests, tasksByOrder, leadWorkingByProject, look);
}

function buildBoard(
  hub: Hub,
  orders: Workstream[],
  shown: Workstream[],
  requests: Map<string, number>,
  tasksByOrder: Map<WorkstreamId, Task[]>,
  leadWorkingByProject: Map<string, boolean>,
  look: Lookups,
): { cards: OrderCard[]; trains: TrainLive[]; truncated: boolean } {
  const version = ordersChangesVersion(hub);
  const changes = new Map<string, CachedProjectChanges>();
  const keyOf = (r: ProjectRef) => `${r.machineId}\u0000${r.projectId}`;
  const cards: OrderCard[] = [];
  let truncated = orders.length > BOARD_ORDERS;
  for (const w of shown) {
    const k = keyOf(w.projectRef);
    let entry = changes.get(k);
    if (!entry) {
      entry = projectChangesIndexed(hub, w.projectRef, version);
      changes.set(k, entry);
    }
    const tasks = tasksByOrder.get(w.workstreamId) ?? [];
    const orderChanges = entry.byWorkstream.get(w.workstreamId);
    let orderPrIndex: PrIndex;
    if (!orderChanges) {
      orderPrIndex = EMPTY_PR_INDEX;
    } else {
      let cachedPrIndex = entry.byWorkstreamPrIndex.get(w.workstreamId);
      if (!cachedPrIndex) {
        cachedPrIndex = indexPrs(orderChanges);
        entry.byWorkstreamPrIndex.set(w.workstreamId, cachedPrIndex);
      }
      orderPrIndex = cachedPrIndex;
    }
    const joined = card(
      {
        workstream: w,
        tasks,
        changes: orderChanges ?? [],
        openRequests: requests.get(w.workstreamId) ?? 0,
        leadWorking: leadWorkingByProject.get(k) ?? false,
      },
      look,
      false,
      orderPrIndex,
    );
    truncated ||= joined.truncated;
    cards.push(joined.card);
  }
  sortCards(cards);
  return { cards, trains: trainsFromEntries(hub, changes.values()), truncated };
}

function trainsFromEntries(hub: Hub, entries: Iterable<CachedProjectChanges>): TrainLive[] {
  const byRepo = new Map<string, TrainBuckets[]>();
  for (const entry of entries) {
    for (const [k, bucket] of entry.byRepoTrain) {
      let list = byRepo.get(k);
      if (!list) byRepo.set(k, (list = []));
      list.push(bucket);
    }
  }
  if (byRepo.size === 0) return [];
  const today = `${isoMs(hub.clock.now()).slice(0, 10)}T00:00:00.000Z`;
  const activeTrains = new Set(
    hub.db.conn.query<{ repo: string }, []>("SELECT repo FROM trains").all().map((r) => r.repo.toLowerCase()),
  );
  const repos = [...byRepo.keys()].sort();
  const out: TrainLive[] = [];
  for (const repo of repos) {
    if (!activeTrains.has(repo)) continue;
    const train = trainLiveFromBuckets(byRepo.get(repo)!, today);
    if (train.chips.length > 0) out.push(train);
    if (out.length === BOARD_TRAINS) break;
  }
  return out;
}
