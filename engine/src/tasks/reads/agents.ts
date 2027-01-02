// agents_list (the hub's agents/index.ts and agents/tools.ts): every agent of the projects the key reads, as one
// row each: its live tasks, those that ended since `endedSince`, those that ended but whose agent still runs (a
// Monitor, a box on fleetd's computers: ../still_up.ts), shown idle with what it waits on, and each project's lead. A
// lane is built as the orders board builds it (src/orders/board.ts); what a lane says of its thread is what the machine's stream last
// wrote (`tracked`, src/tasks/executor/store.ts), where the hub reads its executor's memory. The hub's sort and its
// rows are imported (fleetd/hub/agents/sort).
import type { AgentRow, AgentsListInput, AgentsListOutput, Change, Lead, PrRef, ProjectRef, Task, TaskState, ThreadRef } from "fleetd/contracts";
import { AGENTS_MAX, ENDED_SCAN, row, sortRows, TASK_SCAN } from "fleetd/hub/agents/sort";
import { isoMs } from "fleetd/hub/store/time";
import { allows, type Call, type Caller, requireRole, type Service, together, type Tx } from "../../area.ts";
import { leadsRead } from "../../leads/leads.ts";
import { leadLane, prRef, profiled, taskLane } from "../../orders/board.ts";
import { profileRunsOf, seenOf, type ThreadSeen } from "../../orders/sources.ts";
import { profiles as profileStore } from "../../projects/profiles.ts";
import { threadsAt } from "../executor/store.ts";
import { asLive, stillUp, upLane, upTasks, idleSeen } from "../still_up.ts";
import { SOURCES as DEFAULT_SOURCES, type Sources } from "./sources.ts";

/** Changes read per project to find its tasks' PRs. */
const PROJECT_CHANGES = 200;

const keyOf = (r: ProjectRef) => `${r.machineId}\u0000${r.projectId}`;

/** The projects the key may read, with their titles; only `only` when given. */
async function readableProjects(tx: Tx, caller: Caller, only: ProjectRef | undefined, sources: Sources): Promise<Map<string, { r: ProjectRef; title: string }>> {
  const out = new Map<string, { r: ProjectRef; title: string }>();
  for (const p of await sources.projects(tx, { machineId: only?.machineId })) {
    const r = { machineId: p.machineId, projectId: p.projectId };
    if (!allows(caller, "read", p.machineId)) continue;
    if (only && only.projectId !== r.projectId) continue;
    out.set(keyOf(r), { r, title: p.title });
  }
  return out;
}

/** Only what the asker sees: the list of agents is of the bots of whoever asks. */
async function tasksIn(tx: Tx, project: ProjectRef | undefined, state: TaskState, limit: number, endedSince?: string): Promise<Task[]> {
  const rows = project
    ? endedSince !== undefined
      ? await tx<{ data: Task }[]>`
          select data from tasks
          where machine_id = ${project.machineId} and project_id = ${project.projectId} and state = ${state} and ended_at >= ${endedSince}
          order by ended_at desc, n desc limit ${limit}`
      : await tx<{ data: Task }[]>`
          select data from tasks
          where machine_id = ${project.machineId} and project_id = ${project.projectId} and state = ${state}
          order by n desc limit ${limit}`
    : endedSince !== undefined
      ? await tx<{ data: Task }[]>`
          select data from tasks
          where state = ${state} and ended_at >= ${endedSince}
          order by n desc limit ${limit}`
      : await tx<{ data: Task }[]>`
          select data from tasks
          where state = ${state}
          order by n desc limit ${limit}`;
  return rows.map((row) => row.data);
}

const threadKey = (r: ThreadRef) => `${r.machineId}\u0000${r.threadId}`;

/** What a stored thread recorded of its run, without the status the stream last said; and why it waits in line. */
type Recorded = Partial<ThreadSeen>;
const recorded = (summary: Recorded | undefined): Recorded | undefined =>
  summary?.model || summary?.effort || summary?.line
    ? { ...(summary.model ? { model: summary.model } : {}), ...(summary.effort ? { effort: summary.effort } : {}), ...(summary.line ? { line: summary.line } : {}) }
    : undefined;

/**
 * What lanes show of their threads: the status, model and effort the machine's stream last said, all read in one
 * statement, and each one's live parts.
 */
