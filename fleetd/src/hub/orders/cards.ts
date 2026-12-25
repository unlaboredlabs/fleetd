// An order's card on the board, and a train's live line, without the hub (index.ts reads the parts and joins them):
// the board's limits, an order's short title, its lanes and PR chips, and what the join asks of the rest of the hub.
import { isProvider, NAMES } from "../../shared/sandbox.ts";
import type {
  AgentLane,
  AgentRole,
  Change,
  Effort,
  Lead,
  LaneStatus,
  LiveLane,
  OrderCard,
  PrChip,
  PrRef,
  ProjectRef,
  Task,
  ThreadRef,
  TrainLive,
  UsageParked,
  Workstream,
} from "../../shared/contracts.ts";
import { shortName, speedFlags, speedOf } from "../../shared/ai_models.ts";
import { effortOn, effortsOf } from "../../shared/efforts.ts";
import { jsPrefix } from "../../shared/text.ts";
import { leadLaneStatus, phase, role, settled, taskLaneStatus } from "./phase.ts";

export const BOARD_ORDERS = 60;
export const CARD_LANES = 12;
export const CARD_PRS = 6;
export const DONE_LANES = 30;
export const BOARD_TRAINS = 10;
/** Longest order title, in characters: a whole first sentence, which the apps wrap or clip to their own width. */
export const TITLE_CHARS = 200;

/** What the join asks of the rest of the hub. */
export type Lookups = {
  /** The thread's model and effort as the hub last saw them, and its status while its machine reports it live: an
   * execution's stored model and effort when it isn't live (a restart, a node's snapshot without it). */
  thread(r: ThreadRef): { status?: string; model?: string; effort?: string } | undefined;
  /** A lane's live parts (activity, tokens, spark), from the executor's activity tracker. */
  live(r: ThreadRef): Pick<LiveLane, "activity" | "tokens" | "spark"> | undefined;
  /** The profile the project's lead session started on: the default for one started before fleetd kept it. */
  leadProfile(r: ProjectRef): string | undefined;
  /** The execution thread ref where the project's lead currently runs (may differ from `r.machineId` after a move). */
  leadThread?(r: ProjectRef): ThreadRef | undefined;
  /** The workspace's default profile's name: what a task with no profile of its own shows it runs on. */
  defaultProfile?(): string | undefined;
  /** The hosted provider a task's slot runs in (hub/slots), when not its machine's own. */
  hosted?(taskId: string): string | undefined;
  /** The model a profile runs, at which reasoning level (absent from older lookups), and whether in its fast mode. */
  profileRuns?(name: string): { model: string; effort?: Effort | undefined; fast: boolean; ultrafast?: boolean | undefined } | undefined;
  /** What a done task still waits on, when it does (hub/tasks/still_waits.ts): its lane is idle meanwhile. */
  stillWaits?(taskId: string): StillWaits | undefined;
};

/** What an ended task still waits on, which wakes it by itself: its open wait_ci's (each a URL, "(until it merges)"
 * for a merge, "(7 of 12 checks done)" for checks read running), a Monitor of its own (what each watches, as it described it), if one may still fire, and an `ask_lead`
 * question no message has answered yet (`asked`). Too many wait_ci's to list in a lane's reason are counted by kind
 * instead (stillWaitingReason). */
export type StillWaits = {
  readonly ci: readonly string[];
  readonly watching?: readonly string[] | undefined;
  readonly asked?: true | undefined;
};

/** The longest reason a lane carries; a longer one is cut (taskLane). */
export const REASON_MAX = 200;

/** What a still-waiting lane says it waits on, in the lead's terms (the cloud's `upReason` words for a Monitor): its
 * lead's answer first, as nothing else of its goes on without it, then a Monitor of its own, as the agent named what it
 * watches, else its wait_ci's. The apps word it plainly. */
