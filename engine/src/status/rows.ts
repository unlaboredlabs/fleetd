// `status_get` (the hub's status/rows.ts, groups.ts, index.ts and tools.ts): one row per project, a state word, its
// work in groups, agents running and the last merge, observed only, never an estimate.
//
// What the hub leans on that an instance doesn't have: the rows cached in memory and read again after any event. Here
// a row is read from the team's rows in the call's transaction, every time; unchanged pages and task bodies are reused. The freshness of its
// GitHub and train sources is the rows of ./fresh.ts.
//
// Everything a row takes from another area goes through `StatusSources`, each a function of the area that keeps it:
// the projects list, machines and their links, the usage gate, the chat's state, tasks and their threads as the
// executor tracked them, the train's changes and trains, open requests, browser sessions. Where the hub's own default
// stands in (its `statusInputs`), so does it here: no red-main note (train), no 7-day
// merges (metrics), and the usage gate of the machine's own login (a lead's own Claude account is the vault's).
//
// A fact the hub reads with a try (the chat's state, the 7-day merges) is read behind a savepoint here: one that
// fails leaves the fact out, as on the hub, without failing the transaction it runs in. `agentsRunning` counts the
// project's running tasks that aren't parked (the hub's slot count: a parked one gave its slot back). Clock texts
// name UTC: a team has no hub machine whose zone they'd be in.
import type {
  BlockedFix,
  Change,
  ChangeState,
  HumanRequest,
  LaneStatus,
  Machine,
  PrRef,
  ProjectRef,
  ProjectStatusRow,
  StaleMark,
  StatusCounts,
  StatusGroup,
  StatusGetInput,
  StatusGetOutput,
  StatusItem,
  StatusPr,
  Task,
  ThreadRef,
} from "fleetd/contracts";
import { clock as clockText, type Facts, machineBlock, type MachineFacts, machineFix, pkey, stateOf } from "fleetd/hub/status/row_rules";
import { github, train } from "fleetd/hub/status/sources";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { allows, type Call, type Caller, requireRole, type Service, together, type Tx } from "../area.ts";
import { browserSessions } from "../browser/tools.ts";
import { chatStates, state as chatState } from "../chat/messages.ts";
import { ports as chatPorts } from "../chat/ports.ts";
import { canonical as canonicalRequest } from "../chat/requests.ts";
import { type KeptRow, keptRows } from "../kept_rows.ts";
import { machine, machineLink } from "../link/area.ts";
import { hostedNoModelOf, noModelOnOf } from "../leads/no_model.ts";
import { placeLead } from "../leads/place.ts";
import { prRef, taskLane } from "../orders/board.ts";
import { SOURCES as ORDERS, seenOf, type ThreadSeen } from "../orders/sources.ts";
import { computerStarts } from "../plugs.ts";
import { heldSaid, pickOf, stoppedFor } from "../plugs/tasks.ts";
import { stoppedBots as stoppedBotsOf } from "../plugs/train.ts";
import { shownTitles } from "../projects/store.ts";
import { held, heldMany } from "../tasks/usage/usage.ts";
import { threads } from "../tasks/executor/store.ts";
import { lanePage, type LaneRow } from "../tasks/lane_page.ts";
import { HOST as TRAIN_HOST } from "../train/host.ts";
import { mainCiNote, mainCiNotes } from "../train/main_ci.ts";
import { get as change, trains } from "../train/records.ts";
import { view } from "./fresh.ts";
import { openOrders, taskTitle, workstreamTitle } from "./time/others.ts";

const TZ = "UTC";
const DAY_MS = 24 * 3_600_000;
export const WINDOW_MS = 7 * DAY_MS;
export const STATUS_ITEMS_PER_GROUP = 8;
const TASK_SCAN = 500;
const ENDED_SCAN = 100;
const CHANGES_READ = 200;
const ROWS_MAX = 200;
/** `StatusItem`: a title of at most 120 UTF-16 units, a why of at most 160. */
const TITLE = 120;
const WHY = 160;

/** What a row reads of its chat. `stopped`: what its model's account was refused for (src/vault/account_stop.ts). */
type ChatFacts = { needsYou: boolean; leadWorking: boolean; stopped?: string };
const chatFacts = ({ needsYou, leadWorking, waitEndedNotice }: Awaited<ReturnType<typeof chatState>>): ChatFacts => ({
  needsYou,
  leadWorking,
  ...(waitEndedNotice?.stop ? { stopped: waitEndedNotice.stop.line } : {}),
});

/** What a row reads of other areas. SOURCES is what the service runs on; a test passes its own. */
export type StatusSources = {
  projects(tx: Tx): Promise<{ projectRef: ProjectRef; title: string }[]>;
  machine(tx: Tx, machineId: string): Promise<Machine | undefined>;
  /** Login windows claude rejected, and why new agents wait on the machine; `billing`, that why is `heldSaid`'s,
   * which holds fleetd's computers. Link. */
  link(tx: Tx, machineId: string): Promise<{ limits: { status?: string; resetsAt?: string }[]; paused?: string; billing?: boolean }>;
  trainRepos(tx: Tx): Promise<[repo: string, r: ProjectRef][]>;
  /** The red-main note of a repo's train (src/train/main_ci.ts); none until its watch reads the base. Train. */
  mainCiNote(tx: Tx, repo: string): Promise<string | undefined>;
  /** The usage layer's pause of the machine's login, as a queued reason. Usage (the hub's `gateFor`). */
  usageGate(tx: Tx, clock: Clock, machineId: string): Promise<string | undefined>;
  /** Each project's 7-day merges, by `machine/project`; none until metrics. */
  weeks(tx: Tx, nowMs: number): Promise<Map<string, { merged: number; throughFleetdPct?: number }>>;
  chat(service: Service, tx: Tx, clock: Clock, r: ProjectRef): Promise<ChatFacts>;
  /**
   * The projects' tasks, by `machine/project`: each one's running, queued and idle ones (at most TASK_SCAN of each),
   * then its done, failed and cancelled ones (at most ENDED_SCAN of each), newest first within each state.
   */
  tasks(tx: Tx, caller: Caller, projects: readonly ProjectRef[]): Promise<Map<string, Task[]>>;
  changes(tx: Tx, r: ProjectRef): Promise<Change[]>;
  change(tx: Tx, changeId: string): Promise<Change | undefined>;
  /**
   * The threads as the machine stream last told of them (the hub's `executors.tracked(r)?.summary`, its orders
   * `lookups`), by `machine/thread`: what makes a running task's lane waiting, idle or stalled. A row reads no live parts.
   */
  threads(tx: Tx, refs: readonly ThreadRef[]): Promise<Map<string, ThreadSeen>>;
  openOrders(tx: Tx, r: ProjectRef): Promise<Set<string>>;
  openRequests(tx: Tx, r: ProjectRef, limit: number): Promise<HumanRequest[]>;
  waitingScreens(tx: Tx, caller: Caller, r: ProjectRef): Promise<{ takeoverReason?: string; taskId?: string }[]>;
  /** Why a bot on fleetd's computers can't start (via `botSpendStop`); undefined while it can. */
  botStopped(tx: Tx, projectId: string): Promise<string | undefined>;
  /**
   * The bots whose lead runs on fleetd's computers while their machine is away (src/leads/failover.ts, `leads.thread_machine`),
   * by `machine/project`. Leads.
   */
  leadsMoved(tx: Tx): Promise<Set<string>>;
  /** Where each bot's active lead currently runs (`coalesce(thread_machine, machine_id)`), by `machine/project`. */
  leadMachines?(tx: Tx): Promise<Map<string, string>>;
  /** Where an unplaced lead would start now (src/leads/place.ts `placeLead`); undefined while no place is online. */
  leadPlace?(tx: Tx, nowMs: number): Promise<string | undefined>;
  /** Whether no model reaches each bot's lead on fleetd's computers (src/leads/no_model.ts). Read only for the rows a
   * lead there would run. */
  hostedNoModel?(tx: Tx, refs: readonly ProjectRef[]): Promise<boolean[]>;
  /** Whether an endpoint is added and no model of it is on, so nothing can run each bot's lead, wherever it runs. */
  noModelOn?(tx: Tx, refs: readonly ProjectRef[]): Promise<boolean[]>;
};

