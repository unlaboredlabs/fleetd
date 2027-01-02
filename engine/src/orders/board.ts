// The orders board and one order (`orders_board`, `order_get`): open orders joined with their agents (tasks and the
// project's lead), PRs, open requests and the trains of their repos (the hub's orders/index.ts and orders/tools.ts).
// It owns no table but `workstreams`, which it only reads here. The card, its lanes, its phase and the board's trim
// are the hub's own (fleetd/hub/orders/cards, board and phase); what is here is the reading, as the team, of what
// they are built from. The hub's join asks the executor for each lane's thread as it goes; here those are read first
// and handed to it. What it reads of other areas goes through `Sources`.
import type { AgentLane, Change, Lead, LiveLane, OrderCard, OrderGetInput, OrderGetOutput, OrdersBoardInput, OrdersBoardOutput, PrRef, ProjectRef, Task, ThreadRef, TrainLive, Workstream } from "fleetd/contracts";
import { ORDER_ASKS, ORDER_DECISIONS, ORDER_STEERS, trimmed, unknownOrder } from "fleetd/hub/orders/board";
import { BOARD_ORDERS, BOARD_TRAINS, card, DONE_LANES, type Joined, leadLane as hubLeadLane, type Lookups, prRef, taskLane as hubTaskLane, trainLive } from "fleetd/hub/orders/cards";
import { sortCards, taskLaneStatus } from "fleetd/hub/orders/phase";
import { isoMs } from "fleetd/hub/store/time";
import { CHANGES, type KeptRow, keptRows } from "../kept_rows.ts";
import { allows, type Caller, requireRole, together, type Tx } from "../area.ts";
import { asLive, type Up, upLane, idleSeen } from "../tasks/still_up.ts";
import { type ProfileRuns, SOURCES, type Sources, type ThreadSeen } from "./sources.ts";
import { workstreamGet, workstreamsList } from "./workstreams.ts";

export { prRef, unknownOrder };

/**
 * What one lane shows of its thread, read beforehand (the tasks area's agents list builds lanes this way too); a thread
 * without a status is what a stored thread no longer tracked recorded of its run, its model and effort.
 */
export type Seen = { thread?: Partial<ThreadSeen>; live: Pick<LiveLane, "activity" | "tokens" | "spark"> | undefined };
const lookOf = (seen: Seen, profile?: string, runs?: ProfileRuns): Lookups => ({
  thread: () => seen.thread,
  live: () => seen.live,
  leadProfile: () => profile,
  profileRuns: (name) => runs?.get(name),
});
/**
 * The task as its lane shows it: its own profile, else the team's default (`defaultProfile`), what it runs on, as the
 * hub's `taskLane` fills it in (fleetd/hub/orders/cards.ts).
 */
export const profiled = (task: Task, defaultProfile: string | undefined): Task => (task.profile === undefined && defaultProfile !== undefined ? { ...task, profile: defaultProfile } : task);
/**
 * A task whose agent's computer waits in line, as the hub's rules read it: queued,
 * with why and when it starts, never at work, as it does nothing yet. So its lane says it, and its order's phase too.
 */
function inLine(task: Task, thread: Seen["thread"]): Task {
  if (thread?.line === undefined) return task;
  const status = taskLaneStatus(task, thread.status);
  return status === "starting" || status === "working" ? { ...task, state: "queued", queuedReason: thread.line } : task;
}
/** A task as one agent lane: the hub's `taskLane` on what was read of its thread. */
export const taskLane = (task: Task, prs: [Change, PrRef][], seen: Seen, runs?: ProfileRuns): AgentLane => hubTaskLane(inLine(task, seen.thread), prs, lookOf(seen, undefined, runs));
/** The project's lead as a lane: the hub's `leadLane` on what was read of its thread and its profile. */
export const leadLane = (lead: Lead, projectTitle: string, seen: Seen, profile: string | undefined, runs?: ProfileRuns): AgentLane =>
  // A lead's own state says it starts; its thread's starting run reads as running, as before.
  hubLeadLane(lead, projectTitle, lookOf(seen.thread?.status === "starting" ? { ...seen, thread: { ...seen.thread, status: "running" } } : seen, profile, runs));