export function stillWaitingReason(w: StillWaits): string {
  if (w.asked === true) return "waiting on its lead's answer";
  if (w.watching !== undefined) {
    const named = w.watching.map((x) => `"${x}"`).join(", ");
    return `waiting on its Monitor${named ? ` ${named}` : ""}`;
  }
  const all = `waiting on wait_ci for ${w.ci.join(", ")}`;
  if (all.length <= REASON_MAX) return all;
  // Too many to list whole (a task may hold ten): how many of each kind, "for 4 waits (3 merges, 1 on checks)", so no
  // app counts a URL the clip cut as a wait of its own, nor loses the rest.
  const merges = w.ci.filter((c) => c.includes("(until it merges)")).length;
  const checks = w.ci.filter((c) => !c.includes("(until it merges)") && /\/pull\/\d+/u.test(c)).length;
  const runs = w.ci.length - merges - checks;
  const kinds = [
    ...(merges > 0 ? [`${merges} ${merges === 1 ? "merge" : "merges"}`] : []),
    ...(checks > 0 ? [`${checks} on checks`] : []),
    ...(runs > 0 ? [`${runs} ${runs === 1 ? "run" : "runs"}`] : []),
  ];
  return `waiting on wait_ci for ${w.ci.length} waits (${kinds.join(", ")})`;
}

export const text = (s: string, max: number) => jsPrefix(s, max);
export const model = (s: string | undefined) => (s === undefined || s === "" ? undefined : jsPrefix(s, 80));
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const effortOf = (s: string | undefined) => (s !== undefined && EFFORTS.includes(s) ? (s as Effort) : undefined);

/**
 * The level an agent not yet launched is assigned: its profile's, as it runs on that profile's model (a launch reads
 * the profile then). Never for one that ran or ended: what ran is its thread's alone, and today's profile may differ.
 */
export function assignedEffort(profile: string | undefined, look: Lookups): Effort | undefined {
  const runs = profile !== undefined ? look.profileRuns?.(profile) : undefined;
  return runs !== undefined ? levelOn(runs.model, runs.effort) : undefined;
}

/**
 * The level a run on `model` thinks at: `effort` as its runner passes it on (effortOn: a level the model lacks runs as
 * the nearest below it takes), none on a model that takes none (its runner sends none). An unknown model: as recorded.
 */
export function levelOn(model: string | undefined, effort: Effort | undefined): Effort | undefined {
  if (model === undefined || effort === undefined) return effort;
  return effortsOf(model).length === 0 ? undefined : effortOn(model, effort);
}

/**
 * A lane's model as the apps show it: its short name and speed, from the model its thread reports, else the one its
 * profile runs (an agent not yet started). Fast or Ultrafast when the profile runs that model at it.
 */
