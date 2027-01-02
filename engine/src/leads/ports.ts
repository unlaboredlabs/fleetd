// What the leads area reaches in other areas, each behind a small interface (the hub's leads/seams.ts `queuePorts`
// and project_lead/owner.ts):
//
// - `turns`: the write queue and the usage gate (the tasks area's src/tasks/queue and src/tasks/usage). A turn sent to
//   a thread is delivered in a moment, or queued for its machine.
// - `machines`: whether a machine and a thread are known, and whether the machine is linked: the link area's
//   `machine` and `machineLink`, and the hub's `threads` rows, which the tasks area writes.
// - `link`: a frame down a machine's link, whichever instance holds it: the link area's `links(service).send`.
// - `projects`: a machine's projects with their workspace roots (the projects area). The stand-in reads the hub's
//   `projects` rows, which that area writes.
// - `directory`: which of fleetd's agents a session is (the tasks area's `Directory`, the memory area's refresh and
//   this area's leads). The stand-in reads the hub's `tasks`, `task_threads`, `memory_refreshes`, `memory_tidies` and `leads`
//   rows.
// - `hosts`: whose session a runner hosts for an agent on another machine, and whose a screen is: the browser area's places.
// - `starts`: what a lead's start needs of other areas: the executor's launch on the project's machine (the tasks
//   area's sessions), the profiles the project's agents and its lead run on (the projects area's profiles), the
//   memory a lead starts with (the artifacts area's `leadMemory`) and its people line (the people area's roster). The
//   Claude account it runs on is the vault's (./start.ts asks it).
// - `work`: a project's live tasks and their cancel (the tasks area's `liveTasks` and `cancel`), for a person's Stop and
//   a project that was removed. A cancel waits on the task's machine: it runs with no transaction open.
// - `sources`: what a lead's digest and wakes read of the project (projects, orders, chat, decisions, tasks, the
//   usage gate, the train, the work area): each area's own function, or the hub's rows that area writes (projects,
//   workstreams, threads, decisions).
//
// The chosen seams live per instance (`perInstance`): a test fills them with fakes on the instance it drives. Nothing
// in them is state: they say where to reach, not what was reached.
import { archivedNote } from "fleetd/hub/projects/adding";
import { repoOfKey } from "fleetd/shared/git_host";
import type { ClaudeAccount, Decision, HumanRequest, MachineId, PersonId, Profile, ProjectRef, ProjectSummary, ThreadSummary, TrainState, Workstream, WorkstreamState } from "fleetd/contracts";
import type { AgentsLine } from "fleetd/hub/leads/events";
import type { CallerAgent, HostedCaller } from "fleetd/hub/lead_calls/types";
import type { AskingServer, RunInfo } from "fleetd/shared/sessions";
import type { HubFrame } from "fleetd/shared/node_link";
import type { Clock } from "fleetd/shared/clock";
import { ExecutorError } from "fleetd/hub/executor/error";
import { fromExecutor } from "fleetd/hub/link/node_errors";
import { runsOn, taskDigestLines } from "fleetd/hub/tasks/render";
import { stalledLines } from "fleetd/hub/leads/stalled_rules";
import { incidentStalls } from "../orders/incident.ts";
import { modelAccountKey } from "fleetd/hub/claude_accounts/setup";
import { loginKey } from "fleetd/hub/usage/state";
import { companyOf } from "fleetd/shared/ai_models";
import { parseMs } from "fleetd/hub/store/time";
import { leadTrainLines, PEOPLE_MERGE_LINE } from "fleetd/hub/train/digest_lines";
import { LANDINGS_SHOWN, lines as elsewhereLines } from "fleetd/hub/work/elsewhere";
import { perInstance, type Service, type Tx } from "../area.ts";
import { stoppedDraft } from "./legacy_drafts.ts";
import { DID_NOT_STOP } from "./run_failed.ts";
import { type Injection, leadMemory } from "../artifacts/memory.ts";
import { listPeople } from "../people/store.ts";
import { pcDigestLineForPerson } from "../personal/store.ts";
import { endpointReached } from "../projects/connections.ts";
import { mergesOf, projectGet, repos } from "../projects/store.ts";
import { openRequests as chatOpenRequests } from "../chat/requests.ts";
import { digestFor as checklistDigest } from "../orders/checklist.ts";
import { hostedCaller, screenCaller } from "../browser/places.ts";
import { links, machine, machineLink } from "../link/area.ts";
import type { OtherProvider } from "../tasks/model_provider.ts";
import { cancel } from "../tasks/cancel.ts";
import { endsUntold } from "../tasks/quiet_end.ts";
import { openCiWaits } from "../tasks/ci_wait.ts";
import { executors, READ_TIMEOUT_MS, STOP_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { launch, type LaunchInput } from "../tasks/executor/sessions.ts";
import { agentsOf } from "../tasks/slots.ts";
import { forDigest, liveTasks, monitorWaits, orderMotion } from "../tasks/tasks.ts";
import { held as usageHeld } from "../tasks/usage/usage.ts";
import { read as usageState } from "../tasks/usage/state.ts";
import { inFlightStored } from "../tasks/work/ledger.ts";
import { outsideLandings, scopeOf } from "../tasks/work/store.ts";
import { list as trainChanges, trains, trainState } from "../train/records.ts";
import { mainRedLines } from "../train/main_red.ts";
import { leadAccountKey } from "../vault/claude_accounts.ts";
import { send as queueSend, usageHold } from "../tasks/queue/index.ts";
import { whereLine } from "./where_line.ts";
import { owedStates } from "./owed.ts";
import { digestLine } from "./steer.ts";
import { type ServedModels } from "../projects/models.ts";
import { leadModels } from "../projects/picks.ts";
import { profiles, seed } from "../projects/profiles.ts";

export type ThreadKey = { machineId: string; threadId: string };

/** A turn sent through the write queue: delivered now, or queued for its machine (the hub's `QueueSent`). */
export type QueueSent = { queued: boolean; queuedUntil?: string; runId?: string };

export type Turns = {
  /**
   * Sends `message` to the thread as a turn, in the caller's transaction. `clientRequestId` is stable per firing, so
   * one sent again after a crash reaches the thread once. Rejects when it can't be delivered or queued.
   */
  send(run: { tx: Tx; team: string; service: Service }, thread: ThreadKey, message: string, clientRequestId: string, wakeId?: string): Promise<QueueSent>;
  /** Why the usage layer holds the thread's turns now (a paused login, a parked thread); undefined when it doesn't. */
  usageHold(tx: Tx, clock: Clock, thread: ThreadKey): Promise<string | undefined>;
};

/** The tasks area's write queue and usage gate. */
export const QUEUE_TURNS: Turns = {
  send: (run, thread, message, clientRequestId, wakeId) => queueSend({ tx: run.tx, clock: run.service.clock }, thread, message, clientRequestId, wakeId),
  usageHold: (tx, clock, thread) => usageHold(tx, clock, thread),
};

export type Machines = {
  known(tx: Tx, machineId: string): Promise<boolean>;
  /** The project of a thread the hub has seen; undefined for one it hasn't. */
  threadProject(tx: Tx, thread: ThreadKey): Promise<ProjectRef | undefined>;
  linked(tx: Tx, machineId: string): Promise<boolean>;
};

export const MACHINE_ROWS: Machines = {
  known: async (tx, machineId) => (await machine(tx, machineId)) !== undefined,
  threadProject: async (tx, { machineId, threadId }) => {
    const [row] = await tx<{ project_id: string }[]>`select project_id from threads where machine_id = ${machineId} and thread_id = ${threadId}`;
    return row ? { machineId, projectId: row.project_id } : undefined;
  },
  linked: async (tx, machineId) => (await machineLink(tx, machineId))?.linked === true,
};

export type Link = {
  /** Sends a frame that wants no reply, on whichever instance holds the link: rejects with a NodeCommandError (offline, lost). */
  send(service: Service, team: string, machineId: string, frame: HubFrame): Promise<void>;
};

export const LINKS: Link = {
  send: (service, team, machineId, frame) => links(service).send(team, machineId, frame),
};

/** What attribution reads of a project: its id and workspace root (a ProjectSummary has both). */
export type WorkspaceProject = { projectId: string; workspaceRoot: string };

export type Projects = {
  /** The machine's projects, newest activity first. */
  on(tx: Tx, machineId: MachineId): Promise<WorkspaceProject[]>;
};

export const PROJECT_ROWS: Projects = {
  on: async (tx, machineId) =>
    (await tx<{ project_id: string; workspace_root: string | null }[]>`
      select project_id, data ->> 'workspaceRoot' as workspace_root from projects where machine_id = ${machineId} order by last_activity_at desc`).map((row) => ({
      projectId: row.project_id,
      workspaceRoot: row.workspace_root ?? "",
    })),
};

/** Which of fleetd's agents a session is, and the project it works for; undefined for a session that is none. */
export type Directory = {
  agentOf(tx: Tx, thread: ThreadKey): Promise<{ agent: CallerAgent; projectRef: ProjectRef } | undefined>;
};

export const DIRECTORY_ROWS: Directory = {
  agentOf: async (tx, { machineId, threadId }) => {
    // One statement across tasks, task_threads, memory_refreshes, memory_tidies, and leads in priority order
    // instead of up to 5 sequential round trips on every lead_call (leads missed the first 4 every time).
    const [row] = await tx<{ kind: string; task_id: string | null; person_id: string | null; machine_id: string; project_id: string }[]>`
      select kind, task_id, person_id, machine_id, project_id from (
        (select 1 as prio, 'task' as kind, data ->> 'taskId' as task_id, null::text as person_id,
                data -> 'projectRef' ->> 'machineId' as machine_id, data -> 'projectRef' ->> 'projectId' as project_id
         from tasks where thread_id = ${threadId} and coalesce(data -> 'threadRef' ->> 'machineId', machine_id) = ${machineId}
         order by n desc limit 1)
        union all
        (select 2 as prio, 'task' as kind, t.data ->> 'taskId' as task_id, null::text as person_id,
                t.data -> 'projectRef' ->> 'machineId' as machine_id, t.data -> 'projectRef' ->> 'projectId' as project_id
         from task_threads p join tasks t on t.team_id = p.team_id and t.n = p.n
         where p.machine_id = ${machineId} and p.thread_id = ${threadId} limit 1)
        union all
        (select 3 as prio, 'memory_refresh' as kind, null::text as task_id, null::text as person_id,
                ${machineId}::text as machine_id, project_id
         from memory_refreshes where machine_id = ${machineId} and thread_id = ${threadId} limit 1)
        union all
        (select 4 as prio, 'memory_tidy' as kind, null::text as task_id, person_id,
                ${machineId}::text as machine_id, host_project as project_id
         from memory_tidies where host_machine = ${machineId} and thread_id = ${threadId} limit 1)
        union all
        (select 5 as prio, 'lead' as kind, null::text as task_id, null::text as person_id,
                machine_id, project_id
         from leads where coalesce(thread_machine, machine_id) = ${machineId} and thread_id = ${threadId} and switch_due not in (1, 3) and switch_id is null
         order by project_id limit 1)
      ) found
      order by prio limit 1`;
    if (!row) return undefined;
    const projectRef: ProjectRef = { machineId: row.machine_id, projectId: row.project_id };
    if (row.kind === "task" && row.task_id !== null) return { agent: { kind: "task", taskId: row.task_id }, projectRef };
    if (row.kind === "memory_refresh") return { agent: { kind: "memory_refresh" }, projectRef };
    if (row.kind === "memory_tidy" && row.person_id !== null) return { agent: { kind: "memory_refresh", person: row.person_id }, projectRef };
    if (row.kind === "lead") return { agent: { kind: "lead" }, projectRef };
    return undefined;
  },
};

export type Hosts = {
  /** The agent a call from `runner` naming `threadId` is for, when that is a session the runner hosts for one elsewhere. */
  hosted(tx: Tx, runner: MachineId, threadId: string): Promise<HostedCaller | undefined>;
  /** The agent a screen's report from `machine` naming `threadId` is for, when the screen `sessionId` is that session's. */
  screen(tx: Tx, machine: MachineId, threadId: string, sessionId: unknown): Promise<HostedCaller | undefined>;
};

/** What a lead's digest and wakes read of other areas. */
export type Sources = {
  /** The project as the hub lists it; undefined once it is gone. Projects. */
  project(tx: Tx, r: ProjectRef): Promise<ProjectSummary | undefined>;
  /** Why an archived project's lead takes no turn: the repo holding its directory. Projects (repos). */
  archived(tx: Tx, r: ProjectRef): Promise<{ message: string; fix: string } | undefined>;
  /** Orders, newest first: of one project, in one state, when given. Orders. */
  orders(tx: Tx, filter: { projectRef?: ProjectRef; state?: WorkstreamState; limit: number; prompt?: "wake" | "start" }): Promise<Workstream[]>;
  order(tx: Tx, workstreamId: string): Promise<Workstream | undefined>;
  /** The project's open secret and approval requests, newest first. Chat. */
  openRequests(tx: Tx, r: ProjectRef, limit: number): Promise<HumanRequest[]>;
  /** Global, project and every order's active decisions in the project. Decisions. */
  decisions(tx: Tx, r: ProjectRef, limit: number): Promise<Decision[]>;
  /** A thread as the hub last saw it. Link, tasks. */
  thread(tx: Tx, thread: ThreadKey): Promise<ThreadSummary | undefined>;
  /** The digest's Agents lines since the last wake, and its agents line. `wakeFollows`: without the ends a wake still has to say. Tasks. */
  tasks(tx: Tx, r: ProjectRef, since: string | undefined, limit: number, nowMs: number, wakeFollows?: boolean): Promise<string[] | undefined>;
  agents(tx: Tx, r: ProjectRef, nowMs: number): Promise<AgentsLine | undefined>;
  /** The project's orders with a task queued: waiting for a slot, or held before one by the disk guard or a gate. Tasks. */
  queuedOrders(tx: Tx, r: ProjectRef): Promise<Set<string>>;
  /** Where the team's agents run now: fleetd's computers and their limit, its machines, its pick, and the bot's agents in line for a computer. What the service provides, machines, tasks. */
  where(tx: Tx, r: ProjectRef, nowMs: number): Promise<string | undefined>;
  /** Enabled personal computers for the turn's direct human owner, when any exist. Personal. */
  personalComputers?(tx: Tx, personId?: string): Promise<string | undefined>;
  /** The usage layer's pause on the login the project's lead runs on. Tasks (usage), vault (its account). */
  usageGate(tx: Tx, r: ProjectRef, nowMs: number, target?: { machineId: string; provider?: OtherProvider; account?: ClaudeAccount; endpoint?: string; alternative?: string }): Promise<string | undefined>;
  /** The Merge train section, the Elsewhere lines, the checklist's and an order's steers. Train, work, orders, steer. */
  train(tx: Tx, r: ProjectRef, since: string | undefined, deferredRed?: string[]): Promise<string[] | undefined>;
  elsewhere(tx: Tx, r: ProjectRef, nowMs: number): Promise<string[] | undefined>;
  checklist(tx: Tx, r: ProjectRef, nowMs: number): Promise<string[] | undefined>;
  /** A line per open order nothing has run, queued or waited on for a while, longest idle first. Tasks, train. */
  stalled(tx: Tx, r: ProjectRef, open: Workstream[], requests: HumanRequest[], nowMs: number): Promise<string[]>;
  steers(tx: Tx, workstreamId: string): Promise<string | undefined>;
};

const ORDER = /^W([1-9][0-9]*)$/;

export const separateDraft = (tx: Tx) => tx`(not (workstreams.data ? 'brief') and (workstreams.draft_event is not null or ${stoppedDraft(tx)}))`;

export const SOURCE_ROWS: Sources = {
  // As the projects area serves it: its row with what the hub keeps of it, its repos and its archive among them.
  project: (tx, r) => projectGet(tx, r),
  archived: async (tx, r) => {
    // The hub's: the first project whose repo holds this project's directory as a checkout.
    const [held] = await repos.holders(tx, r);
    if (!held) return undefined;
    const [message, fix] = archivedNote(held.project, held.repo);
    return { message, fix };
  },
  /** Only what the asker sees: with no project, the orders of the bots of whoever asks. */
  orders: async (tx, { projectRef: r, state, limit, prompt }) =>
    (await tx<{ data: Workstream }[]>`
      select data from workstreams
      where (${r?.machineId ?? null}::text is null or machine_id = ${r?.machineId ?? null}) and (${r?.projectId ?? null}::text is null or project_id = ${r?.projectId ?? null})
        and (${state ?? null}::text is null or state = ${state ?? null})
        ${prompt ? tx`and not ${separateDraft(tx)}` : tx``}
      order by n desc limit ${limit}`).map((row) => row.data),
  order: async (tx, workstreamId) => {
    const n = ORDER.exec(workstreamId)?.[1];
    if (n === undefined) return undefined;
    const [row] = await tx<{ data: Workstream }[]>`select data from workstreams where n = ${n}`;
    return row?.data;
  },
  openRequests: (tx, r, limit) => chatOpenRequests(tx, limit, r),
  decisions: async (tx, r, limit) =>
    (await tx<{ data: Decision }[]>`
      select data from decisions where state = 'active'
        and (scope_kind = 'global' or project_key = ${`${r.machineId}/${r.projectId}`})
      order by n desc limit ${limit}`).map((row) => row.data),
  thread: async (tx, { machineId, threadId }) => {
    const [row] = await tx<{ data: ThreadSummary }[]>`select data from threads where machine_id = ${machineId} and thread_id = ${threadId}`;
    return row?.data;
  },
  tasks: async (tx, r, since, limit, nowMs, wakeFollows) => {
    const now = new Date(nowMs).toISOString();
    const untold = wakeFollows ? await endsUntold(tx, r) : undefined;
    const tasks = (await forDigest(tx, r, since, limit, now)).filter((t) => !(untold?.has(t.taskId) && t.endedAt !== undefined));
    const waits = await openCiWaits(tx, tasks.map((t) => t.taskId));
    const monitors = await monitorWaits(tx, r, now);
    // Machines offline, with the `HH:MM` their spell started at.
    const offline = new Map<string, string>();
    for (const id of new Set(tasks.map(runsOn))) {
      const m = await machine(tx, id);
      if (m?.status === "offline") offline.set(id, m.lastSeenAt.length >= 16 ? m.lastSeenAt.slice(11, 16) : m.lastSeenAt);
    }
    return taskDigestLines(tasks, since, now, (m) => offline.get(m), (t) => waits.get(t) ?? [], (t) => monitors.get(t));
  },
  // The hub's tasks `agents(r)`: the slots' count against the project's max, in its words, and how long since they moved.
  agents: async (tx, r, nowMs) => {
    const a = await agentsOf(tx, { now: () => nowMs }, r);
    const s = a.source;
    const source = s.kind === "project" ? "max agents set" : s.kind === "fleet" ? "fleet cap set" : s.kind === "machine" ? "machine cap set" : `auto: ${s.why}`;
    return { running: a.running, cap: a.maxAgents, queued: a.queued, source, idleSinceMs: a.movedMs, idleMinutes: Math.trunc(Math.max(nowMs - a.movedMs, 0) / 60_000) };
  },
  queuedOrders: async (tx, r) =>
    new Set((await tx<{ w: string }[]>`select distinct workstream_id as w from tasks
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and state = 'queued'`).map((row) => row.w)),
  where: (tx, r, nowMs) => whereLine(tx, nowMs, r),
  personalComputers: (tx, personId) => pcDigestLineForPerson(tx, personId),
  // The hub's leads/stalled.ts: research still owed an answer after its ask first (./owed.ts), then when each open order
  // last moved (it changed, a task of it ended, a PR of it moved) and whether anything of it runs, queues or waits,
  // judged by its pure rules.
  // An urgent incident says its own stall, sooner and with its step (orders/incident.ts): no second line for it.
  stalled: async (tx, r, all, requests, nowMs) => {
    const incidents = await incidentStalls(tx, all, requests, nowMs);
    const open = all.filter((w) => !incidents.some((s) => s.workstreamId === w.workstreamId));
    const motion = new Map((await orderMotion(tx, r, open.map((w) => w.workstreamId), new Date(nowMs).toISOString())).map((m) => [m.workstreamId, m]));
    const orders = open.map((w) => {
      const m = motion.get(w.workstreamId);
      const lastMovedMs = Math.max(...[w.createdAt, w.updatedAt, m?.taskEnded, m?.changeMoved].map((at) => parseMs(at ?? "") ?? 0));
      return { workstreamId: w.workstreamId, lastMovedMs, busy: m?.busy === true };
    });
    return [...(await owedStates(tx, r, nowMs)), ...incidents.map((s) => s.line), ...stalledLines(orders, requests, nowMs)];
  },
  usageGate: async (tx, r, nowMs, target) => {
    const clock = { now: () => nowMs };
    if (target) {
      const key = target.endpoint ?? (target.account && modelAccountKey(target.provider ?? "claude", target.account));
      const state = await usageState(tx);
      const login = loginKey(target.machineId, key);
      if (target.alternative && state.outOfCapacity(login, target.alternative, nowMs)) return "out of capacity";
      const paused = state.gate(login, nowMs);
      if (!target.provider || !key || paused) return paused;
      const legacy = state.gate(target.machineId, nowMs);
      if (!legacy) return;
      let model = state.machines.get(target.machineId)?.breaker?.model;
      if (!model) {
        const [lead] = await tx<{ thread_id: string; profile_launched: string | null }[]>`select thread_id, profile_launched from leads
          where machine_id = ${r.machineId} and project_id = ${r.projectId} and coalesce(thread_machine, machine_id) = ${target.machineId}`;
        if (lead && state.parkedOn(target.machineId).some((park) => park.thread.threadId === lead.thread_id)) {
          model = launchedSettings(lead.profile_launched)?.model;
        }
      }
      return model && companyOf(model) !== target.provider ? undefined : legacy;
    }
    const [row] = await tx<{ on: string }[]>`
      select coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    const on = row?.on ?? r.machineId;
    return usageHeld(tx, clock, on, await leadAccountKey(tx, r, on));
  },
  train: async (tx, r, since, deferredRed) => {
    // The project's trains (at most ten) and its fifty newest Changes, as the hub's `trainFacts`.
    const own = (await trains(tx)).filter((t) => t.projectRef.machineId === r.machineId && t.projectRef.projectId === r.projectId).slice(0, 10);
    const changes = await trainChanges(tx, { projectRef: r, limit: 50 });
    // Where people merge a bot with a repo on a git host, the section always says so: before its first PR is on a
    // train, and when its repo's train is another bot's, the lead would else tell the person the train merges it by
    // itself. A bot with no such repo has no PR to merge and carries no such line in its wakes.
    const hosted = own.length > 0 || changes.length > 0 || (await repos.of(tx, r)).some((x) => x.repoKey && repoOfKey(x.repoKey));
    const people = hosted && (await mergesOf(tx, r)) === "people";
    if (own.length === 0 && changes.length === 0 && !people) return undefined;
    const states: TrainState[] = [];
    for (const t of own) states.push(await trainState(tx, t.repo));
    const lines = leadTrainLines({ trains: states, changes }, since);
    if (own.length) {
      const red = await mainRedLines(tx, r);
      if (deferredRed) deferredRed.push(...red);
      else lines.unshift(...red);
    }
    return people ? [PEOPLE_MERGE_LINE, ...lines] : lines;
  },
  elsewhere: async (tx, r, nowMs) => {
    const scope = await scopeOf(tx, r);
    if (!scope) return undefined;
    return elsewhereLines(r, scope, await inFlightStored(tx, scope, nowMs), await outsideLandings(tx, scope, nowMs, LANDINGS_SHOWN));
  },
  checklist: (tx, r, nowMs) => checklistDigest(tx, r, nowMs),
  steers: (tx, workstreamId) => digestLine(tx, workstreamId),
};

export type { LaunchInput };

/** The profile leads start on, as what a session was launched with is compared. */
/** `endpoint`: how a model of an added endpoint is reached (../projects/connections.ts `endpointReached`). */
export type LeadProfile = { name: string; model?: string; effort?: string; fast?: boolean; ultrafast?: boolean; endpoint?: string; updatedAt?: string };

export function launchedSettings(launched: string | null): Pick<LeadProfile, "model" | "effort"> | undefined {
  if (!launched) return;
  try {
    return JSON.parse(launched);
  } catch {
    return;
  }
}

export type Starts = {
  /**
   * Launches the session on its machine, idempotent on `clientRequestId`; its thread id. Tasks (executor). With
   * `claudeAccount` it runs on that account, which the executor keeps for its thread; without, on the machine's login.
   * `onepassword` is the person whose 1Password token its sessions fall back on. `asking`: its connections, for a bot
   * whose "Ask me before it acts" asks (../mcp_servers/store.ts `leadAsks`).
   */
  launch(
    service: Service,
    team: string,
    machineId: string,
    input: LaunchInput & { claudeAccount?: ClaudeAccount; payer?: string; onepassword?: PersonId; switchProfile?: LeadProfile; leadGroup?: string; usageTags?: boolean; asking?: AskingServer[] },
    role: "lead" | "assistant",
    projectRef?: ProjectRef,
    beforeDispatch?: () => Promise<void>,
  ): Promise<string>;
  /** Stops the lead's turn now, as the chat's Stop does (the hub's leads/wiring.ts `interrupt`); a thread its node no
   * longer has is nothing to stop. Tasks (executor). */
  interrupt(service: Service, team: string, thread: { machineId: string; threadId: string }): Promise<void>;
  /** Retire just this session, then read the finals it completed before the stop. */
  retire(service: Service, team: string, r: ProjectRef, thread: ThreadKey): Promise<RunInfo[] | undefined>;
  /** The profile the project's lead starts on (its bot's pick, else the team's), as a new session of it is launched. Projects. */
  leadProfile(tx: Tx, clock: Clock, r: ProjectRef, served?: ServedModels): Promise<LeadProfile>;
  /** The models line of the lead's start: what its Agents pick runs on, and what else it may ask for. Projects. */
  models(tx: Tx, r: ProjectRef, served?: ServedModels): Promise<string>;
  /** The memory a lead's system prompt ends with. Memory. */
  memory(tx: Tx, r: ProjectRef): Promise<Injection>;
  /** The people line of the lead's start. People. */
  people(tx: Tx): Promise<string>;
};

/** The profile the project's lead starts on, the team's profiles seeded first as the projects area seeds them. */
async function leadProfileOf(tx: Tx, clock: Clock, r: ProjectRef, served?: ServedModels): Promise<Profile> {
  await seed(tx, clock);
  return await profiles.leadProfileFor(tx, clock, r, served);
}

export const STARTS: Starts = {
  // The hub's leads/wiring.ts launch: a lead on the lead's MCP set, its session's errors in a tool's words.
  // Its two lines are steps of a first reply's timeline in the log.
  launch: async (service, team, machineId, { claudeAccount, payer, onepassword, switchProfile, usageTags, asking, ...input }, role, projectRef, beforeDispatch) => {
    const r = `${machineId}/${input.projectId}`;
    console.log(`leads: lead start asked (${r}, ${role})`);
    const at = performance.now();
    try {
      const { threadId } = await launch(service, team, machineId, input, {
        role,
        mcpRole: "lead",
        usageTags,
        beforeDispatch,
        ...(switchProfile ? { switchProfile } : {}),
        ...(projectRef === undefined ? {} : { projectRef }),
        ...(claudeAccount === undefined ? {} : { claudeAccount }),
        ...(payer ? { payer: { person: payer } } : {}),
        ...(onepassword === undefined ? {} : { onepassword }),
        ...(asking ? { asking } : {}),
      });
      console.log(`leads: lead launched in ${Math.round(performance.now() - at)} ms (${r}, thread ${threadId})`);
      return threadId;
    } catch (error) {
      throw fromExecutor(error);
    }
  },
  interrupt: async (service, team, thread) => {
    try {
      await executors(service).call(team, thread.machineId, "interrupt", { op: "interrupt", sessionId: thread.threadId, reason: "stopped by the person" }, READ_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof ExecutorError && error.kind === "thread_not_found") return;
      // Asked, and it goes on (hosted computers): what follows (a fresh lead, another model) goes on too.
      if (error instanceof ExecutorError && error.message.includes(DID_NOT_STOP)) return;
      throw fromExecutor(error);
    }
  },
  retire: async (service, team, r, thread) => {
    try {
      await executors(service).call(team, thread.machineId, "stop", { op: "stop", sessionId: thread.threadId, removeWorktree: false, superseded: true }, STOP_TIMEOUT_MS);
      const { drainReplies } = await import("./mirror.ts");
      await drainReplies(service, team, r, thread.threadId);
      return await executors(service).views.runs(team, thread);
    } catch (error) {
      if (error instanceof ExecutorError && error.kind === "thread_not_found") return;
      throw fromExecutor(error);
    }
  },
  leadProfile: async (tx, clock, r, served) => {
    const marked = await leadProfileOf(tx, clock, r, served);
    const lead = await profiles.chosen(tx, clock, marked.name);
    const endpoint = await endpointReached(tx, lead.model);
    return { name: lead.profile, ...(lead.model === undefined ? {} : { model: lead.model }), effort: lead.effort, fast: lead.fast, ...(lead.ultrafast === true ? { ultrafast: true } : {}), ...(endpoint === undefined ? {} : { endpoint }), updatedAt: marked.updatedAt };
  },
  models: (tx, r, served) => leadModels(tx, r, served),
  memory: (tx, r) => leadMemory(tx, r),
  people: async (tx) => {
    // The hub's people/store.ts `leadPeople` (its words, which read the hub's own rows there): a hub of one person says
    // nothing; several are named, with their roles, oldest first.
    const all = await listPeople(tx, false);
    if (all.length <= 1) return "";
    const names = all.map((p) => `${p.name} (${p.role})`).join(", ");
    return (
      ` Several people share this workspace and its chats: ${names}. "The human" below means whoever writes to you: each ` +
      "message names its writer, so answer them by name, and take an answer to a question you asked one person " +
      "from that person."
    );
  },
};

export type Work = {
  /** The project's live tasks. Tasks. */
  live(tx: Tx, r: ProjectRef): Promise<string[]>;
  /** Cancels a task with `reason`, as the hub's tasks `cancelForRemoval`; with no transaction open. Tasks. */
  cancel(service: Service, team: string, r: ProjectRef, taskId: string, reason: string): Promise<void>;
};

/** The tasks area's: the hub cancels in its own name. Throws the tasks area's refusal (one that ended, one still running). */
export const TASK_WORK: Work = {
  live: (tx, r) => liveTasks(tx, r),
  cancel: async (service, team, r, taskId, reason) => void (await cancel(service, team, { projectRef: r, by: "hub" }, taskId, reason)),
};

export type Ports = {
  turns: Turns;
  machines: Machines;
  link: Link;
  projects: Projects;
  directory: Directory;
  hosts: Hosts;
  sources: Sources;
  starts: Starts;
  work: Work;
};

/** The seams this instance's leads go through: the service's own, or a test's fakes. */
export const ports = perInstance(
  (): Ports => ({
    turns: QUEUE_TURNS,
    machines: MACHINE_ROWS,
    link: LINKS,
    projects: PROJECT_ROWS,
    directory: DIRECTORY_ROWS,
    // A runner's report for a session it hosts for an agent elsewhere: the browser area's places say whose.
    hosts: { hosted: hostedCaller, screen: screenCaller },
    sources: SOURCE_ROWS,
    starts: STARTS,
    work: TASK_WORK,
  }),
);