/** A sentence's first word lowered, for a reason said after a colon. */
const lowered = (s: string) => `${s.charAt(0).toLowerCase()}${s.slice(1)}`;

export const SOURCES: StatusSources = {
  projects: async (tx) => (await shownTitles(tx)).map((p) => ({ projectRef: { machineId: p.machineId, projectId: p.projectId }, title: p.title })),
  machine: (tx, id) => machine(tx, id),
  link: async (tx, id) => {
    const l = await machineLink(tx, id);
    // fleetd's computers held for the team, as reported by `heldSaid`: why its bots there can't start, which the apps
    // say under a message the lead hasn't started on, never a bare "Waiting for the lead to start".
    const billing = id === RUNNER_ID && !l?.paused ? await heldSaid(tx) : undefined;
    const paused = l?.paused?.text ?? (billing === undefined ? undefined : lowered(billing));
    return {
      limits: (l?.load?.limits ?? []) as { status?: string; resetsAt?: string }[],
      ...(paused === undefined ? {} : { paused }),
      ...(l?.paused?.text === undefined && billing !== undefined ? { billing: true } : {}),
    };
  },
  trainRepos: async (tx) => (await trains(tx)).map((t) => [t.repo, t.projectRef]),
  mainCiNote: (tx, repo) => mainCiNote(tx, TRAIN_HOST, repo),
  usageGate: (tx, clock, id) => held(tx, clock, id),
  weeks: async () => new Map(),
  chat: async (service, tx, clock, r) => {
    const s = await chatState(tx, clock, r, await chatPorts(service).leads.working(tx, r));
    return chatFacts(s);
  },
  tasks: (tx, caller, projects) => tasksOf(tx, caller, projects),
  changes: (tx, r) => ORDERS.changes(tx, r, CHANGES_READ),
  change: (tx, id) => change(tx, id),
  threads: async (tx, refs) => {
    const machines = [...new Set(refs.map((r) => r.machineId))];
    const read = await together(...machines.map((m) => threads(tx, m, refs.filter((r) => r.machineId === m).map((r) => r.threadId))));
    const out = new Map<string, ThreadSeen>();
    machines.forEach((m, i) => {
      for (const [id, row] of read[i] ?? []) {
        const seen = row.tracked && seenOf(row.thread, row.tracked);
        if (seen) out.set(`${m}/${id}`, seen);
      }
    });
    return out;
  },
  openOrders: (tx, r) => openOrders(tx, r),
  openRequests: (tx, r, limit) => ORDERS.openRequests(tx, limit, r),
  // The bot's own limit only: a member's holds that member's orders, never the lead.
  botStopped: async (tx, projectId) => (await stoppedFor(tx, { projectId }))?.reason,
  /** Only what the asker sees: a row of the sidebar is a bot of whoever looks. */
  leadsMoved: async (tx) =>
    new Set(
      (await tx<{ machine_id: string; project_id: string }[]>`
        select machine_id, project_id from leads where thread_machine is not null and thread_machine <> machine_id`).map((l) => `${l.machine_id}/${l.project_id}`),
    ),
  /** Only what the asker sees: a row of the sidebar is a bot of whoever looks. */
  leadMachines: async (tx) =>
    new Map(
      (await tx<{ machine_id: string; project_id: string; on_machine: string }[]>`
        select machine_id, project_id, coalesce(thread_machine, machine_id) as on_machine from leads`).map((l) => [`${l.machine_id}/${l.project_id}`, l.on_machine]),
    ),
  leadPlace: (tx, nowMs) => placeLead(tx, nowMs),
  hostedNoModel: (tx, refs) => hostedNoModelOf(tx, refs),
  noModelOn: (tx, refs) => noModelOnOf(tx, refs),
  waitingScreens: async (tx, caller, r) =>
    (await browserSessions(tx, caller, { projectRef: r, limit: 100 })).sessions.filter((s) => s.state === "live" && s.control === "agent" && s.takeoverReason !== undefined && s.takeoverReason !== null),
};

/** One line of at most `max` UTF-16 units, with "…" when cut. */
export function clip(s: string, max: number): string {
  const oneLine = s.replace(/[\r\n]/g, " ");
  if (oneLine.length <= max) return oneLine;
  let out = "";
  for (const ch of oneLine) {
    if (out.length + ch.length + 1 > max) break;
    out += ch;
  }
  return `${out}…`;
}

/** A Line: never empty. */
export const line = (s: string, max: number) => {
  const c = clip(s, max);
  return c === "" ? "—" : c;
};

export function prGroup(state: ChangeState): StatusGroup {
  switch (state) {
    case "queued":
    case "reviewing":
      return "in_review";
    case "ready":
    case "rebasing":
    case "ci":
    case "merging":
      return "landing";
    case "merged":
      return "done";
    default:
      return "idle";
  }
}

function prWhy(state: ChangeState): string | undefined {
  return ({ needs_rebase: "needs updating to the latest code", ci_failed: "its checks failed", refused: "turned down by the merge train, which checks and merges PRs", abandoned: "abandoned" } as Record<string, string>)[state];
}

export function agentGroup(status: LaneStatus, pr: ChangeState | undefined, orderOpen: boolean): StatusGroup {
  if (status === "waiting") return "waiting_on_you";
  if (status === "queued" || status === "starting" || status === "working" || status === "stalled") return "working";
  if (pr !== undefined) return prGroup(pr);
  if (status === "done" && !orderOpen) return "done";
  return "idle";
}