export function modelShown(reported: string | undefined, profile: string | undefined, look: Lookups, launched = false): { modelName?: string; fast?: true; ultrafast?: true } {
  const runs = profile !== undefined ? look.profileRuns?.(profile) : undefined;
  // One launched ran on what its execution reports, never on today's profile.
  const model = reported ?? (launched ? undefined : runs?.model);
  if (model === undefined) return {};
  const bare = (m: string) => m.replace(/^(antigravity|openai)\//u, "");
  const speed = runs !== undefined && bare(runs.model) === bare(model) ? speedOf(runs) : undefined;
  return { modelName: jsPrefix(shortName(model, speed), 80), ...speedFlags(speed) };
}

/**
 * A card's title: the frozen brief's goal once there is one, else the order's first line, without a leading
 * `@project` or a kind prefix such as `fix:`, cut to its first sentence, whole unless it runs past TITLE_CHARS.
 */
export function shortTitle(w: Workstream): string {
  let rest = (w.brief?.goal ?? w.title).trim();
  for (;;) {
    const before = rest;
    const lower = rest.toLowerCase();
    if (rest.startsWith("@")) {
      const space = rest.search(/\s/);
      rest = space < 0 ? "" : rest.slice(space + 1).trimStart();
    }
    for (const prefix of ["fix:", "bug:", "bugfix:", "feature:", "research:", "finish:"]) {
      if (lower.startsWith(prefix)) rest = rest.slice(prefix.length).trimStart();
    }
    if (rest === before) break;
  }
  const line = rest.split("\n")[0] ?? rest;
  const first = (line.split(". ")[0] ?? line).trim().replace(/\.+$/, "");
  const chars = [...first];
  if (chars.length <= TITLE_CHARS) return first;
  const cut = chars.slice(0, TITLE_CHARS - 1).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space >= 0 ? cut.slice(0, space) : cut).replace(/[,;:]+$/, "")}…`;
}

/** One PR for the app, with its clean reviews of the current patch against the one it needs. */
export function prRef(change: Change): PrRef {
  const done = (change.reviews ?? []).filter(
    (r) => r.blocking === 0 && (change.patchId !== undefined ? r.patchId === change.patchId : r.prHeadSha === change.headSha),
  ).length;
  return {
    changeId: change.changeId,
    repo: change.repo,
    number: change.prNumber,
    url: change.prUrl,
    state: change.state,
    ...(change.position !== undefined ? { position: change.position } : {}),
    reviewsDone: done,
    reviewsNeeded: 1,
    ...(change.taskId !== undefined ? { taskId: change.taskId } : {}),
  };
}

/** A lane's live values. An activity only while it can be true: a lane not working says no more than its status. */
export function liveLane(laneId: string, status: LaneStatus, parts: ReturnType<Lookups["live"]>): LiveLane {
  const working = status === "working" || status === "starting";
  return {
    laneId,
    status,
    ...(working && parts?.activity ? { activity: parts.activity } : {}),
    ...(parts?.tokens ? { tokens: parts.tokens } : {}),
    ...(parts?.spark ? { spark: parts.spark } : {}),
  };
}

/** "14:05" from an ISO timestamp (UTC, as the hub stores it). */
export const hhmm = (iso: string) => (iso.length >= 16 ? iso.slice(11, 16) : iso);

/**
 * Why a parked task waits and until when. A limit without a login's own reset (including pool_exhausted) is tried
 * again by fleetd itself.
 */
export function parkedReason(p: UsageParked): string {
  const what =
    p.class === "pool_exhausted" ? "proxy has no account" : p.proxy === true ? "rate-limited by your proxy" : "usage limit";
  if (p.resumeAt !== undefined) return `${what}: resumes ${hhmm(p.resumeAt)}`;
  if (p.checkAt !== undefined) return `${what}: checking again at ${hhmm(p.checkAt)}`;
  return `${what}: checking again shortly`;
}

export function reasonOf(task: Task, status: LaneStatus): string | undefined {
  switch (status) {
    case "queued":
      return task.queuedReason;
    case "parked":
      return task.parked ? parkedReason(task.parked) : "usage limit";
    case "failed": {
      if (task.result?.status !== "failed") return undefined;
      const lines = task.result.tail.split(/\r?\n/).reverse();
      return lines.find((l) => l.trim() !== "" && !l.startsWith("Refs: "))?.trim();
    }
    default:
      return undefined;
  }
}

/**
 * Since when a lane has waited, for the apps' "· 6 min": a queued task since it was made, when it never started (one
 * queued again after it ran has no time the task keeps); an idle one since its turn ended, when its task says (an
 * ended agent its hub still shows waiting on a job of its own).
 */
export function waitingSince(task: Task, status: LaneStatus): string | undefined {
  if (status === "queued") return task.startedAt === undefined ? task.createdAt : undefined;
  if (status === "idle") return task.endedAt;
  return undefined;
}

/**
 * A checker's lane names what it checks, "review #113", "QA #114"; their task titles are long and alike. Other lanes
 * keep their task's title.
 */
export function laneTitle(task: Task, laneRole: AgentRole, num: number | undefined, prUrl: string | undefined): string {
  const verb = laneRole === "reviewer" ? "review" : laneRole === "qa" ? "QA" : undefined;
  if (!verb) return task.title;
  let n = num;
  if (n === undefined && prUrl !== undefined) {
    const last = prUrl.replace(/\/+$/, "").split("/").pop() ?? "";
    if (/^\+?\d+$/.test(last)) n = Number(last);
  }
  return n !== undefined ? `${verb} #${n}` : task.title;
}

export function taskProgress(task: Task, threadStatus: string | undefined, look: Lookups) {
  // A done task that still waits on a job of its own is at work for the person: idle, saying on what.
  const still = task.state === "done" ? look.stillWaits?.(task.taskId) : undefined;
  const status: LaneStatus = still ? "idle" : taskLaneStatus(task, threadStatus);
  const reason = still ? stillWaitingReason(still) : reasonOf(task, status);
  return { status, statusReason: reason === undefined ? undefined : text(reason, REASON_MAX) };
}

