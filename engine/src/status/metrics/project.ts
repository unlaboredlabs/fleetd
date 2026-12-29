// Landed changes and the person's touches folded out of the event log (the hub's hub/metrics/project.ts and the
// event half of touches.ts): it walks the team's log in seq order from `time_cursors('metrics:events')`, and a replay
// writes the same rows.
//
// - `pr.merged`: a `train` row, timed from its order's request; `fleetd_by_hand` when a person merged it (`byHand`).
// - `pr.merged_outside`: `fleetd_by_hand` when fleetd wrote it (a Change, or a `fleetd/` head), else `outside`; a
//   bot's PR, or one into another base, is kept as skipped.
// - `change.state`: the first move to `ready` is when its review passed.
// - `workstream.created`: the order's request time, for rows that landed before it was known.
// - the person's acts (chat, answers, steers, decisions, orders submitted, merges by hand, app use) as touches.
//
// What the hub leans on that an instance doesn't have: one projector, woken by the log's appends. Here, as the time
// projector does (../time/project.ts), every instance told of a team's new events walks them a page per transaction,
// holding the metrics writer lock and the cursor's row: a second instance finds them held and tries again a second
// later with no connection kept (`walkLog`), starting where the first stopped, so the log is folded once, in order. A notice lost while every instance was down is caught up at the
// team's next event or by its upkeep job (./upkeep.ts).
import { prUrl } from "fleetd/shared/git_host";
import type { Change, ChatMessage, HubEvent, TrainEventData, Workstream } from "fleetd/contracts";
import * as human from "fleetd/hub/metrics/human";
import { hostOf } from "fleetd/hub/metrics/source";
import { githubRemote, type MergeRow, type TouchRow } from "fleetd/hub/metrics/rows";
import { mergedByHand, number } from "fleetd/hub/metrics/rules";
import { parseMs } from "fleetd/hub/store/time";
import type { Tx } from "../../area.ts";
import { onGithub } from "../../hosts/index.ts";
import { eventPage, lockCursor, num, projector, setCursor, tryLockPage } from "../time/store.ts";
import * as store from "./store.ts";
import { ensureUpkeep } from "./upkeep.ts";

const CURSOR = "metrics:events";
/** Events read per transaction: a page holds the team's metrics writer lock. */
export const PAGE = 100;
export const METRIC_EVENTS = new Set(["pr.merged", "pr.merged_outside", "change.state", "workstream.created", "chat.message", "request.updated", "steer.queued", "decision.recorded", "app.presence"]);
/** The branches fleetd's write tasks push: `fleetd/T<n>-…`. */
const FLEETD_BRANCH = "fleetd/";
/** The answers to a request that are the person's act. */
const ANSWERED = new Set(["approved", "denied", "stored"]);

/** Folds the team's log up to its end. */
export const project = projector("metrics", tryPage);

/** One page past the cursor, with the cursor's move, as the team; true while more wait. */
export async function projectPage(tx: Tx): Promise<boolean> {
  await store.lockWriter(tx);
  return await pageFrom(tx, await lockCursor(tx, CURSOR));
}

/** `projectPage` that waits on no one: "busy" while another transaction holds the writer or the cursor. */
async function tryPage(tx: Tx): Promise<boolean | "busy"> {
  const at = await tryLockPage(tx, "metrics:writer", CURSOR);
  return at !== undefined ? await pageFrom(tx, at) : "busy";
}

/** The page past `at`, its cursor and the writer held. */
async function pageFrom(tx: Tx, at: number): Promise<boolean> {
  const rows = await eventPage(tx, at, METRIC_EVENTS, PAGE);
  if (rows.length === 0) return false;
  if (at === 0) await knownSince(tx);
  const touches: TouchRow[] = [];
  for (const row of rows) await fold(tx, { ...row.data, seq: Number(row.seq) } as HubEvent, touches);
  await store.upsertTouches(tx, touches);
  await setCursor(tx, CURSOR, Number((rows[rows.length - 1] as { seq: string }).seq));
  await ensureUpkeep(tx);
  return rows.length === PAGE;
}

