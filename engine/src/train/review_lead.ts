// An unanswered review decision belongs to the Change, not the lead's current session. Only the gate's
// existing pass on that Change revisits it. The wake queue coalesces requests, holds usage pauses and
// delivers to a busy or offline lead. A missing lead starts outside the transaction, under its start lease.
import type { Change } from "fleetd/contracts";
import { NEEDS_YOU_PREFIX, ROUND_LIMIT_PREFIX } from "fleetd/hub/train/notes";
import { prNote } from "fleetd/hub/train/events";
import { ToolError } from "fleetd/shared/errors";
import { redact } from "fleetd/shared/redact";
import { rowsOver } from "../plugs/train.ts";
import { addJob, outsideJob, type Service, type Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { FLUSH_JOB, leadGet, threadOf, wakeLead } from "../leads/lead_wakes.ts";
import { SOURCE_ROWS } from "../leads/ports.ts";
import { AccountWait, autoStart } from "../leads/start.ts";
import { lock, lockNow } from "./locks.ts";
import { HOST, staleWait, type TrainHost } from "./host.ts";
import { currentChange, decisionOf, type Run, runHeld, runOf } from "./plan.ts";
import { mergedAsIs } from "./council.ts";
import { getCouncil } from "./council_store.ts";
import { requireReviewOrders } from "./order_account.ts";
import { note } from "./note.ts";
import * as records from "./records.ts";

/** The same run must be actionable when we ask, show the request and accept its answer. */
export async function currentDecision(tx: Tx, change: Change, run: Run, service: Service) {
  return currentChange(change, run) && !runHeld(run) && !await staleWait(tx, run, service) &&
    !(await getCouncil(tx, change.changeId))?.needsYou && !await mergedAsIs(tx, change);
}

/** The answer itself checks these orders with the caller and reports the specific refusal. */
export async function answerable(tx: Tx, change: Change, run: Run, service: Service) {
  if (!await currentDecision(tx, change, run, service)) return false;
  try {
    await requireReviewOrders(tx, change.projectRef, change);
    return true;
  } catch (error) {
    if (error instanceof ToolError) return false;
    throw error;
  }
}

export const START_REVIEW_LEAD = "train.review_lead";
const WAIT = "review_decision";
export const LIMIT_WAIT = "review_limit_notice";
const fold = (id: string) => `review:${id}`;

type LimitNotice = { panel: string; keys: string[] };
export type LimitTrigger = { changeId: string; head: string; panel: string; keys: string[] };
type Request = { text: string; thread?: string; tries: number; notice?: LimitNotice };
export const panelKey = (change: Change, run: Run) => JSON.stringify([change.patchId, change.taskId, run.slots.map((slot) => slot.taskId)]);
async function pending(tx: Tx, change: Change, kind: string) {
  const [row] = await tx<{ request: Request; since_ms: string }[]>`select state::jsonb as request, since_ms from train_waits
    where change_id = ${change.changeId} and kind = ${kind} and head = ${change.headSha}`;
  return row && { ...row.request, since: Number(row.since_ms) };
}

export async function notifiedLimit(tx: Tx, change: Change) {
  const request = await pending(tx, change, LIMIT_WAIT);
  return request?.thread ? request.notice : undefined;
}

export async function activeLimitWriter(tx: Tx, change: Change, host: TrainHost) {
  if (change.state !== "reviewing" || !change.taskId || !(await host.workstream(tx, change.workstreamId))?.open) return false;
  const writer = await host.task(tx, change.taskId);
  return writer?.kind === "write" && writer.taskId === change.taskId && writer.state !== "cancelled" && writer.workstreamId === change.workstreamId &&
    writer.projectRef.machineId === change.projectRef.machineId && writer.projectRef.projectId === change.projectRef.projectId;
}

export async function currentLimit(tx: Tx, service: Service, { changeId, head, panel }: Omit<LimitTrigger, "keys">) {
  const change = await records.get(tx, changeId);
  if (!change || change.headSha !== head || !await activeLimitWriter(tx, change, HOST)) return false;
  const run = await runOf(tx, changeId);
  if (!run || run.headSha !== head || run.patchId !== change.patchId || run.settled || run.pending || panelKey(change, run) !== panel) return false;
  const outstanding = run.slots.filter((slot) => slot.taskId && !slot.reportId);
  const tasks = await Promise.all(outstanding.map((slot) => HOST.task(tx, slot.taskId!, service)));
  return tasks.some((task) => task && !["done", "failed", "cancelled"].includes(task.state) && !task.signedOut && !task.resumeFailed && (task.parked || task.usagePaused));
}

export async function releaseLimits(tx: Tx, now: number, discarded: LimitTrigger[]) {
  for (const { changeId, head, panel, keys } of discarded) {
    await lockNow(tx, `gate:${changeId}`, now);
    const run = await runOf(tx, changeId);
    if (!run || run.settled || run.headSha !== head) continue;
    await tx`update train_waits set state = jsonb_set(state::jsonb, '{notice,keys}',
      (state::jsonb #> '{notice,keys}') - ${tx.array(keys, "text")}::text[])::text
      where change_id = ${changeId} and kind = ${LIMIT_WAIT} and head = ${head} and state::jsonb #>> '{notice,panel}' = ${panel}`;
  }
}

/** Under gate:<change>. A restart gets the pending decision again. A missed wake, or a lead that
 * finished without deciding, gets a reminder with backoff; a busy one doesn't get a stream of turns. */
export async function askReviewLead({ tx, service, team }: { tx: Tx; service: Service; team: string }, change: Change, text: string, notice?: LimitNotice): Promise<void> {
  const clock = service.clock;
  const over = rowsOver(service, team);
  if (over) {
    if (notice) return;
    // The pending token and evidence remain in review_councils. No reminder for a
    // decision the dispatcher must refuse. The next pass after relief can wake the lead.
    const saved = `Review decision saved. ${over.message}`;
    if (change.lastError !== saved) await note(tx, clock, change.changeId, saved);
    await answered(tx, change.changeId);
    return;
  }
  const r = change.projectRef;
  const kind = notice ? LIMIT_WAIT : WAIT;
  const was = await pending(tx, change, kind);
  const lead = await leadGet(tx, r);
  const same = was?.text === text && was.thread === lead?.threadId && was.notice?.panel === notice?.panel && was.notice?.keys.length === notice?.keys.length;
  const tries = same ? was.tries : 0;
  if (same) {
    if (clock.now() - was.since < Math.min(60 * 60_000, (lead ? 10 : 1) * 60_000 * 2 ** (tries - 1))) return;
    if (lead) {
      const status = (await SOURCE_ROWS.thread(tx, threadOf(lead)))?.status;
      if (status === "running" || status === "waiting") return;
    }
  }
  const state: Request = { text, ...(lead ? { thread: lead.threadId } : {}), tries: tries + 1, notice };
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${change.changeId}, ${kind}, ${change.repo}, ${change.headSha}, ${clock.now()}, ${JSON.stringify(state)})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
  const target = { changeId: change.changeId, head: change.headSha };
  const added = notice?.keys.slice(was?.thread && was.notice?.panel === notice.panel ? was.notice.keys.length : 0);
  if (!lead) await addJob(tx, START_REVIEW_LEAD, { ...target, kind });
  else await wakeLead(tx, clock, r, { kind: "line", line: "train", text: prNote(change.changeId, change.prUrl, text), ...(notice && added
    ? { workstreamId: change.workstreamId, reviewLimit: { ...target, panel: notice.panel, keys: added }, fold: `review-limit:${change.changeId}:${added[0]}` }
    : { workstreamId: change.workstreamId, changeId: change.changeId, fold: fold(change.changeId) }) });
}