/** Pre-indexed PR references for O(1) lookup by taskId or prUrl (first-match order preserved). */
export type PrIndex = {
  readonly list: readonly [Change, PrRef][];
  readonly byTaskId: ReadonlyMap<string, PrRef>;
  readonly byPrUrl: ReadonlyMap<string, PrRef>;
};

export function indexPrs(changes: readonly Change[]): PrIndex {
  const list: [Change, PrRef][] = [];
  const byTaskId = new Map<string, PrRef>();
  const byPrUrl = new Map<string, PrRef>();
  for (const c of changes) {
    const ref = prRef(c);
    list.push([c, ref]);
    if (c.taskId !== undefined && !byTaskId.has(c.taskId)) byTaskId.set(c.taskId, ref);
    if (!byPrUrl.has(c.prUrl)) byPrUrl.set(c.prUrl, ref);
  }
  return { list, byTaskId, byPrUrl };
}

/** A task as one agent lane. */
export function taskLane(task: Task, prs: [Change, PrRef][] | PrIndex, look: Lookups): AgentLane {
  const thread = task.threadRef ? look.thread(task.threadRef) : undefined;
  const { status, statusReason } = taskProgress(task, thread?.status, look);
  const laneRole = role(task.kind, task.qa === true);
  const prUrl = task.result?.prUrl ?? task.pr;
  const pr = Array.isArray(prs)
    ? (prs.find(([c]) => c.taskId !== undefined && c.taskId === task.taskId)?.[1] ??
      (prUrl !== undefined ? prs.find(([c]) => c.prUrl === prUrl)?.[1] : undefined))
    : (prs.byTaskId.get(task.taskId) ?? (prUrl !== undefined ? prs.byPrUrl.get(prUrl) : undefined));
  const parts = task.threadRef ? look.live(task.threadRef) : undefined;
  const since = waitingSince(task, status);
  const hosted = look.hosted?.(task.taskId);
  const m = model(thread?.model);
  // A reviewer's profile can change after the review. Only the execution says what actually ran.
  const reviewer = task.kind === "review";
  const profile = task.profile ?? (reviewer ? undefined : look.defaultProfile?.());
  const shown = modelShown(m, reviewer ? undefined : profile, look, task.threadRef !== undefined);
  // Not launched yet: the model and level its profile assigns, its id so the apps know a model that takes no level.
  const waitsLaunch = task.threadRef === undefined && !reviewer && !settled(status) && m === undefined;
  const assigned = waitsLaunch && profile !== undefined ? look.profileRuns?.(profile)?.model : undefined;
  const e = waitsLaunch ? assignedEffort(profile, look) : levelOn(m, effortOf(thread?.effort));
  return {
    laneId: task.taskId,
    role: laneRole,
    taskId: task.taskId,
    ...(task.threadRef ? { threadRef: task.threadRef } : {}),
    title: text(laneTitle(task, laneRole, pr?.number, prUrl), 200),
    ...(m !== undefined ? { model: m } : assigned !== undefined ? { model: assigned } : {}),
    ...shown,
    ...(e !== undefined ? { effort: e } : {}),
    ...(profile !== undefined ? { profile } : {}),
    status,
    ...(statusReason !== undefined ? { statusReason } : {}),
    ...(hosted !== undefined && isProvider(hosted) ? { sandbox: NAMES[hosted] } : {}),
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...(task.branch !== undefined ? { branch: task.branch } : {}),
    ...(pr ? { pr } : {}),
    ...(parts ? { live: liveLane(task.taskId, status, parts) } : {}),
    ...(since !== undefined ? { waitingSince: since } : {}),
  } as AgentLane;
}

/** A project's lead lane id (live.rs `lead_lane_id`). */
export const leadLaneId = (r: ProjectRef) => `lead:${r.machineId}/${r.projectId}`;