const prOf = (c: Change): StatusPr => ({ number: c.prNumber, repo: c.repo, url: clip(c.prUrl, 300) });
const ms = (t: string | undefined) => (t === undefined ? 0 : (parseMs(t) ?? 0));

const ORDER: StatusGroup[] = ["waiting_on_you", "in_review", "working", "landing", "idle", "done"];

/** Counted in full; listed group by group, newest first, at most STATUS_ITEMS_PER_GROUP each. */
export function grouped(items: StatusItem[]): [StatusCounts, StatusItem[]] {
  const counts: StatusCounts = { done: 0, idle: 0, inReview: 0, landing: 0, waitingOnYou: 0, working: 0 };
  const key: Record<string, keyof StatusCounts> = { waiting_on_you: "waitingOnYou", in_review: "inReview", working: "working", landing: "landing", idle: "idle", done: "done" };
  for (const i of items) counts[key[i.group] ?? "idle"]++;
  const out: StatusItem[] = [];
  for (const group of ORDER) {
    const all = items.filter((item) => item.group === group);
    all.sort((a, b) => (a.at === b.at ? 0 : ms(b.at) - ms(a.at)));
    out.push(...all.slice(0, STATUS_ITEMS_PER_GROUP));
  }
  return [counts, out];
}

/** A project's work as its row reads it, every project's read together (`work`). */
type Work = {
  tasks: Task[];
  seen: Map<string, ThreadSeen>;
  changes: Change[];
  open: Set<string>;
  requests: HumanRequest[];
  screens: { takeoverReason?: string; taskId?: string }[];
};

/** A project's work in groups (the hub's groups.ts `read`), from what was read of it. */
function groups(w: Work, needsYou: boolean, now: number, stopped?: string): [StatusCounts, StatusItem[], number] {
  const since = now - WINDOW_MS;
  const live = (t: Task) => (LIVE_STATES as readonly string[]).includes(t.state);
  const tasks = w.tasks.filter((t) => live(t) || (t.endedAt !== undefined && ms(t.endedAt) >= since));
  const { changes, open, requests } = w;
  // Only a task that names the PR (or the other way round) needs its reviews and lane details.
  const listed = new Set(tasks.map((t) => t.taskId));
  const urls = new Set(tasks.map((t) => t.result?.prUrl ?? t.pr));
  const prs: [Change, PrRef][] = changes
    .filter((c) => (c.taskId !== undefined && listed.has(c.taskId)) || urls.has(c.prUrl))
    .map((c) => [c, prRef(c)]);
  const items: StatusItem[] = [];
  const covered = new Set<string>();
  const threads = new Set<string>();
  for (const task of tasks) {
    const thread = task.threadRef ? w.seen.get(`${task.threadRef.machineId}/${task.threadRef.threadId}`) : undefined;
    const lane: { status: LaneStatus; statusReason?: string; pr?: { changeId: string } } = taskLane(task, prs, { ...(thread ? { thread } : {}), live: undefined });
    const reviewer = task.kind === "review";
    if (reviewer && lane.status !== "waiting") continue;
    if (task.threadRef) threads.add(task.threadRef.threadId);
    const ch = reviewer ? undefined : prs.find(([c]) => lane.pr?.changeId === c.changeId)?.[0];
    if (ch) covered.add(ch.changeId);
    const group = agentGroup(lane.status, ch?.state, open.has(task.workstreamId));
    const why = lane.statusReason ?? (ch ? prWhy(ch.state) : undefined);
    const at = [task.createdAt, task.startedAt, task.endedAt, ch?.updatedAt].filter((t): t is string => t !== undefined).reduce((best, t) => (ms(t) > ms(best) ? t : best), task.createdAt);
    items.push({ at, group, ...(ch ? { pr: prOf(ch) } : {}), taskId: task.taskId, title: line(task.title, TITLE), ...(why === undefined ? {} : { why: line(why, WHY) }) });
  }
  for (const c of changes) {
    if (covered.has(c.changeId) || (c.taskId !== undefined && listed.has(c.taskId))) continue;
    const why = prWhy(c.state);
    items.push({ at: c.updatedAt, group: prGroup(c.state), pr: prOf(c), title: line(c.branch, TITLE), ...(why ? { why: line(why, WHY) } : {}) });
  }
  let asks = 0;
  for (const req of requests) {
    if (req.permission && threads.has(req.permission.threadId)) continue;
    asks++;
    const kind = req.secret ? "secret" : req.permission ? "tool prompt" : "approval";
    items.push({ at: req.createdAt, group: "waiting_on_you", title: line(req.text, TITLE), why: line(kind, WHY) });
  }
  for (const sc of w.screens) {
    items.push({ at: isoMs(now), group: "waiting_on_you", ...(sc.taskId === undefined ? {} : { taskId: sc.taskId }), title: line(`Take over the screen: ${sc.takeoverReason ?? ""}`, TITLE), why: line("screen", WHY) });
  }
  if (needsYou && asks === 0 && w.screens.length === 0) items.push({ at: isoMs(now), group: "waiting_on_you", title: line(stopped ?? "The lead's question in chat", TITLE) });
  const running = tasks.filter((t) => t.state === "running" && !t.parked).length;
  const [counts, shown] = grouped(items.filter((i) => (i.group !== "idle" && i.group !== "done") || ms(i.at) >= since));
  return [counts, shown, running];
}

const LIVE_STATES = ["running", "queued", "idle"] as const;
const ENDED_STATES = ["done", "failed", "cancelled"] as const;

/**
 * `StatusSources.tasks` + `StatusSources.threads` in one statement: each project's tasks by state, LEFT JOINing
 * `threads` for the narrow fields `seenOf` reads, so `workOf` takes one round trip instead of two.
 */