/** Tasks read per order: far above what one order spawns. */
const ORDER_TASKS = 200;
/** Changes read per project to find its orders' PRs. */
const PROJECT_CHANGES = 200;

const threadKey = (r: ThreadRef) => `${r.machineId}\u0000${r.threadId}`;
const keyOf = (r: ProjectRef) => `${r.machineId}\u0000${r.projectId}`;

/**
 * The tasks whose slot runs on one of fleetd's computers, not their machine's own (src/tasks/slots.ts): read once a board.
 * Only what the asker sees: the board's agents are of the bots of whoever looks.
 */
async function hostedPlaces(tx: Tx): Promise<Map<string, string>> {
  return new Map((await tx<{ holder: string; place: string }[]>`select holder, place from slot_claims where state = 'held' and place is not null and place <> 'local'`).map((c) => [c.holder, c.place]));
}

/**
 * What a board reads once per project, however many of its orders it shows: the train's changes, the lead and the
 * profile its session started on. Every project's changes and all their leads go out together.
 */
type ProjectReads = { changes: Change[]; lead: Lead | undefined; profile: string | undefined; thread?: ThreadRef };
async function projectReads(
  tx: Tx,
  projects: ProjectRef[],
  sources: Sources,
  workstreamIds?: readonly string[],
  today?: string,
): Promise<Map<string, ProjectReads>> {
  const wsArr = workstreamIds && workstreamIds.length > 0 ? [...workstreamIds] : undefined;
  const kept = keptRows<Change>(tx, CHANGES);
  const picked = tx`k.m, k.p, c.n::text as key, c.version, ${kept.body(tx`c.n::text`, tx`c.version`, tx`c.data::text`)} as body`;
  const columns = tx`n, ${kept.version} as version, data`;
  const changesRead =
    sources.changes === SOURCES.changes && projects.length > 0 && wsArr !== undefined
      ? (today !== undefined
          ? tx<({ m: string; p: string } & KeptRow)[]>`
              select ${picked}
              from jsonb_to_recordset(${projects.map((r) => ({ m: r.machineId, p: r.projectId }))}::jsonb) as k(m text, p text)
              cross join lateral (
                select distinct on (u.n) u.n, u.version, u.data
                from (
                  (select ${columns} from changes where machine_id = k.m and project_id = k.p and workstream_id = any(${tx.array(wsArr, "text")}::text[]))
                  union all
                  (select ${columns} from changes where machine_id = k.m and project_id = k.p and state <> all(array['merged','refused','abandoned']) order by n desc limit ${PROJECT_CHANGES})
                  union all
                  (select ${columns} from changes where machine_id = k.m and project_id = k.p and updated_at is not null and updated_at >= ${today} order by updated_at desc limit ${PROJECT_CHANGES})
                ) u
                order by u.n desc
                limit ${PROJECT_CHANGES}
              ) c
              order by c.n desc`
          : tx<({ m: string; p: string } & KeptRow)[]>`
              select ${picked}
              from jsonb_to_recordset(${projects.map((r) => ({ m: r.machineId, p: r.projectId }))}::jsonb) as k(m text, p text)
              cross join lateral (
                select ${columns} from changes where machine_id = k.m and project_id = k.p and workstream_id = any(${tx.array(wsArr, "text")}::text[]) order by n desc limit ${PROJECT_CHANGES}
              ) c
              order by c.n desc`
        ).then((rows) => {
          const by = new Map<string, Change[]>();
          for (const row of rows) {
            const k = `${row.m}\u0000${row.p}`;
            const list = by.get(k);
            const change = kept.take(row);
            if (list) list.push(change);
            else by.set(k, [change]);
          }
          return projects.map((r) => by.get(keyOf(r)) ?? []);
        })
      : together(...projects.map((r) => sources.changes(tx, r, PROJECT_CHANGES)));
  const [changes, leads] = await together(changesRead, sources.leads(tx, projects));
  const lead = new Map(leads.map((l) => [keyOf(l.lead.projectRef), l]));
  return new Map(
    projects.map((r, i) => {
      const l = lead.get(keyOf(r));
      return [keyOf(r), { changes: changes[i] ?? [], lead: l?.lead, profile: l?.profile, ...(l ? { thread: l.thread } : {}) }];
    }),
  );
}

