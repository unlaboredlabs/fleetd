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
import { profiles } from "../projects/profiles.ts";
import { store } from "../store/hub_store.ts";
import { tableVersion, tasksVersion } from "../store/table_version.ts";
import { isoMs } from "../store/time.ts";
import { TaskRecords } from "../tasks/records.ts";
import { stillWaiting } from "../tasks/still_waits.ts";
import { sortCards } from "./phase.ts";
import { hasTrain, leadGet, leadProfile, leadThread, openRequests, trainChanges } from "./sources.ts";
import {
  BOARD_ORDERS,
  BOARD_TRAINS,
  card,
  type Joined,
  type Lookups,
  model,
  trainLive,
} from "./cards.ts";
import { workstreamsList } from "./workstreams.ts";

export {
  BOARD_ORDERS,
  BOARD_TRAINS,
  card,
  CARD_LANES,
  CARD_PRS,
  DONE_LANES,
  type Joined,
  leadLane,
  leadLaneId,
  liveLane,
  type Lookups,
  type OrderParts,
  parkedReason,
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
type ActivityLive = { live(r: ThreadRef): ReturnType<Lookups["live"]> };

export function lookups(hub: Hub, stillKnown?: ReturnType<typeof stillWaiting>): Lookups {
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
      const t = store(hub).threadGet(r)?.thread;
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
      const out = leadProfile(hub, r) ?? defaultProfile();
      leadProfiles.set(k, out);
      return out;
    },
    leadThread: (r) => {
      const k = `${r.machineId}\u0000${r.projectId}`;
      if (leadThreads.has(k)) return leadThreads.get(k);
      const out = leadThread(hub, r);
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

/** Every open secret or approval request, counted per workstream. */
export function openRequestsByOrder(hub: Hub): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of openRequests(hub, 500)) if (r.workstreamId !== undefined) out.set(r.workstreamId, (out.get(r.workstreamId) ?? 0) + 1);
  return out;
}

const changesVersion = tableVersion("orders_changes", ["changes"]);
const recentChanges = new WeakMap<Hub, { version: string; projects: Map<string, Change[]> }>();

export function projectChanges(hub: Hub, project: ProjectRef): Change[] {
  const version = changesVersion(hub.db.conn);
  let cached = recentChanges.get(hub);
  if (cached?.version !== version) {
    cached = { version, projects: new Map() };
    recentChanges.set(hub, cached);
  }
  const key = `${project.machineId}\u0000${project.projectId}`;
  const hit = cached.projects.get(key);
  if (hit) return hit;
  const changes = trainChanges(hub, { projectRef: project, limit: PROJECT_CHANGES });
  if (cached.projects.size < 32) cached.projects.set(key, changes);
  return changes;
}

const leadWorking = (hub: Hub, project: ProjectRef) => leadGet(hub, project)?.state === "working";

/** One order joined, for the board or order_get. */
export function join(hub: Hub, w: Workstream, changes: Change[], requests: number, sharedLook?: Lookups, preloadedTasks?: Task[], preloadedLeadWorking?: boolean): Joined {
  return card(
    {
      workstream: w,
      tasks: preloadedTasks ?? orderTasks(hub, w.workstreamId),
      changes: changes.filter((c) => c.workstreamId === w.workstreamId),
      openRequests: requests,
      leadWorking: preloadedLeadWorking ?? leadWorking(hub, w.projectRef),
    },
    sharedLook ?? lookups(hub),
  );
}

const recentBoard = new WeakMap<Hub, { version: string; ids: WorkstreamId[]; tasks: Map<WorkstreamId, Task[]> }>();

function boardTasks(hub: Hub, ids: WorkstreamId[]): Map<WorkstreamId, Task[]> {
  const version = tasksVersion(hub.db.conn);
  const cached = recentBoard.get(hub);
  if (cached?.version === version && cached.ids.length === ids.length && ids.every((id, index) => id === cached.ids[index])) return cached.tasks;
  const tasks = TaskRecords.byWorkstreams(hub.db.conn, ids, ORDER_TASKS);
  let count = 0;
  for (const list of tasks.values()) count += list.length;
  if (count <= 1000) recentBoard.set(hub, { version, ids, tasks });
  return tasks;
}

/** Cards for these orders, sorted for the board, and the trains of their repos. */
export function board(hub: Hub, orders: Workstream[]): { cards: OrderCard[]; trains: TrainLive[]; truncated: boolean } {
  const shown = orders.slice(0, BOARD_ORDERS);
  const requests = openRequestsByOrder(hub);
  const look = lookups(hub);
  const tasksByOrder = boardTasks(hub, shown.map((order) => order.workstreamId));
  const changes = new Map<string, Change[]>();
  const leadWorkingByProject = new Map<string, boolean>();
  const keyOf = (r: ProjectRef) => `${r.machineId}\u0000${r.projectId}`;
  const cards: OrderCard[] = [];
  let truncated = orders.length > BOARD_ORDERS;
  for (const w of shown) {
    const k = keyOf(w.projectRef);
    let list = changes.get(k);
    if (!list) {
      list = projectChanges(hub, w.projectRef);
      changes.set(k, list);
    }
    const tasks = tasksByOrder.get(w.workstreamId) ?? [];
    if (!tasks.length && !leadWorkingByProject.has(k)) {
      leadWorkingByProject.set(k, leadWorking(hub, w.projectRef));
    }
    const joined = card(
      {
        workstream: w,
        tasks,
        changes: list.filter((change) => change.workstreamId === w.workstreamId),
        openRequests: requests.get(w.workstreamId) ?? 0,
        leadWorking: leadWorkingByProject.get(k) ?? false,
      },
      look,
      false,
    );
    truncated ||= joined.truncated;
    cards.push(joined.card);
  }
  sortCards(cards);
  return { cards, trains: trains(hub, [...changes.values()].flat()), truncated };
}

function trains(hub: Hub, changes: Change[]): TrainLive[] {
  const today = `${isoMs(hub.clock.now()).slice(0, 10)}T00:00:00.000Z`;
  const repos = [...new Set(changes.map((c) => c.repo.toLowerCase()))].sort();
  const out: TrainLive[] = [];
  for (const repo of repos) {
    if (!hasTrain(hub, repo)) continue;
    const ofRepo = changes.filter((c) => c.repo.toLowerCase() === repo);
    const name = ofRepo[0]?.repo;
    if (name === undefined) continue;
    const train = trainLive(name, ofRepo, today);
    if (train.chips.length > 0) out.push(train);
    if (out.length === BOARD_TRAINS) break;
  }
  return out;
}