async function tasksAndThreadsOf(
  tx: Tx,
  caller: Caller,
  projects: readonly ProjectRef[],
  sinceIso: string,
): Promise<readonly [Map<string, Task[]>, Map<string, ThreadSeen>]> {
  const out = new Map<string, Task[]>(projects.map((r) => [pkey(r), []]));
  const seen = new Map<string, ThreadSeen>();
  const liveKeys = projects
    .flatMap((r) => LIVE_STATES.map((state) => ({ m: r.machineId, p: r.projectId, s: state, l: TASK_SCAN })))
    .map((k, i) => ({ ...k, i }));
  const endedKeys = projects
    .flatMap((r) => ENDED_STATES.map((state) => ({ m: r.machineId, p: r.projectId, s: state, l: ENDED_SCAN })))
    .map((k, i) => ({ ...k, i }));
  if (liveKeys.length === 0) return [out, seen] as const;
  type Row = { data: Task; th_status: string | null; th_model: string | null; th_effort: string | null; th_line: string | null; th_tracked: boolean | null; th_starting: boolean | null };
  // Split live vs ended so ended tasks use `tasks_ended_by_project_state` with `ended_at >= sinceIso` instead of scanning
  // and transferring 100 historical tasks * 3 states * N bots that `groups()` immediately discards.
  const page = lanePage(tx, "status");
  const [liveRows, endedRows] = await together(
    tx<Row[]>`
      select t.data,
             th.th_status,
             th.th_model,
             th.th_effort,
             th.th_line,
             th.th_tracked,
             th.th_starting
      from jsonb_to_recordset(${liveKeys}::jsonb) as k(i int, m text, p text, s text, l int)
      cross join lateral (
        select n, data,
               data -> 'threadRef' ->> 'machineId' as th_m,
               data -> 'threadRef' ->> 'threadId' as th_t
        from tasks where machine_id = k.m and project_id = k.p and state = k.s and state in ('queued', 'running', 'idle') order by n desc limit k.l
      ) t
      left join lateral (
        select th.data ->> 'status' as th_status,
               th.data ->> 'model' as th_model,
               th.data ->> 'effort' as th_effort,
               (select h.line from ${computerStarts(tx)} h where h.session_id = th.thread_id and h.capacity_ms is not null) as th_line,
               (th.tracked is not null) as th_tracked,
               (th.tracked ->> 'activeRunStarting')::boolean as th_starting
        from threads th
        where th.machine_id = t.th_m and th.thread_id = t.th_t
        limit 1
      ) th on true
      order by k.i, t.n desc`,
    tx<LaneRow[]>`
      select ${page.columns}
      from jsonb_to_recordset(${endedKeys}::jsonb) as k(i int, m text, p text, s text, l int)
      cross join lateral (
        select n, ${page.version}, state, data
        from tasks where machine_id = k.m and project_id = k.p and state = k.s and ended_at >= ${sinceIso} order by ended_at desc, n desc limit k.l
      ) t
      order by k.i, t.n desc`,
  );
  for (const row of liveRows) {
    if (!allows(caller, "read", row.data.projectRef.machineId)) continue;
    out.get(pkey(row.data.projectRef))?.push(row.data);
    const ref = row.data.threadRef;
    if (ref && row.th_tracked === true && row.th_status !== null) {
      const s = seenOf(
        { status: row.th_status, ...(row.th_model ? { model: row.th_model } : {}), ...(row.th_effort ? { effort: row.th_effort } : {}), ...(row.th_line ? { line: row.th_line } : {}) },
        { activeRunStarting: row.th_starting === true },
      );
      if (s) seen.set(`${ref.machineId}/${ref.threadId}`, s);
    }
  }
  for (const row of endedRows) {
    const data = page.task(row);
    if (allows(caller, "read", data.projectRef.machineId)) out.get(pkey(data.projectRef))?.push(data);
  }
  return [out, seen] as const;
}

/**
 * `StatusSources.tasks`: one statement for every project and state, each read by the projects' own index
 * (`tasks_by_project`) as `tasks_list` reads one, never a project's tasks once per state.
 */
async function tasksOf(tx: Tx, caller: Caller, projects: readonly ProjectRef[]): Promise<Map<string, Task[]>> {
  const out = new Map<string, Task[]>(projects.map((r) => [pkey(r), []]));
  const keys = projects.flatMap((r) => [
    ...LIVE_STATES.map((state) => ({ m: r.machineId, p: r.projectId, s: state, l: TASK_SCAN })),
    ...ENDED_STATES.map((state) => ({ m: r.machineId, p: r.projectId, s: state, l: ENDED_SCAN })),
  ]).map((k, i) => ({ ...k, i }));
  if (keys.length === 0) return out;
  const rows = await tx<{ data: Task }[]>`
    select t.data from jsonb_to_recordset(${keys}::jsonb) as k(i int, m text, p text, s text, l int)
    cross join lateral (
      select n, data from tasks where machine_id = k.m and project_id = k.p and state = k.s order by n desc limit k.l
    ) t
    order by k.i, t.n desc`;
  for (const { data } of rows) if (allows(caller, "read", data.projectRef.machineId)) out.get(pkey(data.projectRef))?.push(data);
  return out;
}

/** What names the changes of a project's tasks: the tasks themselves and the PRs they gave. */
function wantedOf(tasks: readonly Task[]) {
  const urls = tasks.map((t) => t.result?.prUrl ?? t.pr).filter((u): u is string => u !== undefined);
  return { tids: tasks.map((t) => t.taskId), urls: [...new Set(urls)] };
}

/**
 * Every project's work, read together: a few round trips however many projects there are.
 * Only what the asker sees: a row of the sidebar is a bot of whoever looks.
 */