/** What was read of some lanes' threads: their rows' status, model and effort. */
type ThreadsRead = Map<string, ThreadSeen | undefined>;

/** A lane's live parts (activity, tokens, spark), which only the instance following its machine knows (./area.ts). */
export type LiveOf = (thread: ThreadRef) => Seen["live"];

/**
 * What a tool read, to be shown with the lanes' live parts: `show` reads nothing more, so what another instance knows
 * of a lane is asked with no transaction open and joined to the one read. `lanes`: the threads whose live parts are in
 * what it showed.
 */
export type Read<T> = { show(live: LiveOf): T; lanes(shown: T): ThreadRef[] };
const threadsOf = (lanes: readonly AgentLane[]): ThreadRef[] => lanes.flatMap((l) => (l.threadRef ? [l.threadRef] : []));

/** The hub's lookups over what was read, with this project's lead profile. */
const lookupsOf = (read: ThreadsRead, live: LiveOf, profile: string | undefined, hosted: Map<string, string>, runs: ProfileRuns): Lookups => ({
  thread: (r) => read.get(threadKey(r)),
  live,
  leadProfile: () => profile,
  hosted: (taskId) => hosted.get(taskId),
  profileRuns: (name) => runs.get(name),
});

/** `look` with the lead's thread read where it runs (`thread`), not on its bot's machine as the hub's lane asks for it. */
const atThread = (look: Lookups, thread: ThreadRef | undefined): Lookups => (thread ? { ...look, thread: () => look.thread(thread), live: () => look.live(thread) } : look);

/** What was read of the orders: their tasks, every lane's thread, and the ended tasks whose agent still runs. */
type OrdersRead = { tasks: Map<string, Task[]>; threads: ThreadsRead; up: Map<string, Up>; runs: ProfileRuns };

/**
 * Every lane's thread among the orders' tasks and which of the ended ones still run, each in one read, whatever the
 * number of orders. An ended task whose agent still runs (a Monitor, a computer: src/tasks/still_up.ts) is read as at
 * work, its thread idle: its lane is no done one, and it waits on its own Monitor or computer, never on the person (no
 * "waiting on you" phase for its order).
 */
async function lanesRead(tx: Tx, read: Map<string, Task[]>, nowMs: number, sources: Sources): Promise<OrdersRead> {
  const all = [...read.values()].flat();
  const refs = all.flatMap((t) => (t.threadRef ? [t.threadRef] : []));
  const [threads, up, fallback, runs] = await together(sources.threads(tx, refs), sources.stillUp(tx, all, nowMs), sources.defaultProfile(tx), sources.profileRuns(tx));
  // A task with no profile of its own shows the team's default, which it runs on.
  const tasks = new Map([...read].map(([id, list]) => [id, list.map((t) => profiled(up.has(t.taskId) ? asLive(t) : t, fallback))]));
  if (up.size === 0) return { tasks, threads, up, runs };
  for (const t of all) if (up.has(t.taskId) && t.threadRef) threads.set(threadKey(t.threadRef), idleSeen(threads.get(threadKey(t.threadRef))));
  return { tasks, threads, up, runs };
}

/** The orders' tasks, then their lanes' threads and which still run (`lanesRead`). */
async function ordersRead(tx: Tx, caller: Caller, orders: Workstream[], nowMs: number, sources: Sources): Promise<OrdersRead> {
  return await lanesRead(tx, await sources.ordersTasks(tx, caller, orders, ORDER_TASKS), nowMs, sources);
}

const NONE: ProjectReads = { changes: [], lead: undefined, profile: undefined };