/** Merges are known from the oldest event the projector's first pass found (the log keeps 30 days). */
async function knownSince(tx: Tx): Promise<void> {
  const [row] = await tx<{ v: string | null }[]>`select min(created_ms) as v from events`;
  const ms = num(row?.v);
  if (ms !== undefined) await tx`insert into time_cursors (source, value) values (${store.KNOWN_SINCE}, ${ms}) on conflict do nothing`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (d: unknown, key: string) => (isObject(d) && typeof d[key] === "string" ? (d[key] as string) : undefined);
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** One event's effect on the tables. No fold reads touches, so write those together at the end of the page. */
async function fold(tx: Tx, e: HubEvent, touches: TouchRow[]): Promise<void> {
  const at = parseMs(e.at) ?? 0;
  switch (e.type) {
    case "pr.merged":
    case "pr.merged_outside": {
      if (!isObject(e.data)) break;
      const d = e.data as TrainEventData;
      const fallback: [string, string] | undefined = e.machineId !== undefined && e.projectId !== undefined ? [e.machineId, e.projectId] : undefined;
      const def = d.repo === undefined ? undefined : await defaultBranch(tx, githubRemote(d.repo));
      // A Change's PR a person merged on GitHub is fleetd's work merged by hand, not the train's merge.
      const row = await landed(tx, e.type === "pr.merged" && d.byHand !== true, d, at, fallback, def);
      if (!row) break;
      const t = mergedByHand(row);
      if (t) touches.push(t);
      const m = { ...row };
      if (m.changeId !== undefined) {
        const passed = await store.reviewPassed(tx, m.changeId);
        if (passed === undefined) delete m.reviewPassedMs;
        else m.reviewPassedMs = passed;
      }
      await store.seeRepo(tx, m.repo, hostOf(m.repo));
      await store.upsertMerge(tx, m);
      break;
    }
    case "change.state": {
      const d = e.data;
      if (isObject(d) && d.to === "ready" && typeof d.changeId === "string") await store.stampReview(tx, d.changeId, at);
      break;
    }
    case "workstream.created": {
      const id = str(e.data, "workstreamId");
      const w = id === undefined ? undefined : await workstream(tx, id);
      if (w) {
        const r = await requested(tx, w);
        await store.setRequested(tx, w.workstreamId, r.atMs, r.basis);
      }
      break;
    }
  }
  const t = await touchOf(tx, e);
  if (t) touches.push(t);
}

/**
 * The row a merge makes, whoever reports it: the train's `pr.merged`, its `pr.merged_outside`, or the host sweep.
 * `at` stands in for a missing `mergedAt`, and `fallback` owns it when no train or Change does. A merge without the
 * train counts only into `defaultBranchName`; one into any other base is skipped as such.
 */
export async function landed(
  tx: Tx,
  train: boolean,
  d: TrainEventData,
  at: number,
  fallback: [string, string] | undefined,
  defaultBranchName: string | undefined,
): Promise<MergeRow | undefined> {
  if (d.repo === undefined || d.prNumber === undefined) return undefined;
  const repo = d.repo;
  const pr = d.prNumber;
  const ch = d.changeId === undefined ? undefined : await change(tx, d.changeId);
  // A fleetd branch names its task: `fleetd/T12-…`.
  const headTask = d.head?.startsWith(FLEETD_BRANCH) ? /^T(\d+)/.exec(d.head.slice(FLEETD_BRANCH.length))?.[1] : undefined;
  const fleetd = ch !== undefined || d.changeId !== undefined || (d.head?.startsWith(FLEETD_BRANCH) ?? false);
  const taskId = d.taskId ?? ch?.taskId ?? (headTask === undefined ? undefined : `T${headTask}`);
  let workstreamId: string | undefined = d.workstreamId ?? ch?.workstreamId;
  if (workstreamId === undefined && taskId !== undefined && fleetd) workstreamId = await taskWorkstream(tx, taskId);
  let route: string;
  let skipWhy: string | undefined;
  if (train) route = "train";
  // On GitCafe and Origin fleetd's app is the author of what fleetd wrote, and the app is a bot.
  else if (d.authorKind === "bot" && !(fleetd && !onGithub(repo))) [route, skipWhy] = ["skipped", "bot"];
  else if (d.base !== undefined && defaultBranchName !== undefined && d.base !== defaultBranchName) [route, skipWhy] = ["skipped", "other_base"];
  else route = fleetd ? "fleetd_by_hand" : "outside";
  const ours = fleetd || train;
  const w = ours && workstreamId !== undefined ? await workstream(tx, workstreamId) : undefined;
  const req = w ? await requested(tx, w) : undefined;
  const remote = githubRemote(repo);
  // The project that owns it: the train's owner, else its Change's, else the reporter's.
  const owner = (await trainOwner(tx, repo)) ?? (ch ? ([ch.projectRef.machineId, ch.projectRef.projectId] as [string, string]) : undefined) ?? fallback;
  const mergedAt = d.mergedAt === undefined ? undefined : parseMs(d.mergedAt);
  const prCreated = d.prCreatedAt === undefined ? undefined : parseMs(d.prCreatedAt);
  return defined<MergeRow>({
    repo: remote,
    unitKey: `pr:${pr}`,
    machineId: owner?.[0],
    projectId: owner?.[1],
    prNumber: pr,
    mergedMs: mergedAt ?? at,
    mergedSha: d.mergedSha?.toLowerCase() ?? ch?.mergedSha,
    route,
    skipWhy,
    workstreamId: ours ? workstreamId : undefined,
    taskId: ours ? taskId : undefined,
    changeId: d.changeId,
    batchPr: d.batchPr,
    requestedMs: req?.atMs,
    requestedBasis: req?.basis,
    prCreatedMs: prCreated,
    // A Change is made when its PR is enqueued, right after the task opens it.
    firstPrMs: ch ? parseMs(ch.createdAt) : undefined,
    authorKind: d.authorKind,
    mergedByKind: train ? "train" : d.mergedByKind,
    mergedBy: train ? undefined : d.mergedBy,
    url: d.prUrl ?? ch?.prUrl ?? prUrl(repo.toLowerCase(), pr),
    src: "event",
  });
}

const touch = (kind: string, src: string, srcKey: string, atMs: number, creditMs: number, more: Partial<TouchRow> = {}): TouchRow => ({
  src,
  srcKey,
  kind,
  atMs,
  creditMs,
  estimated: false,
  outside: false,
  ...more,
});

/** The touch one event records, if it is the person's act (touches.ts `ofEvent`). */
async function touchOf(tx: Tx, e: HubEvent): Promise<TouchRow | undefined> {
  const at = parseMs(e.at) ?? 0;
  const { machineId, projectId } = e;
  const d = e.data;
  switch (e.type) {
    case "chat.message":
      return isObject(d) ? await chat(tx, d) : undefined;
    case "request.updated": {
      const id = str(d, "requestId");
      const state = str(d, "state");
      const by = str(d, "by");
      if (id === undefined || state === undefined || by === undefined || !by.startsWith("human:")) return undefined;
      if (!ANSWERED.has(state)) return undefined;
      // One answer is one touch; an answer time after this event is a later answer, after the request opened again.
      const a = await answeredMs(tx, id);
      const answered = a !== undefined && a <= at ? a : at;
      return touch("item.answered", "request", `${id}@${answered}`, answered, human.ITEM_MS, defined({ machineId, projectId, workstreamId: str(d, "workstreamId"), keyId: by.slice("human:".length) }));
    }
    case "steer.queued": {
      if (!isObject(d) || typeof d.steerId !== "string" || typeof d.workstreamId !== "string") return undefined;
      const by = d.by;
      if (!isObject(by) || by.kind !== "human" || typeof by.keyName !== "string") return undefined;
      const owner = await orderProject(tx, d.workstreamId);
      return touch("steer", "steer", d.steerId, at, human.STEER_MS, defined({ machineId: owner?.[0], projectId: owner?.[1], workstreamId: d.workstreamId, keyId: by.keyName }));
    }
    case "decision.recorded": {
      const id = str(d, "decisionId");
      if (id === undefined || str(d, "source") !== "human") return undefined;
      const scope = isObject(d) ? d.scope : undefined;
      return touch("decision", "decision", id, at, human.DECISION_MS, defined({ machineId, projectId, workstreamId: str(scope, "workstreamId") }));
    }
    case "workstream.created": {
      const id = str(d, "workstreamId");
      const w = id === undefined ? undefined : await workstream(tx, id);
      return w ? order(w) : undefined;
    }
    case "app.presence": {
      if (!isObject(d) || typeof d.fromMs !== "number" || typeof d.toMs !== "number") return undefined;
      const { fromMs: from, toMs: to } = d;
      if (!(to > from) || projectId === undefined) return undefined;
      return touch("app.use", "app", String(e.seq), from, to - from, defined({ machineId, projectId, endMs: to, keyId: typeof d.by === "string" ? d.by : undefined }));
    }
  }
  return undefined;
}

/** A chat message the person wrote. A message too long for its event is read from the chat. */
async function chat(tx: Tx, d: Record<string, unknown>): Promise<TouchRow | undefined> {
  if (d.author !== "human" || typeof d.messageId !== "string") return undefined;
  let m = isObject(d.message) ? (d.message as unknown as ChatMessage) : undefined;
  if (!m) {
    const [row] = await tx<{ data: ChatMessage }[]>`select data from chat_messages where n = ${number(d.messageId)}`;
    m = row?.data;
  }
  if (!m || m.history !== undefined || m.item !== undefined) return undefined;
  const at = parseMs(m.createdAt);
  if (at === undefined) return undefined;
  return touch("chat.message", "chat", m.messageId, at, human.typedMs([...m.text].length), defined({ machineId: m.projectRef.machineId, projectId: m.projectRef.projectId, keyId: m.by }));
}

/** An order the person submitted directly; one the lead opened is the lead's act. */
function order(w: Workstream): TouchRow | undefined {
  const direct = w.source.channel === "app" || w.source.channel === "mcp";
  if (!direct || w.source.by !== "human") return undefined;
  const at = parseMs(w.source.at);
  if (at === undefined) return undefined;
  return touch("order.submitted", "order", w.workstreamId, at, human.typedMs([...w.source.text].length), {
    machineId: w.projectRef.machineId,
    projectId: w.projectRef.projectId,
    workstreamId: w.workstreamId,
  });
}

// ---- What the folds read of other areas' rows, read-only, in the hub's own shapes.

export async function change(tx: Tx, id: string): Promise<Change | undefined> {
  const [row] = await tx<{ data: Change }[]>`select data from changes where n = ${number(id)}`;
  return row?.data;
}

/** The order a task works on. */
export async function taskWorkstream(tx: Tx, task: string): Promise<string | undefined> {
  const [row] = await tx<{ w: string }[]>`select workstream_id as w from tasks where n = ${number(task)}`;
  return row?.w;
}

export async function workstream(tx: Tx, id: string): Promise<Workstream | undefined> {
  const [row] = await tx<{ data: Workstream }[]>`select data from workstreams where n = ${number(id)}`;
  return row?.data;
}

/**
 * When the order was asked for (the hub's leads/requested.ts `getRequested`): its stamp, else when it was submitted,
 * else (a lead's) when it opened.
 */
export async function requested(tx: Tx, w: Workstream): Promise<{ atMs: number; basis: string }> {
  const [stamp] = await tx<{ requested_ms: string | null; requested_basis: string | null }[]>`
    select requested_ms, requested_basis from workstreams where n = ${number(w.workstreamId)}`;
  const basis = stamp?.requested_basis;
  if (stamp?.requested_ms != null && (basis === "source" || basis === "chat" || basis === "opened")) return { atMs: Number(stamp.requested_ms), basis };
  const [when, b] = w.source.channel === "lead" ? [w.createdAt, "opened"] : [w.source.at, "source"];
  return { atMs: parseMs(when) ?? 0, basis: b };
}

/** When a request was last answered, from its record. */
async function answeredMs(tx: Tx, id: string): Promise<number | undefined> {
  const [row] = await tx<{ at: string | null }[]>`select data ->> 'answeredAt' as at from requests where n = ${number(id)}`;
  return row?.at ? parseMs(row.at) : undefined;
}

async function orderProject(tx: Tx, id: string): Promise<[string, string] | undefined> {
  const [row] = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from workstreams where n = ${number(id)}`;
  return row ? [row.machine_id, row.project_id] : undefined;
}

/** A repo's default branch, once the sweep or a project's node said. */
export async function defaultBranch(tx: Tx, remote: string): Promise<string | undefined> {
  const [row] = await tx<{ b: string | null }[]>`select default_branch as b from metric_repos where repo = ${remote}`;
  return row?.b ?? undefined;
}

async function trainOwner(tx: Tx, repo: string): Promise<[string, string] | undefined> {
  const [row] = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from trains where repo = ${repo.toLowerCase()}`;
  return row ? [row.machine_id, row.project_id] : undefined;
}