async function workOf(s: StatusSources, tx: Tx, caller: Caller, projects: readonly ProjectRef[], sinceIso: string): Promise<Map<string, Work>> {
  const keySet = new Set(projects.map(pkey));
  const customChangesRead = s.changes === SOURCES.changes ? Promise.resolve(undefined) : together(...projects.map((r) => s.changes(tx, r)));
  const openOrdersRead =
    s.openOrders === SOURCES.openOrders
      ? tx<{ machine_id: string; project_id: string; n: string }[]>`select machine_id, project_id, n from workstreams where state = 'open'`.then((rows) => {
          const map = new Map<string, Set<string>>();
          for (const row of rows) {
            const k = `${row.machine_id}/${row.project_id}`;
            if (!keySet.has(k)) continue;
            const set = map.get(k);
            if (set) set.add(`W${row.n}`);
            else map.set(k, new Set([`W${row.n}`]));
          }
          return projects.map((r) => map.get(pkey(r)) ?? new Set<string>());
        })
      : together(...projects.map((r) => s.openOrders(tx, r)));
  const openRequestsRead =
    s.openRequests === SOURCES.openRequests
      ? tx<{ project_key: string; data: HumanRequest }[]>`select project_key, data from requests where state = 'open' order by n desc`.then((rows) => {
          const map = new Map<string, HumanRequest[]>();
          for (const row of rows) {
            if (!keySet.has(row.project_key)) continue;
            const list = map.get(row.project_key);
            if (list) {
              if (list.length < 50) list.push(canonicalRequest(row.data));
            } else map.set(row.project_key, [canonicalRequest(row.data)]);
          }
          return projects.map((r) => map.get(pkey(r)) ?? []);
        })
      : together(...projects.map((r) => s.openRequests(tx, r, 50)));
  const screensRead =
    s.waitingScreens === SOURCES.waitingScreens
      ? tx<{ machine_id: string; project_id: string; data: { state?: string; control?: string; takeoverReason?: string | null; taskId?: string } }[]>`
          select machine_id, project_id, data from browser_sessions where state = 'live' order by started_ms desc`.then((rows) => {
          const map = new Map<string, { takeoverReason?: string; taskId?: string }[]>();
          for (const row of rows) {
            const k = `${row.machine_id}/${row.project_id}`;
            if (!keySet.has(k) || !allows(caller, "read", row.machine_id)) continue;
            const d = row.data;
            if (d?.state !== "live" || d.control !== "agent" || d.takeoverReason === undefined || d.takeoverReason === null) continue;
            const item = { takeoverReason: d.takeoverReason, ...(d.taskId === undefined ? {} : { taskId: d.taskId }) };
            const list = map.get(k);
            if (list) {
              if (list.length < 100) list.push(item);
            } else map.set(k, [item]);
          }
          return projects.map((r) => map.get(pkey(r)) ?? []);
        })
      : together(...projects.map((r) => s.waitingScreens(tx, caller, r)));

  const tasksRead =
    s.tasks === SOURCES.tasks && s.threads === SOURCES.threads
      ? tasksAndThreadsOf(tx, caller, projects, sinceIso)
      : s.tasks(tx, caller, projects).then(async (tasks) => {
          const refs = [...tasks.values()].flat().flatMap((t) => (t.threadRef ? [t.threadRef] : []));
          return [tasks, refs.length === 0 ? new Map<string, ThreadSeen>() : await s.threads(tx, refs)] as const;
        });

  const [[tasks, seen], customChanges, open, requests, screens] = await together(tasksRead, customChangesRead, openOrdersRead, openRequestsRead, screensRead);
  let changes: Change[][];
  if (customChanges !== undefined) {
    changes = customChanges;
  } else {
    const sinceIsoBuf = isoMs((parseMs(sinceIso) ?? 0) - 14 * 3_600_000);
    const keys = projects.map((r) => ({ m: r.machineId, p: r.projectId, ...wantedOf(tasks.get(pkey(r)) ?? []) }));
    // Keep a page per bot. The ordered row versions change on any edit or change of membership,
    // including when a task starts naming an older PR. Only changed pages need their JSON again.
    const kept = keptRows<Change[]>(tx, "status/changes");
    const columns = tx`n, ${kept.version} as version, ctid`;
    const rows = await tx<KeptRow[]>`
      select c.key, c.version, ${kept.body(tx`c.key`, tx`c.version`, tx`(
        select json_agg(data order by n desc)::text from changes where ctid = any(c.tids)
      )`)} as body
      from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text, tids text[], urls text[])
      cross join lateral (
        select k.m || '/' || k.p as key, string_agg(version, ',' order by n desc) as version, array_agg(ctid) as tids
        from (
          select distinct on (n) n, version, ctid from (
            (select ${columns} from changes where machine_id = k.m and project_id = k.p and state <> all(array['merged','refused','abandoned']) order by n desc limit ${CHANGES_READ})
            union all
            (select ${columns} from changes where machine_id = k.m and project_id = k.p and updated_at is not null and updated_at >= ${sinceIsoBuf} order by updated_at desc limit ${CHANGES_READ})
            union all
            select ${columns} from changes where machine_id = k.m and project_id = k.p and task_id is not null and task_id = any(k.tids)
            union all
            select ${columns} from changes where machine_id = k.m and project_id = k.p and pr_url is not null and pr_url = any(k.urls)
          ) u order by n desc limit ${CHANGES_READ}
        ) picked
      ) c where c.version is not null`;
    const map = new Map(rows.map((row) => [row.key, kept.take(row)]));
    changes = projects.map((r) => map.get(pkey(r)) ?? []);
  }
  return new Map(
    projects.map((r, i) => [
      pkey(r),
      { tasks: tasks.get(pkey(r)) ?? [], seen, changes: changes[i] ?? [], open: open[i] ?? new Set(), requests: requests[i] ?? [], screens: screens[i] ?? [] },
    ]),
  );
}

/**
 * Each project's chat state, read together behind one savepoint; when one fails, each again behind its own, so a
 * failed one leaves out only its own project's fact, as on the hub.
 */
async function chatsOf(s: StatusSources, service: Service, tx: Tx, clock: Clock, projects: readonly ProjectRef[]) {
  const all = await optional(
    tx,
    async () => {
      if (s.chat === SOURCES.chat) {
        const leads = chatPorts(service).leads;
        if (leads.workingMany !== undefined) {
          return (await chatStates(tx, clock, projects)).map(chatFacts);
        }
        const working = new Set(
          projects.length > 0
            ? await together(...projects.map((r) => leads.working(tx, r))).then((flags) => projects.filter((_, i) => flags[i]).map(pkey))
            : [],
        );
        return (await chatStates(tx, clock, projects, working)).map(chatFacts);
      }
      return await together(...projects.map((r) => s.chat(service, tx, clock, r)));
    },
    false,
  );
  if (all) return all;
  const out: (ChatFacts | undefined)[] = [];
  for (const r of projects) out.push(await optional(tx, () => s.chat(service, tx, clock, r)));
  return out;
}

type Merged = { atMs: number; title: string; prNumber: number; prUrl?: string };

/**
 * Per project of `projects`: its latest merge (from `pr.merged`, titled by the writer task, else the order), and its PRs in flight.
 * Only what the asker sees, counts too: a row of the sidebar is a bot of whoever looks.
 */
