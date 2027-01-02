// What the orders read and ask of other areas (the hub's orders/sources.ts, orders/index.ts `lookups` and the
// bridge's `found`): projects, tasks, leads, the train's changes, open requests, steers, the decisions of an
// order, chat and status. Each is a function of the area that keeps it, never a read of its table here.
// `live` is the board's tools' own (./area.ts): it needs the instance, which these functions don't get.
//
// SOURCES is what the service runs on; a test passes its own.
import type {
  Change,
  Decision,
  Effort,
  HumanRequest,
  Lead,
  LeadText,
  LiveLane,
  ProjectRef,
  Steer,
  Task,
  ThreadRef,
} from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { Caller, Service, Tx } from "../area.ts";
import { noteSent as chatNote, sendAsAgent as chatSend } from "../chat/flow.ts";
import { openRequests as chatRequests } from "../chat/requests.ts";
import { orderDecisions } from "../decisions/decisions.ts";
import { type Trigger, wakeLead } from "../leads/lead_wakes.ts";
import { thread as storedThread, threadsAt } from "../tasks/executor/store.ts";
import { leadProfileOf, leadRead, leadsRead } from "../leads/leads.ts";
import { steersOf } from "../leads/steer.ts";
import { stop } from "../tasks/cancel.ts";
import { isReviewer } from "../train/plan.ts";
import { profiles } from "../projects/profiles.ts";
import { kept, projectTitle, proofByUseOn, shownTitles } from "../projects/store.ts";
import { statusRows } from "../status/rows.ts";
import { stillUp, type Up } from "../tasks/still_up.ts";
import { endFor, liveTasks, ordersTasks } from "../tasks/tasks.ts";
import { anyMerged as trainMerged, list as trainChanges, train, unlanded as trainUnlanded } from "../train/records.ts";

/** A thread as the hub last saw it: what a lane shows of it. `line`: why it waits in line for a computer and when it starts, while it does. */
export type ThreadSeen = { status: string; model?: string; effort?: string; line?: string };

/**
 * A thread as an agent's lane reads it: "starting" while its active run is still starting (a hosted agent's computer
 * coming up and its files going in, which can take minutes and retries), which the hub's lane shows as starting, never
 * "working"; else its status as the machine's stream said. `tracked`: what the stream said of its runs.
 */
export function seenOf(summary: { status?: string; model?: string; effort?: string; line?: string } | undefined, tracked: { activeRunStarting?: boolean } | undefined): ThreadSeen | undefined {
  if (!summary?.status) return undefined;
  const status = summary.status === "running" && tracked?.activeRunStarting === true ? "starting" : summary.status;
  return { status, ...(summary.model ? { model: summary.model } : {}), ...(summary.effort ? { effort: summary.effort } : {}), ...(summary.line ? { line: summary.line } : {}) };
}

export type { Trigger };

/** A project as the bridge finds one by its id or title (the hub's ProjectSummary, as much as it reads). */
export type Shown = { machineId: string; projectId: string; title: string };

/** One status row (the hub's status/rows.ts), as `factory_status` shows a project. */
export type StatusRow = {
  projectRef: ProjectRef;
  title: string;
  state: string;
  blockedReason?: string;
  warning?: string;
  agentsRunning: number;
  lastMerged?: unknown;
  merged7d?: number;
};

/** The model each profile runs, at what reasoning level, and whether in its fast mode, by name. */
export type ProfileRuns = Map<string, { model: string; effort: Effort; fast: boolean; ultrafast?: boolean }>;
/**
 * The team's profiles as lanes read them: a queued agent with no thread yet shows the model and level its profile
 * assigns (the hub's `profileRuns`); a started or ended one shows only what its run recorded.
 */
export const profileRunsOf = (list: readonly { name: string; model: string; effort: Effort; fast?: boolean; ultrafast?: boolean }[]): ProfileRuns =>
  new Map(list.map((p) => [p.name, { model: p.model, effort: p.effort, fast: p.fast === true, ...(p.ultrafast === true ? { ultrafast: true } : {}) }]));