/** One order joined, for the board or order_get, on what was read for it. */
function join(w: Workstream, read: OrdersRead, project: ProjectReads, hosted: Map<string, string>, requests: number, live: LiveOf): Joined {
  const tasks = (read.tasks.get(w.workstreamId) ?? []).map((t) => (t.threadRef ? inLine(t, read.threads.get(threadKey(t.threadRef))) : t));
  const changes = project.changes.filter((c) => c.workstreamId === w.workstreamId);
  const joined = card({ workstream: w, tasks, changes, openRequests: requests, leadWorking: project.lead?.state === "working" }, lookupsOf(read.threads, live, project.profile, hosted, read.runs));
  // A still running ended task's lane says what it waits on.
  const lanes = joined.card.lanes.map((l) => {
    const up = l.taskId !== undefined ? read.up.get(l.taskId) : undefined;
    return up ? upLane(l, up) : l;
  });
  return { ...joined, card: { ...joined.card, lanes } };
}

/** The open orders the caller may read (and those done since `doneSince`), newest first. */
async function ordersInScope(tx: Tx, caller: Caller, project: ProjectRef | undefined, doneSince: string | undefined): Promise<Workstream[]> {
  const scope = project ? { projectRef: project } : {};
  const [open, done] = await together(
    workstreamsList(tx, { ...scope, state: "open", limit: 500 }),
    doneSince !== undefined ? workstreamsList(tx, { ...scope, state: "done", limit: 100 }) : Promise.resolve([]),
  );
  return [...open, ...done.filter((w) => doneSince !== undefined && w.updatedAt >= doneSince)].filter((w) => allows(caller, "read", w.projectRef.machineId));
}

/**
 * The board, in three steps whatever the number of orders, projects and agents: its orders and open requests; then
 * each shown order's project's reads, the hosted places and the orders' tasks; then the trains of the projects' repos
 * and the orders' lanes (their threads, and which ended ones still run). Each step's reads leave together once the
 * step before is all in, never one as another's answer comes back: so the board's round trips are its steps, however
 * its answers are spread.
 */
export async function ordersBoard(tx: Tx, caller: Caller, now: number, input: OrdersBoardInput, sources: Sources = SOURCES): Promise<Read<OrdersBoardOutput>> {
  if (input.projectRef) requireRole(caller, "read", input.projectRef.machineId);
  const [orders, open] = await together(ordersInScope(tx, caller, input.projectRef, input.includeDoneSince), sources.openRequests(tx, 500));
  const requests = new Map<string, number>();
  for (const r of open) if (r.workstreamId !== undefined) requests.set(r.workstreamId, (requests.get(r.workstreamId) ?? 0) + 1);
  const shown = orders.slice(0, BOARD_ORDERS);
  const projects = [...new Map(shown.map((w) => [keyOf(w.projectRef), w.projectRef])).values()];
  const today = `${isoMs(now).slice(0, 10)}T00:00:00.000Z`;
  const [reads, hosted, tasks] = await together(projectReads(tx, projects, sources, shown.map((w) => w.workstreamId), today), hostedPlaces(tx), sources.ordersTasks(tx, caller, shown, ORDER_TASKS));
  const [trains, read] = await together(trainsOf(tx, [...reads.values()].flatMap((p) => p.changes), now, sources), lanesRead(tx, tasks, now, sources));
  const show = (live: LiveOf): OrdersBoardOutput => {
    let truncated = orders.length > BOARD_ORDERS;
    const cards: OrderCard[] = [];
    for (const w of shown) {
      const j = join(w, read, reads.get(keyOf(w.projectRef)) ?? NONE, hosted, requests.get(w.workstreamId) ?? 0, live);
      truncated ||= j.truncated;
      cards.push(j.card);
    }
    sortCards(cards);
    const bounded = trimmed(cards, truncated);
    return {
      orders: bounded.cards,
      trains,
      at: isoMs(now),
      next: "Open one with order_get; subscribe to live lanes with the app's live frame.",
      ...(bounded.truncated ? { truncated: true } : {}),
    };
  };
  // More live parts only make the board's trim drop more lanes, so those it showed are all it can show.
  return { show, lanes: (board) => board.orders.flatMap((o) => threadsOf(o.lanes)) };
}