async function readChanges(s: StatusSources, tx: Tx, projects: readonly ProjectRef[]): Promise<[Map<string, Merged>, Map<string, number>]> {
  const keys = projects.map((r) => ({ m: r.machineId, p: r.projectId }));
  const inFlightQuery = tx<{ pk: string; n: string }[]>`
    select machine_id || '/' || project_id as pk, count(*) as n from changes
    where state in ('queued', 'reviewing', 'ready', 'rebasing', 'ci', 'merging') group by 1`;
  if (s.change === SOURCES.change) {
    // One round trip: each project's newest merge joined directly to its change, writer task title, and order title.
    const [counted, rows] = await together(
      inFlightQuery,
      tx<{ at: string; pk: string; pr: string | null; change_pr: string | null; pr_url: string | null; task_title: string | null; ws_title: string | null }[]>`
        select k.m || '/' || k.p as pk,
               e.created_ms as at,
               e.pr,
               c.change_pr,
               c.pr_url,
               t.title as task_title,
               w.title as ws_title
        from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
        cross join lateral (
          select created_ms,
                 data #>> '{data,prNumber}' as pr,
                 case when data #>> '{data,changeId}' ~ '^X[0-9]{1,15}$' then substring(data #>> '{data,changeId}' from 2)::bigint end as change_n
          from events where type = 'pr.merged' and machine_id = k.m and project_id = k.p order by seq desc limit 1
        ) e
        left join lateral (
          select data ->> 'prNumber' as change_pr,
                 data ->> 'prUrl' as pr_url,
                 case when data ->> 'taskId' ~ '^T[0-9]{1,15}$' then substring(data ->> 'taskId' from 2)::bigint end as task_n,
                 case when data ->> 'workstreamId' ~ '^W[0-9]{1,15}$' then substring(data ->> 'workstreamId' from 2)::bigint end as ws_n
          from changes c where c.n = e.change_n limit 1
        ) c on true
        left join lateral (
          select data ->> 'title' as title from tasks t where t.n = c.task_n limit 1
        ) t on true
        left join lateral (
          select data ->> 'title' as title from workstreams w where w.n = c.ws_n limit 1
        ) w on true`,
    );
    const inFlight = new Map(counted.map((row) => [row.pk, Number(row.n)]));
    const merges = new Map<string, Merged>();
    for (const row of rows) {
      const title = row.task_title ?? row.ws_title ?? undefined;
      const prNumber =
        row.pr !== null && /^[0-9]+$/.test(row.pr)
          ? Number(row.pr)
          : row.change_pr !== null && /^[0-9]+$/.test(row.change_pr)
            ? Number(row.change_pr)
            : 0;
      merges.set(row.pk, {
        atMs: Number(row.at),
        title: title ?? `PR #${prNumber}`,
        prNumber,
        ...(row.pr_url ? { prUrl: row.pr_url } : {}),
      });
    }
    return [merges, inFlight];
  }
  const [counted, rows] = await together(
    inFlightQuery,
    tx<{ at: string; pk: string; change: string | null; pr: string | null }[]>`
      select k.m || '/' || k.p as pk, e.created_ms as at, e.data #>> '{data,changeId}' as change, e.data #>> '{data,prNumber}' as pr
      from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
      cross join lateral (
        select created_ms, data from events where type = 'pr.merged' and machine_id = k.m and project_id = k.p order by seq desc limit 1
      ) e`,
  );
  const inFlight = new Map(counted.map((row) => [row.pk, Number(row.n)]));
  const latest = new Map(rows.map((row) => [row.pk, row]));
  const merges = new Map<string, Merged>();
  const read = await together(
    ...[...latest.values()].map(async ({ change: changeId }) => {
      const c = changeId?.startsWith("X") ? await s.change(tx, changeId) : undefined;
      const title = (c?.taskId ? await taskTitle(tx, c.taskId) : undefined) ?? (c?.workstreamId ? await workstreamTitle(tx, c.workstreamId) : undefined);
      return [c, title] as const;
    }),
  );
  [...latest].forEach(([pk, { at, pr }], i) => {
    const [c, title] = read[i] ?? [undefined, undefined];
    const prNumber = pr !== null && /^[0-9]+$/.test(pr) ? Number(pr) : (c?.prNumber ?? 0);
    merges.set(pk, { atMs: Number(at), title: title ?? `PR #${prNumber}`, prNumber, ...(c?.prUrl ? { prUrl: c.prUrl } : {}) });
  });
  return [merges, inFlight];
}

/** An offline machine's mark: since its last heartbeat. */
function machineStale(m: Machine, now: number): StaleMark | undefined {
  if (m.status !== "offline") return undefined;
  const seen = parseMs(m.lastSeenAt) ?? now;
  return { reason: line(`${m.machineId} has been offline since ${clockText(seen, now, TZ)} UTC`, 200), since: isoMs(seen) };
}

/**
 * `work`'s answer, or undefined when it fails: behind a savepoint, so a failed statement leaves the transaction as it
 * was (Postgres ends a transaction at its first error otherwise) and the call goes on without the fact.
 */