export type Sources = {
  /** The project's title; undefined for none. Projects: `projectTitle`. */
  projectTitle(tx: Tx, r: ProjectRef): Promise<string | undefined>;
  /** Every project as people and leads see them (no checkout another project holds as a repo). Projects: `shownTitles`, in one read. */
  projectsShown(tx: Tx): Promise<Shown[]>;
  /** Whether the project is archived. Projects. */
  archived(tx: Tx, r: ProjectRef): Promise<boolean>;
  /** Whether the bot's changes are checked on screens before they merge (`proofByUse`): its lead's briefs keep user steps only then. Projects: `proofByUseOn`. */
  proofOn(tx: Tx, r: ProjectRef): Promise<boolean>;
  /** Each order's tasks, newest first, at most `limit` an order, by order id: one read for all. Tasks: `ordersTasks`. */
  ordersTasks(tx: Tx, caller: Caller, orders: readonly { projectRef: ProjectRef; workstreamId: string }[], limit: number): Promise<Map<string, Task[]>>;
  /** Of these tasks, the ended ones whose agent still runs (a Monitor, a computer), by task id. Tasks: `stillUp`. */
  stillUp(tx: Tx, tasks: readonly Task[], nowMs: number): Promise<Map<string, Up>>;
  /** Cancels a closed order's agents still at it, after the close commits: those it stopped, and those still live. Tasks. */
  stopLeftovers(service: Service, team: string, r: ProjectRef, workstreamId: string, reason: string): Promise<{ stopped: string[]; running: string[]; messages: string[] }>;
  /**
   * The closed order's ended agents go on no more (no wait_ci, no Monitor), in the closing transaction: those whose
   * waits were dropped. Tasks: `endFor`.
   */
  endFor(tx: Tx, r: ProjectRef, workstreamId: string): Promise<string[]>;
  /** A thread's status, model and effort. Tasks: `threadSummary`. */
  thread(tx: Tx, r: ThreadRef): Promise<ThreadSeen | undefined>;
  /** Each of these threads' status, model and effort, by `machineId\u0000threadId`, in one read. Tasks. */
  threads(tx: Tx, refs: readonly ThreadRef[]): Promise<Map<string, ThreadSeen | undefined>>;
  /** A lane's live parts (activity, tokens, spark): the board's tools give the instance's (./area.ts); none without one. */
  live(tx: Tx, r: ThreadRef): Promise<Pick<LiveLane, "activity" | "tokens" | "spark"> | undefined>;
  /** The project's lead, with its state. Leads. */
  lead(tx: Tx, r: ProjectRef): Promise<Lead | undefined>;
  /** The profile the lead's session started on: the default profile for one started before fleetd kept it. Leads, projects. */
  leadProfile(tx: Tx, r: ProjectRef): Promise<string | undefined>;
  /** The team's default profile's name: what a task with no profile of its own runs on; none before any is made. Projects. */
  defaultProfile(tx: Tx): Promise<string | undefined>;
  /** The model each profile runs, and whether in its fast mode, read once a list: what a lane shows before its thread reports one (the hub's `profileRuns`). Projects. */
  profileRuns(tx: Tx): Promise<ProfileRuns>;
  /** These projects' leads, with their state and the profile each one's session started on, in one read. Leads. */
  leads(tx: Tx, refs: readonly ProjectRef[]): Promise<{ lead: Lead; profile: string | undefined; thread: ThreadRef }[]>;
  /** Wakes the project's lead with `trigger` once the transaction commits (a quiet line rides with the next wake). Leads: `wakeLead`. */
  wakeLead(tx: Tx, clock: Clock, r: ProjectRef, trigger: Trigger): Promise<void>;
  /** The train's changes of the project, newest first. Train. */
  changes(tx: Tx, r: ProjectRef, limit: number): Promise<Change[]>;
  /** Whether the repo has a train. Train. */
  hasTrain(tx: Tx, repo: string): Promise<boolean>;
  /** The order's PRs still in the train, which keep it from closing. Train. */
  unlanded(tx: Tx, r: ProjectRef, workstreamId: string): Promise<string[]>;
  /** Whether a PR of the order merged. Train. */
  anyMerged(tx: Tx, r: ProjectRef, workstreamId: string): Promise<boolean>;
  /** Open secret and approval requests, newest first; of one project when given. Chat (approvals). */
  openRequests(tx: Tx, limit: number, project?: ProjectRef): Promise<HumanRequest[]>;
  /** An order's steers, newest first. Chat (steer). */
  steers(tx: Tx, workstreamId: string, limit: number): Promise<Steer[]>;
  /**
   * Posts `body` in project `to`'s chat as the agent `by`, once per `requestId`, `lead` marking one lead's text to
   * another, `counted` when the caller counted its own sends a minute (not `by`'s); whether its lead waits on something. Chat.
   */
  sendAsAgent(run: { tx: Tx; clock: Clock; service: Service }, to: ProjectRef, by: string, body: string, requestId: string, lead?: LeadText, counted?: boolean): Promise<{ leadWaiting?: string | boolean }>;
  /** Posts what project `r`'s lead texted another bot's lead in `r`'s own chat, a quiet line no lead is sent, once per `requestId`. Chat. */
  noteSent(run: { tx: Tx; clock: Clock; service: Service }, r: ProjectRef, by: string, text: string, requestId: string, lead: LeadText): Promise<unknown>;
  /** Every project's status row that `caller` reads. Status: `statusRows`. */
  statusRows(service: Service, tx: Tx, caller: Caller, clock: Clock): Promise<StatusRow[]>;
  /** The order's active decisions, newest first. Decisions. */
  decisions(tx: Tx, caller: Caller, r: ProjectRef, workstreamId: string, limit: number): Promise<Decision[]>;
};