/** The project's lead as a lane. */
export function leadLane(lead: Lead, projectTitle: string, look: Lookups): AgentLane {
  const r = look.leadThread?.(lead.projectRef) ?? { machineId: lead.projectRef.machineId, threadId: lead.threadId };
  const thread = look.thread(r);
  const status = leadLaneStatus(lead.state, lead.parked !== undefined, thread?.status);
  const id = leadLaneId(lead.projectRef);
  const parts = look.live(r);
  const m = model(thread?.model);
  const e = levelOn(m, effortOf(thread?.effort));
  const profile = look.leadProfile(lead.projectRef);
  const shown = modelShown(m, profile, look);
  return {
    ...(parts ? { live: liveLane(id, status, parts) } : {}),
    laneId: id,
    role: "lead",
    threadRef: r,
    title: text(`${projectTitle} lead`, 200),
    ...(m !== undefined ? { model: m } : {}),
    ...shown,
    ...(e !== undefined ? { effort: e } : {}),
    ...(profile !== undefined ? { profile } : {}),
    status,
    startedAt: lead.startedAt,
  } as AgentLane;
}

/** Everything one card is built from. */
export type OrderParts = { workstream: Workstream; tasks: Task[]; changes: Change[]; openRequests: number; leadWorking: boolean };

export type Joined = { card: OrderCard; done: AgentLane[]; truncated: boolean };

export const byDesc = (a: string | undefined, b: string | undefined) => ((b ?? "") > (a ?? "") ? 1 : (b ?? "") < (a ?? "") ? -1 : 0);

/** The card: active lanes (newest first), PRs, the phase and the agent counts. */
export function card(p: OrderParts, look: Lookups, includeDone = true, preIndexedPrs?: PrIndex): Joined {
  const prsIndex = preIndexedPrs ?? indexPrs(p.changes);
  const prs = prsIndex.list;
  const lanes: AgentLane[] = [];
  for (const task of p.tasks) {
    if (!includeDone && (task.state === "failed" || task.state === "cancelled" || (task.state === "done" && !look.stillWaits?.(task.taskId)))) continue;
    lanes.push(taskLane(task, prsIndex, look));
  }
  // Absent sorts first, as Rust's `None < Some`.
  lanes.sort((a, b) => {
    if (a.startedAt !== b.startedAt) {
      if (a.startedAt === undefined) return 1;
      if (b.startedAt === undefined) return -1;
      return byDesc(a.startedAt, b.startedAt);
    }
    return byDesc(a.laneId, b.laneId);
  });
  const w = p.workstream;
  const [orderPhase, detail] = phase({
    state: w.state,
    draft: w.brief === undefined,
    openRequests: p.openRequests,
    lanes: lanes.map((l) => [l.role, l.status, l.statusReason]),
    prs: prs.map(([c]) => ({ state: c.state, number: c.prNumber })),
    leadWorking: p.leadWorking && p.tasks.length === 0,
  });
  const total = p.tasks.length;
  const done = lanes.filter((l) => settled(l.status));
  let active = lanes.filter((l) => !settled(l.status));
  const settledCount = total - active.length;
  const truncated = active.length > CARD_LANES || prs.length > CARD_PRS || settledCount > DONE_LANES;
  active = active.slice(0, CARD_LANES);
  // Rust sorts the done lanes by `ended_at` descending: absent last.
  done.sort((a, b) => {
    if (a.endedAt === b.endedAt) return 0;
    if (a.endedAt === undefined) return 1;
    if (b.endedAt === undefined) return -1;
    return byDesc(a.endedAt, b.endedAt);
  });
  const orderCard: OrderCard = {
    workstreamId: w.workstreamId,
    projectRef: w.projectRef,
    title: shortTitle(w),
    state: w.state,
    phase: orderPhase,
    ...(detail !== undefined ? { phaseDetail: text(detail, 200) } : {}),
    ...(w.headline !== undefined ? { next: w.headline } : {}),
    needsYou: p.openRequests,
    settled: settledCount,
    total,
    lanes: active,
    prs: prs.slice(0, CARD_PRS).map(([, r]) => r),
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
  return { card: orderCard, done: done.slice(0, DONE_LANES), truncated };
}

/** Pre-bucketed and pre-sorted changes for one repo's train strip (cached per project/repo). */
export type TrainBuckets = {
  /** First seen repo casing for this lowercase repo key. */
  readonly repo: string;
  readonly head: readonly Change[];
  readonly queue: readonly Change[];
  /** Merged changes sorted by updatedAt DESC, so filtering `>= today` scans only the prefix. */
  readonly merged: readonly Change[];
};

const chipOf = (c: Change, position: number | undefined): PrChip => ({
  changeId: c.changeId,
  number: c.prNumber,
  url: c.prUrl,
  workstreamId: c.workstreamId,
  state: c.state,
  ...(position !== undefined ? { position } : {}),
});

const byUpdatedAsc = (a: Change, b: Change) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0);
const byQueueOrder = (a: Change, b: Change) =>
  (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);