async function optional<T>(tx: Tx, work: () => Promise<T>, warn = true): Promise<T | undefined> {
  await tx.unsafe("savepoint status_optional");
  try {
    const out = await work();
    await tx.unsafe("release savepoint status_optional");
    return out;
  } catch (error) {
    await tx.unsafe("rollback to savepoint status_optional");
    if (warn) console.warn(`status: a fact left out of a row: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * Every project's row the caller reads (only `only`'s when given), by title, read at `now`.
 * Only what the asker sees: a row for each bot its reader sees.
 */
export async function statusRows(service: Service, tx: Tx, caller: Caller, clock: Clock, s: StatusSources = SOURCES, only?: ProjectRef): Promise<ProjectStatusRow[]> {
  const now = clock.now();
  const listed =
    only !== undefined && s.projects === SOURCES.projects
      ? (
          await tx<{ machine_id: string; project_id: string; title: string }[]>`
            select machine_id, project_id, data ->> 'title' as title from projects
            where machine_id = ${only.machineId} and project_id = ${only.projectId}
              and not exists (select 1 from repos r where r.checkout_machine_id = projects.machine_id
                and r.checkout_project_id = projects.project_id and not (r.machine_id = projects.machine_id and r.project_id = projects.project_id))`
        ).map((p) => ({ projectRef: { machineId: p.machine_id, projectId: p.project_id }, title: p.title }))
      : await s.projects(tx);
  const projects = listed
    .filter((p) => only === undefined || (p.projectRef.machineId === only.machineId && p.projectRef.projectId === only.projectId))
    .filter((p) => allows(caller, "read", p.projectRef.machineId))
    .map((p) => [pkey(p.projectRef), p.title, p.projectRef] as const)
    .sort((a, b) => {
      const ta = a[1].toLowerCase();
      const tb = b[1].toLowerCase();
      return ta < tb ? -1 : ta > tb ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
  if (projects.length === 0) return [];
  // Status never fails on the metrics: a row whose 7-day fact can't be read leaves it out.
  // Skip the savepoint round trips when using the default no-op weeks source.
  const weeks =
    s.weeks === SOURCES.weeks
      ? new Map<string, { merged: number; throughFleetdPct?: number }>()
      : ((await optional(tx, () => s.weeks(tx, now))) ?? new Map<string, { merged: number; throughFleetdPct?: number }>());
  // The lead chat's own rule, so the row and the chat's needs-you dot never disagree; a read that announces nothing.
  const refs = projects.map(([, , r]) => r);
  const [chats, leadMachines] = await together(
    chatsOf(s, service, tx, clock, refs),
    s.leadMachines ? s.leadMachines(tx) : Promise.resolve(undefined),
  );
  // By itself: a computer that runs no agents is found over every bot (`cantRunAgents`).
  const place = s.leadPlace ? await s.leadPlace(tx, now) : undefined;
  const anyPlace = s.leadPlace ? place !== undefined : undefined;
  // Leads can start on fleetd's computers only (the team has none of its own), and `heldSaid` holds those.
  const onlyHeld = anyPlace === false && (await pickOf(tx)) === "hosted_only" ? await heldSaid(tx) : undefined;
  const machineIds = [...new Set([...refs.map((r) => r.machineId), ...(leadMachines ? [...leadMachines.values()] : [])])];
  const onHosted = (pk: string, r: ProjectRef) => (leadMachines?.get(pk) ?? r.machineId) === RUNNER_ID;
  // No model connected for fleetd's computers, read only when a lead runs there or an unplaced one would start there.
  // Each bot's own: its lead's model decides which company it needs.
  const hostedRefs = refs.filter((r, i) => place === RUNNER_ID || onHosted(projects[i]![0], r));
  const noModelRead =
    s.hostedNoModel !== undefined && hostedRefs.length > 0
      ? s.hostedNoModel(tx, hostedRefs).then((no) => new Set(hostedRefs.filter((_, i) => no[i]).map(pkey)))
      : Promise.resolve(new Set<string>());
  const stoppedBotsRead =
    s.botStopped === SOURCES.botStopped
      ? refs.some((r, i) => onHosted(projects[i]![0], r))
        ? stoppedBotsOf(tx).then((stopped) => refs.map((r, i) => (onHosted(projects[i]![0], r) ? stopped.get(r.projectId) : undefined)))
        : Promise.resolve(refs.map(() => undefined))
      : together(...refs.map((r, i) => (onHosted(projects[i]![0], r) ? s.botStopped(tx, r.projectId) : Promise.resolve(undefined))));
  const sinceIso = isoMs(now - WINDOW_MS);
  const defaultMachines = s.machine === SOURCES.machine && s.usageGate === SOURCES.usageGate && s.link === SOURCES.link;
  const stoppedUsage = new Set<string>();
  const machineFactsRead = defaultMachines
    ? together(
        tx<{ machine_id: string; data: Machine }[]>`select machine_id, data from machines where machine_id = any(${tx.array(machineIds, "text")})`,
        heldMany(tx, clock, machineIds),
        tx<{ machine_id: string; load: { limits?: { status?: string; resetsAt?: string }[] } | null; paused: { text?: string } | null }[]>`
          select machine_id, load, paused from machine_links where machine_id = any(${tx.array(machineIds, "text")})`,
        machineIds.includes(RUNNER_ID) ? heldSaid(tx) : Promise.resolve(undefined),
      ).then(async ([mRows, gates, lRows, billing]) => {
        if (gates.size) {
          const keys = refs.flatMap(ref => {
            const gate = gates.get(leadMachines?.get(pkey(ref)) ?? ref.machineId);
            return gate ? [{ m: ref.machineId, p: ref.projectId, since: gate.since }] : [];
          });
          // The lead thread's machine as a CASE, not a coalesce, so `events_by_thread_id` takes it (src/chat/messages.ts `leadRunEnd`).
          const stopped = await tx<{ pk: string }[]>`select k.m || '/' || k.p as pk
            from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text, since text)
            join leads l on l.machine_id = k.m and l.project_id = k.p
            cross join lateral (select type, data from events where machine_id = case when l.thread_machine is null then l.machine_id else l.thread_machine end
              and thread_id = l.thread_id and type in ('thread.started', 'thread.usage_limited', 'thread.interrupted', 'thread.completed', 'thread.failed')
              order by seq desc limit 1) last_turn
            where last_turn.type = 'thread.interrupted' and last_turn.data #>> '{data,reason}' = 'usage_stopped' and last_turn.data ->> 'at' >= k.since`;
          for (const row of stopped) stoppedUsage.add(row.pk);
        }
        const mMap = new Map(mRows.map((r) => [r.machine_id, r.data]));
        const lMap = new Map(lRows.map((r) => [r.machine_id, r]));
        return machineIds.map((id) => {
          const l = lMap.get(id);
          const held = id === RUNNER_ID && !l?.paused && billing !== undefined;
          const paused = l?.paused?.text ?? (held ? lowered(billing) : undefined);
          const limits = (l?.load?.limits ?? []) as { status?: string; resetsAt?: string }[];
          return [mMap.get(id), gates.get(id)?.reason, { limits, ...(paused === undefined ? {} : { paused }), ...(held ? { billing: true } : {}) }] as const;
        });
      })
    : together(...machineIds.map((id) => together(s.machine(tx, id), s.usageGate(tx, clock, id), s.link(tx, id))));
  const [[merges, inFlight], stale, trainRepos, machineFacts, work, stoppedBots, movedLeads, bulkCiNotes, noModel, switchedOff] = await together(
    readChanges(s, tx, refs),
    view(tx, now),
    s.trainRepos(tx),
    machineFactsRead,
    workOf(s, tx, caller, refs, sinceIso),
    // A bot on fleetd's computers whose own spend limit is reached: its lead can't start, which the apps say for it alone.
    stoppedBotsRead,
    leadMachines !== undefined ? Promise.resolve(new Set<string>()) : s.leadsMoved(tx),
    s.mainCiNote === SOURCES.mainCiNote ? mainCiNotes(tx, TRAIN_HOST) : Promise.resolve(undefined),
    noModelRead,
    s.noModelOn ? s.noModelOn(tx, refs) : Promise.resolve([]),
  );
  // An unplaced lead, or one whose machine went, starts on fleetd's computers: blocked there only for want of a model.
  const placeNeedsModel = (pk: string) => place === RUNNER_ID && noModel.has(pk);
  const allRepos = trainRepos.map(([repo, p]) => [repo.toLowerCase(), pkey(p)] as const);
  const shownRepos = [...new Set(allRepos.filter(([, p]) => projects.some(([pk]) => pk === p)).map(([repo]) => repo))];
  const notes = new Map(shownRepos.map((repo, i) => [repo, i]));
  const ciNotes =
    bulkCiNotes !== undefined
      ? shownRepos.map((repo) => bulkCiNotes.get(repo))
      : await together(...shownRepos.map((repo) => s.mainCiNote(tx, repo)));
  const byMachine = new Map(machineIds.map((id, i) => [id, machineFacts[i] as [Machine | undefined, string | undefined, Awaited<ReturnType<StatusSources["link"]>>]]));
  const out: ProjectStatusRow[] = [];
  for (const [index, [pk, title, r]] of projects.entries()) {
    const execMachine = leadMachines?.get(pk);
    const lookupMachine = execMachine ?? r.machineId;
    const [m, gate, link] = byMachine.get(lookupMachine) as [Machine | undefined, string | undefined, Awaited<ReturnType<StatusSources["link"]>>];
    const mname = m?.name ?? lookupMachine;
    const repos = allRepos.filter(([, p]) => p === pk).map(([repo]) => repo);
    const usagePaused = stoppedUsage.has(pk) ? undefined : gate?.startsWith("usage: ") ? gate.slice(7) : gate;
    // A window claude rejected, until it resets: an older node keeps reporting it after.
    let usageHit: number | null | undefined;
    for (const l of link.limits) {
      if (l.status !== "rejected") continue;
      const resets = l.resetsAt === undefined ? undefined : parseMs(l.resetsAt);
      if (resets !== undefined && resets <= now) continue;
      const v = resets ?? null;
      usageHit = usageHit === undefined || usageHit === null ? v : v === null ? usageHit : Math.max(usageHit, v);
    }
    // A red main stops nothing (the train keeps merging): a warning, never a block.
    let warning: string | undefined;
    for (const repo of repos) {
      const note = ciNotes[notes.get(repo) ?? -1];
      if (note !== undefined) {
        warning = repos.length > 1 ? `${note} in ${repo}` : note;
        break;
      }
    }
    // Evaluate availability from where the lead actually runs (or whether any eligible place is online when unplaced).
    const leadMoved = leadMachines === undefined && movedLeads.has(pk);
    // What blocks it, as the hub's row rules say it, and the one action that fixes it (the button beside it).
    let said: MachineFacts | undefined;
    let mark: StaleMark | undefined;
    let usagePausedOn: string | undefined;
    let planHolds = false;
    if (leadMachines !== undefined && execMachine === undefined && anyPlace === true) {
      // Unplaced bot, and at least one eligible computer is ready to start its lead.
      said = switchedOff[index] === true ? { name: mname, noModelOn: true } : placeNeedsModel(pk) ? { name: mname, noMachine: true, needsModel: true } : undefined;
    } else if (leadMachines !== undefined && execMachine !== undefined && m === undefined && lookupMachine !== RUNNER_ID) {
      // Lead's previous machine was removed and no eligible computer has taken it over yet. Held by `heldSaid`,
      // it says so, as a bot that started there does: with no machine left, none is "online" to wait for.
      planHolds = onlyHeld !== undefined;
      if (onlyHeld !== undefined) said = { name: mname, paused: lowered(onlyHeld) };
      else said = anyPlace === true && switchedOff[index] === true ? { name: mname, noModelOn: true } : anyPlace !== true || placeNeedsModel(pk) ? { name: mname, noMachine: true, needsModel: placeNeedsModel(pk) } : undefined;
    } else if (leadMachines !== undefined && execMachine === undefined && anyPlace === false && lookupMachine !== RUNNER_ID && m?.status === "offline") {
      // Unplaced bot with no eligible computer online right now: plain waiting state without blaming a home machine.
      said = { name: mname, noMachine: true };
    } else {
      // On fleetd's computers with no model: nothing runs its lead until one is connected. On a machine of the team's
      // whose model login went (claude's own, `degradedCause` "claude_login"): the same, said the same.
      // Or an endpoint is added and none of its models is on: that is what to do, not another connection.
      const noModelOn = switchedOff[index] === true && link.paused === undefined && !leadMoved;
      const hostedNoModel = !noModelOn && lookupMachine === RUNNER_ID && noModel.has(pk) && link.paused === undefined && !leadMoved;
      said = {
        name: mname,
        status: m?.status,
        degradedReason: m?.degradedReason,
        usagePaused,
        usageHit: usageHit === undefined || usageHit === null ? usageHit : `${clockText(usageHit, now, TZ)} UTC`,
        paused: link.paused,
        leadMoved,
        ...(hostedNoModel ? { noMachine: true } : {}),
        noModelOn,
        needsModel: !noModelOn && (hostedNoModel || (m?.status === "degraded" && m.degradedCause === "claude_login")),
      };
      mark = m && !leadMoved ? machineStale(m, now) : undefined;
      usagePausedOn = usagePaused !== undefined && m?.status !== "offline" && !leadMoved ? lookupMachine : undefined;
    }
    let blocked = said === undefined ? undefined : machineBlock(said);
    let fix: BlockedFix | undefined = said === undefined ? undefined : machineFix(said);
    // Held by `heldSaid`: Billing fixes it.
    if (blocked !== undefined && fix === undefined && (planHolds || (blocked === link.paused && link.billing === true))) fix = "billing";
    const stopped = stoppedBots[index];
    if (blocked === undefined && stopped !== undefined) {
      // The bot's own spend limit, kept in Billing.
      blocked = lowered(stopped);
      fix = "billing";
    }
    const chat = chats[index];
    // Its account stopped (src/vault/account_stop.ts): the bot's state is "needs you" by it, and this says why.
    if (chat?.needsYou === true) blocked ??= chat.stopped;
    const [counts, items, agents] = groups(work.get(pk) as Work, chat?.needsYou === true, now, chat?.stopped);
    const facts: Facts = { needsYou: chat?.needsYou === true, ...(blocked === undefined ? {} : { blocked }), agents, inFlight: inFlight.get(pk) ?? 0, leadWorking: chat?.leadWorking === true };
    // Its machine first (when relevant), then GitHub and the merge train of its repos.
    for (const repo of repos) {
      if (mark) break;
      for (const source of [github(repo), train(repo)]) {
        const st = stale(source);
        if (st) {
          mark = { reason: line(st.reason, 200), since: isoMs(st.sinceMs) };
          break;
        }
      }
    }
    const merged = merges.get(pk);
    const week = weeks.get(pk);
    out.push({
      agentsRunning: Math.max(0, facts.agents),
      asOf: isoMs(now),
      ...(facts.blocked === undefined ? {} : { blockedReason: line(facts.blocked, 160), ...(fix === undefined ? {} : { blockedFix: fix }) }),
      counts,
      ...(leadMoved ? { leadMoved: true } : {}),
      items,
      ...(merged
        ? {
            lastMerged: {
              at: isoMs(merged.atMs),
              ...(merged.prNumber > 0 ? { prNumber: merged.prNumber } : {}),
              ...(merged.prUrl !== undefined && merged.prUrl !== "" && merged.prUrl.length <= 300 ? { prUrl: merged.prUrl } : {}),
              title: line(merged.title, 120),
            },
          }
        : {}),
      ...(week ? { merged7d: week.merged } : {}),
      projectRef: r,
      ...(mark ? { stale: mark } : {}),
      state: stateOf(facts),
      ...(week?.throughFleetdPct === undefined ? {} : { throughFleetdPct7d: week.throughFleetdPct }),
      title: line(title, 120),
      ...(usagePausedOn === undefined ? {} : { usagePausedOn, usagePausedReason: line(usagePaused as string, 160) }),
      ...(warning === undefined ? {} : { warning: line(warning, 160) }),
    });
  }
  return out;
}

const unread = (error: unknown) => new ToolError("failed", `The status rows were not read: ${(error as Error).message ?? error}`);

/** `status_get`: the projects' rows, or one project's row. */
export async function statusGet({ tx, caller, clock, service }: Call, input: StatusGetInput, s: StatusSources = SOURCES): Promise<StatusGetOutput> {
  const r = input.projectRef;
  if (!r) {
    let rows: ProjectStatusRow[];
    try {
      rows = await statusRows(service, tx, caller, clock, s);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw unread(error);
    }
    return { rows: rows.slice(0, ROWS_MAX), ...(rows.length > ROWS_MAX ? { truncated: true } : {}) };
  }
  requireRole(caller, "read", r.machineId);
  let row: ProjectStatusRow | undefined;
  try {
    [row] = await statusRows(service, tx, caller, clock, s, r);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw unread(error);
  }
  if (!row) throw new ToolError("not_found", `There is no bot ${r.machineId}/${r.projectId}.`, "status_get without a projectRef lists them.");
  return { row };
}