async function seen(tx: Tx, refs: ThreadRef[], sources: Sources): Promise<(r: ThreadRef) => { thread?: ThreadSeen | Recorded; live: Awaited<ReturnType<Sources["live"]>> }> {
  const [rows, live] = await together(threadsAt(tx, refs), Promise.all(refs.map(async (r) => [threadKey(r), await sources.live(tx, r)] as const)));
  const parts = new Map(live);
  return (r) => {
    const t = rows.get(threadKey(r));
    // A row the stream no longer tracks keeps the model and effort it recorded, never its stale status: the lane's
    // status follows the task, and its label the run, not today's profile.
    const thread = t?.tracked ? seenOf(t.thread, t.tracked) : recorded(t?.thread);
    return { ...(thread ? { thread } : {}), live: parts.get(threadKey(r)) };
  };
}

/**
 * Every agent in scope as a row, sorted, and whether the list was cut to `max`: the projects and tasks, then each
 * project's changes, lead and lead profile and the team's default profile, then every lane's thread, each step's reads sent together: a few round
 * trips however many projects and agents.
 * Only what the asker sees: the list of agents is of the bots of whoever asks.
 */
export async function rows(service: Service, tx: Tx, caller: Caller, project: ProjectRef | undefined, endedSince: string | undefined, max: number, sources: Sources, nowMs: number): Promise<[AgentRow[], boolean]> {
  const live = ["running", "queued", "idle"] as const;
  const ended = endedSince === undefined ? [] : (["done", "failed", "cancelled"] as const);
  const defaultProfiles = sources.defaultProfile === DEFAULT_SOURCES.defaultProfile && sources.profileRuns === DEFAULT_SOURCES.profileRuns;
  const defaultLeads = sources.lead === DEFAULT_SOURCES.lead && sources.leadProfile === DEFAULT_SOURCES.leadProfile;
  const defaultChanges = sources.changes === DEFAULT_SOURCES.changes;
  // Round 1: projects, still-up ended tasks, live + recent ended tasks, and (when default) profiles all together.
  const [projects, maybeUp, profileList, ...scanned] = await together(
    readableProjects(tx, caller, project, sources),
    upTasks(tx, project, TASK_SCAN, nowMs).then(async (found) => ({ found, up: await stillUp(tx, found, nowMs) })),
    defaultProfiles ? profileStore.list(tx) : Promise.resolve(undefined),
    ...live.map((state) => tasksIn(tx, project, state, TASK_SCAN)),
    ...ended.map((state) => tasksIn(tx, project, state, ENDED_SCAN, endedSince)),
  );
  // An ended task whose agent still runs (a Monitor, a box: ../still_up.ts) is listed as at work, idle on it.
  const { up } = maybeUp;
  const recent = scanned.flatMap((found, i) => (i < live.length ? found : found.filter((t) => !up.has(t.taskId) && t.endedAt !== undefined && endedSince !== undefined && t.endedAt >= endedSince)));
  const tasks = [...recent, ...maybeUp.found.filter((t) => up.has(t.taskId))];
  const shown = tasks.filter((t) => projects.has(keyOf(t.projectRef)));
  const withTasks = new Set(shown.map((t) => keyOf(t.projectRef)));
  const all = [...projects.values()];
  const taskIds = [...new Set(shown.map((t) => t.taskId))];
  const prUrls = [...new Set(shown.map((t) => t.result?.prUrl ?? t.pr).filter((u): u is string => u !== undefined))];

  // Fetch only changes linked to `shown` tasks by taskId or prUrl instead of the last 200 historical rows per bot.
  const changesRead = defaultChanges
    ? taskIds.length === 0 && prUrls.length === 0
      ? Promise.resolve(all.map(() => [] as [Change, PrRef][]))
      : (prUrls.length > 0
          ? tx<{ m: string; p: string; data: Change }[]>`
              select distinct on (u.n) u.machine_id as m, u.project_id as p, u.data
              from (
                select n, machine_id, project_id, data from changes where task_id is not null and task_id = any(${tx.array(taskIds, "text")}::text[])
                union all
                select n, machine_id, project_id, data from changes where pr_url is not null and pr_url = any(${tx.array(prUrls, "text")}::text[])
              ) u
              order by u.n desc`
          : tx<{ m: string; p: string; data: Change }[]>`
              select machine_id as m, project_id as p, data from changes where task_id is not null and task_id = any(${tx.array(taskIds, "text")}::text[]) order by n desc`
        ).then((rows) => {
          const by = new Map<string, [Change, PrRef][]>();
          for (const row of rows) {
            const k = `${row.m}\u0000${row.p}`;
            const list = by.get(k);
            const entry: [Change, PrRef] = [row.data, prRef(row.data)];
            if (list) list.push(entry);
            else by.set(k, [entry]);
          }
          return all.map((p) => by.get(keyOf(p.r)) ?? []);
        })
    : together(...all.map(async ({ r }) => (withTasks.has(keyOf(r)) ? (await sources.changes(tx, r, PROJECT_CHANGES)).map((c) => [c, prRef(c)] as [Change, PrRef]) : [])));

  // Batch leads + leadProfiles into one `leadsRead` query instead of 2*N queries.
  const leadsAndProfilesRead = defaultLeads
    ? leadsRead(tx, all.map((p) => p.r)).then((list) => {
        const by = new Map(list.map((l) => [keyOf(l.lead.projectRef), l]));
        return {
          leads: all.map((p) => {
            const l = by.get(keyOf(p.r));
            return l ? { lead: l.lead, thread: l.thread } : undefined;
          }),
          profiles: all.map((p) => by.get(keyOf(p.r))?.profile),
        };
      })
    : together(
        together(...all.map(({ r }) => sources.lead(service, tx, r))),
        together(...all.map(({ r }) => sources.leadProfile(tx, r))),
      ).then(([leads, profiles]) => ({ leads, profiles }));

  const fallbackRead = defaultProfiles
    ? Promise.resolve(profileList?.find((p) => p.default)?.name)
    : sources.defaultProfile(tx);
  const runsRead = defaultProfiles
    ? Promise.resolve(profileRunsOf(profileList ?? []))
    : sources.profileRuns(tx);

  // Round 2: changes, batched leads+profiles, and task thread summaries all together.
  const [changes, lp, fallback, look, runs] = await together(
    changesRead,
    leadsAndProfilesRead,
    fallbackRead,
    seen(tx, shown.flatMap((t) => (t.threadRef ? [t.threadRef] : [])), sources),
    runsRead,
  );
  const ofProject = new Map(all.map((p, i) => [keyOf(p.r), { ...p, changes: changes[i] ?? [], lead: lp.leads[i], profile: lp.profiles[i] }]));
  const out: AgentRow[] = [];
  for (const own of shown) {
    // A task with no profile of its own shows the team's default, which it runs on.
    const task = profiled(own, fallback);
    const p = ofProject.get(keyOf(task.projectRef));
    if (!p) continue;
    const looked = task.threadRef ? look(task.threadRef) : { live: undefined };
    const waits = up.get(task.taskId);
    const lane = waits ? upLane(taskLane(asLive(task), p.changes, { ...looked, thread: idleSeen(looked.thread) }, runs), waits) : taskLane(task, p.changes, looked, runs);
    out.push(row(lane, task.projectRef, p.title, task));
  }
  const led = [...ofProject.values()].filter((p) => p.lead !== undefined);
  // Each lead's thread on the machine it runs on: its bot's, or fleetd's computers while that machine is down.
  const leadLook = led.length === 0 ? () => ({ live: undefined }) : await seen(tx, led.map((p) => (p.lead as { thread: ThreadRef }).thread), sources);
  for (const p of led) {
    const { lead, thread } = p.lead as { lead: Lead; thread: ThreadRef };
    const lane = leadLane(lead, p.title, leadLook(thread), p.profile, runs);
    out.push(row({ ...lane, threadRef: thread }, p.r, p.title, undefined));
  }
  sortRows(out);
  return [out.slice(0, max), out.length > max];
}

export async function agentsList({ tx, caller, clock, service }: Call, input: AgentsListInput, sources: Sources): Promise<AgentsListOutput> {
  if (input.projectRef) requireRole(caller, "read", input.projectRef.machineId);
  const [agents, truncated] = await rows(service, tx, caller, input.projectRef, input.endedSince, AGENTS_MAX, sources, clock.now());
  return {
    agents,
    at: isoMs(clock.now()),
    next: "agent_work with a row's threadRef reads what it did; live { agent: laneId } streams its text.",
    ...(truncated ? { truncated: true } : {}),
  };
}