export async function answered(tx: Tx, changeId: string): Promise<void> {
  const removed = await tx`delete from train_waits where change_id = ${changeId} and kind = ${WAIT} returning 1`;
  // A reminder may already be queued behind a busy lead.
  if (!removed.length) return;
  const [wake] = await tx`delete from lead_triggers where trigger ->> 'fold' = ${fold(changeId)}
    returning machine_id, project_id, n, quiet`;
  if (!wake || wake.quiet) return;
  // Different PRs have separate gates. The last answer for this bot must see the others' committed deletions.
  await lock(tx, `review-wake:${wake.machine_id}/${wake.project_id}`);
  // Only the newest trigger's job flushes the batch. Older jobs may already have yielded to it.
  const [next] = await tx`select max(n) as n from lead_triggers where machine_id = ${wake.machine_id}
    and project_id = ${wake.project_id} and not quiet having max(n) < ${wake.n}`;
  if (next) await addJob(tx, FLUSH_JOB, { projectRef: { machineId: wake.machine_id, projectId: wake.project_id }, n: Number(next.n) });
}

export const startReviewLead = outsideJob(async ({ service, team, clock }, job) => {
  const { changeId, head, kind = WAIT } = job.data as { changeId: string; head: string; kind?: typeof WAIT | typeof LIMIT_WAIT };
  const waiting = async (tx: Tx) => {
    await lock(tx, `gate:${changeId}`);
    const change = await records.get(tx, changeId);
    if (!change || change.headSha !== head || records.TERMINAL_STATES.includes(change.state)) return;
    const request = await pending(tx, change, kind);
    if (request && !request.thread) {
      if (request.notice) return await currentLimit(tx, service, { changeId, head, panel: request.notice.panel }) ? { change, request } : undefined;
      const run = await runOf(tx, changeId);
      if (!run || !decisionOf(run) || await answerable(tx, change, run, service)) return { change, request };
    }
  };
  const due = await service.db.transaction(team, waiting);
  if (!due || rowsOver(service, team)) return;
  // Waiting-order startup deliberately ignores an already briefed order (a labelled PR).
  // Its own request goes in the new lead's first message, not in an additional turn.
  const first = prNote(changeId, due.change.prUrl, due.request.text);
  const result = await autoStart(service, team, due.change.projectRef, first, false, due.request.notice ? { kind: "background", payerOrder: due.change.workstreamId } : { kind: "background", continuations: [due.change.workstreamId], changes: [changeId], funding: [] });
  await service.db.transaction(team, async (tx) => {
    const now = await waiting(tx);
    if (!now) return;
    if (result.kind === "held") {
      if (now.request.notice) {
        if (result.error instanceof AccountWait) await recordActivity(tx, clock, now.change.projectRef, {
          kind: "lead", tone: "warning", label: "Lead waiting", text: result.message,
          source: `lead_wait:review-limit:${changeId}:${head}:${now.request.notice.keys[0]}`,
        });
        return;
      }
      const prefix = now.change.lastError?.startsWith(ROUND_LIMIT_PREFIX) ? ROUND_LIMIT_PREFIX : NEEDS_YOU_PREFIX;
      await note(tx, clock, changeId, `${prefix}${now.request.text.slice(0, 1000)} ${redact(result.message)} The review request is saved and will be tried again.`);
      return;
    }
    if (result.kind === "started" && now.request.text === due.request.text) {
      const state: Request = { text: now.request.text, thread: result.lead.threadId, tries: 1, notice: now.request.notice };
      await tx`update train_waits set state = ${JSON.stringify(state)}, since_ms = ${clock.now()} where change_id = ${changeId} and kind = ${kind}`;
    } else await askReviewLead({ tx, service, team }, now.change, now.request.text, now.request.notice);
  });
});