const byUpdatedDesc = (a: Change, b: Change) => byDesc(a.updatedAt, b.updatedAt);

/** Groups one list of changes by lowercase repo key into pre-sorted train buckets. */
export function bucketTrainChanges(changes: readonly Change[]): Map<string, TrainBuckets> {
  const raw = new Map<string, { repo: string; head: Change[]; queue: Change[]; merged: Change[] }>();
  for (const c of changes) {
    const k = c.repo.toLowerCase();
    let b = raw.get(k);
    if (!b) raw.set(k, (b = { repo: c.repo, head: [], queue: [], merged: [] }));
    const s = c.state;
    if (s === "rebasing" || s === "ci" || s === "merging") b.head.push(c);
    else if (s === "queued" || s === "reviewing" || s === "ready") b.queue.push(c);
    else if (s === "merged") b.merged.push(c);
  }
  for (const b of raw.values()) {
    if (b.head.length > 1) b.head.sort(byUpdatedAsc);
    if (b.queue.length > 1) b.queue.sort(byQueueOrder);
    if (b.merged.length > 1) b.merged.sort(byUpdatedDesc);
  }
  return raw;
}

/** Builds a repo's TrainLive strip from one or more pre-sorted TrainBuckets (avoids scanning historical merges). */
export function trainLiveFromBuckets(buckets: readonly TrainBuckets[], today: string): TrainLive {
  const repo = buckets[0]!.repo;
  if (buckets.length === 1) {
    const b = buckets[0]!;
    let mergedToday = 0;
    while (mergedToday < b.merged.length && b.merged[mergedToday]!.updatedAt >= today) mergedToday++;
    const chips: PrChip[] = [];
    for (let i = 0; i < b.head.length && chips.length < 12; i++) chips.push(chipOf(b.head[i]!, undefined));
    for (let i = 0; i < b.queue.length && chips.length < 12; i++) {
      const c = b.queue[i]!;
      chips.push(chipOf(c, c.position));
    }
    for (let i = 0; i < mergedToday && chips.length < 12; i++) chips.push(chipOf(b.merged[i]!, undefined));
    return { repo, chips, mergedToday };
  }
  const head: Change[] = [];
  const queue: Change[] = [];
  const merged: Change[] = [];
  for (const b of buckets) {
    for (const c of b.head) head.push(c);
    for (const c of b.queue) queue.push(c);
    for (let i = 0; i < b.merged.length && b.merged[i]!.updatedAt >= today; i++) merged.push(b.merged[i]!);
  }
  if (head.length > 1) head.sort(byUpdatedAsc);
  if (queue.length > 1) queue.sort(byQueueOrder);
  if (merged.length > 1) merged.sort(byUpdatedDesc);
  const chips: PrChip[] = [];
  for (let i = 0; i < head.length && chips.length < 12; i++) chips.push(chipOf(head[i]!, undefined));
  for (let i = 0; i < queue.length && chips.length < 12; i++) {
    const c = queue[i]!;
    chips.push(chipOf(c, c.position));
  }
  for (let i = 0; i < merged.length && chips.length < 12; i++) chips.push(chipOf(merged[i]!, undefined));
  return { repo, chips, mergedToday: merged.length };
}

/** The repo's train for the strip: the head, then the queue in order, then today's merges, newest first. */
export function trainLive(repo: string, changes: Change[], today: string): TrainLive {
  const head = changes.filter((c) => c.state === "rebasing" || c.state === "ci" || c.state === "merging");
  head.sort(byUpdatedAsc);
  const queue = changes.filter((c) => c.state === "queued" || c.state === "reviewing" || c.state === "ready");
  queue.sort(byQueueOrder);
  const merged = changes.filter((c) => c.state === "merged" && c.updatedAt >= today);
  merged.sort(byUpdatedDesc);
  const chips = [...head.map((c) => chipOf(c, undefined)), ...queue.map((c) => chipOf(c, c.position)), ...merged.map((c) => chipOf(c, undefined))].slice(0, 12);
  return { repo, chips, mergedToday: merged.length };
}