/** The closed order's live agents (not the train's reviewers), each in its own `cancel`: none waits on another's machine. */
async function leftovers(tx: Tx, r: ProjectRef, workstreamId: string): Promise<string[]> {
  const out: string[] = [];
  for (const taskId of await liveTasks(tx, r, workstreamId)) if (!(await isReviewer(tx, taskId))) out.push(taskId);
  return out;
}

/** Cancels a closed order's leftover agents, with no transaction open while their machines answer: those stopped, and those still live. */
async function stopLeftovers(service: Service, team: string, r: ProjectRef, workstreamId: string, reason: string): Promise<{ stopped: string[]; running: string[]; messages: string[] }> {
  const left = await service.db.transaction(team, (tx) => leftovers(tx, r, workstreamId));
  const messages: string[] = [];
  for (const taskId of left) {
    const result = await stop(service, team, { projectRef: r, by: "hub" }, taskId, reason).catch((error: unknown) => {
      console.warn(`close: agent ${taskId} not stopped: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (result?.next) messages.push(result.next);
  }
  const still = new Set(await service.db.transaction(team, (tx) => leftovers(tx, r, workstreamId)));
  return { stopped: left.filter((t) => !still.has(t)), running: left.filter((t) => still.has(t)), messages };
}

export const SOURCES: Sources = {
  projectTitle,
  projectsShown: shownTitles,
  archived: async (tx, r) => (await kept(tx, r))?.archivedAt !== undefined,
  proofOn: proofByUseOn,
  ordersTasks: (tx, caller, orders, limit) => ordersTasks(tx, caller, orders, limit),
  stillUp: (tx, tasks, nowMs) => stillUp(tx, tasks, nowMs),
  stopLeftovers: (service, team, r, workstreamId, reason) => stopLeftovers(service, team, r, workstreamId, reason),
  endFor: (tx, r, workstreamId) => endFor(tx, r, workstreamId),
  thread: async (tx, r) => {
    // The thread as the machine's stream last said: its status, model and effort (the hub's `threadSummary`).
    const t = await storedThread(tx, r);
    return seenOf(t?.thread, t?.tracked);
  },
  threads: async (tx, refs) => new Map([...(await threadsAt(tx, refs))].map(([k, t]) => [k, seenOf(t.thread, t.tracked)])),
  live: async () => undefined,
  lead: (tx, r) => leadRead(tx, r),
  leadProfile: (tx, r) => leadProfileOf(tx, r),
  defaultProfile: async (tx) => (await profiles.list(tx)).find((p) => p.default)?.name,
  profileRuns: async (tx) => profileRunsOf(await profiles.list(tx)),
  leads: (tx, refs) => leadsRead(tx, refs),
  wakeLead: (tx, clock, r, trigger) => wakeLead(tx, clock, r, trigger),
  changes: (tx, r, limit) => trainChanges(tx, { projectRef: r, limit }),
  hasTrain: async (tx, repo) => (await train(tx, repo)) !== undefined,
  unlanded: async (tx, r, workstreamId) => (await trainUnlanded(tx, r, workstreamId)).map((c) => `#${c.prNumber} ${c.state}`),
  anyMerged: (tx, r, workstreamId) => trainMerged(tx, r, workstreamId),
  openRequests: (tx, limit, project) => chatRequests(tx, limit, project),
  steers: (tx, workstreamId, limit) => steersOf(tx, workstreamId, limit),
  sendAsAgent: (run, to, by, body, requestId, lead, counted) => chatSend(run, to, by, body, requestId, lead, counted),
  noteSent: (run, r, by, text, requestId, lead) => chatNote(run, r, by, text, requestId, lead),
  statusRows: (service, tx, caller, clock) => statusRows(service, tx, caller, clock),
  decisions: (tx, caller, r, workstreamId, limit) => orderDecisions(tx, caller, r, workstreamId, limit),
};