/** Only what the asker sees: the trains of the changes their board shows. */
async function trainsOf(tx: Tx, changes: Change[], now: number, sources: Sources): Promise<TrainLive[]> {
  const today = `${isoMs(now).slice(0, 10)}T00:00:00.000Z`;
  const repos = [...new Set(changes.map((c) => c.repo.toLowerCase()))].sort();
  if (repos.length === 0) return [];
  // One query when using default `SOURCES.hasTrain` instead of 1 query per repo.
  const has =
    sources.hasTrain === SOURCES.hasTrain && repos.length > 1
      ? await tx<{ repo: string }[]>`select lower(repo) as repo from trains where lower(repo) = any(${tx.array(repos, "text")})`.then((rows) => {
          const set = new Set(rows.map((r) => r.repo));
          return repos.map((repo) => set.has(repo));
        })
      : await together(...repos.map((repo) => sources.hasTrain(tx, repo)));
  const out: TrainLive[] = [];
  for (const [i, repo] of repos.entries()) {
    if (!has[i]) continue;
    const ofRepo = changes.filter((c) => c.repo.toLowerCase() === repo);
    const name = ofRepo[0]?.repo;
    if (name === undefined) continue;
    const train = trainLive(name, ofRepo, today);
    if (train.chips.length > 0) out.push(train);
    if (out.length === BOARD_TRAINS) break;
  }
  return out;
}

export async function orderGet(tx: Tx, caller: Caller, now: number, input: OrderGetInput, sources: Sources = SOURCES): Promise<Read<OrderGetOutput>> {
  const id = input.workstreamId;
  const w = await workstreamGet(tx, id);
  if (!w || !allows(caller, "read", w.projectRef.machineId)) throw unknownOrder(id);
  const project = w.projectRef;
  // Everything the order is joined with, sent together once its project is known; the lead's thread once its lead is.
  const projectRead = projectReads(tx, [project], sources, [id]);
  const [reads, read, leadRead, open, hosted, title, decisions, steers] = await together(
    projectRead,
    ordersRead(tx, caller, [w], now, sources),
    projectRead.then((reads) => {
      // On the machine the lead's thread runs on: its bot's, or fleetd's computers while that machine is down.
      const thread = reads.get(keyOf(project))?.thread;
      return sources.threads(tx, thread ? [thread] : []);
    }),
    sources.openRequests(tx, 200, project),
    hostedPlaces(tx),
    sources.projectTitle(tx, project),
    sources.decisions(tx, caller, project, id, ORDER_DECISIONS + 1),
    sources.steers(tx, id, ORDER_STEERS),
  );
  const ofProject = reads.get(keyOf(project)) ?? NONE;
  const ofOrder = open.filter((r) => r.workstreamId === id);
  const requests = ofOrder.slice(0, ORDER_ASKS);
  const lead = ofProject.lead;
  const show = (live: LiveOf): OrderGetOutput => {
    const joined = join(w, read, ofProject, hosted, ofOrder.length, live);
    const leadAt = lead ? hubLeadLane(lead, title ?? project.projectId, atThread(lookupsOf(leadRead, live, ofProject.profile, hosted, read.runs), ofProject.thread)) : undefined;
    const truncated = joined.truncated || ofOrder.length > ORDER_ASKS || joined.done.length >= DONE_LANES || decisions.length > ORDER_DECISIONS;
    return {
      order: joined.card,
      workstream: w,
      ...(leadAt ? { lead: leadAt } : {}),
      doneLanes: joined.done,
      requests,
      decisions: decisions.slice(0, ORDER_DECISIONS),
      steers: steers.filter((s) => allows(caller, "read", s.thread.machineId)),
      next: "Talk to its lead with chat_send; stop the bot's work with project_stop.",
      ...(truncated ? { truncated: true } : {}),
    };
  };
  return { show, lanes: (o) => [...threadsOf([...o.order.lanes, ...o.doneLanes]), ...(ofProject.thread ? [ofProject.thread] : [])] };
}
