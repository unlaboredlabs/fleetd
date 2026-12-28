import { createHash } from "node:crypto";
import type { Change, ChatMessage, ProjectRef, PrRow, Task } from "fleetd/contracts";
import type { LeadCall } from "fleetd/hub/lead_calls/types";
import { giveUpMs, targetOf } from "fleetd/hub/tasks/ci_rules";
import { used } from "fleetd/hub/tasks/recovery";
import { oneLine, prNote } from "fleetd/hub/train/events";
import { clip } from "fleetd/hub/train/text";
import { redact } from "fleetd/shared/redact";
import { BACK_IDLE_MS, heldFor, timedOut } from "fleetd/hub/train/notes";
import type { InHand } from "fleetd/hub/train/next_rules";
import { isDraft, WAIT_FIXING } from "fleetd/hub/train/states";
import { ToolError } from "fleetd/shared/errors";
import { numberOf, type Tx } from "../area.ts";
import { together } from "../db.ts";
import { byId } from "../chat/messages.ts";
import { chatOrigin, type OrderSource, type Origin } from "../leads/requester.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import type { Pull } from "./host.ts";
import { requireReviewOrders } from "./order_account.ts";
import { currentWriter, latestFor, openOrderTasks, pushers } from "./records.ts";

export const STRANDED = "stranded";
type Blocker = { key: string; why: string; findings?: boolean };
type Notice = Blocker & { receipt?: string; conflict?: boolean; paused?: boolean; ciAt?: number; green?: boolean; greenReported?: boolean };
type Stored = { data: Change; notice: Notice };
const fingerprint = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

export function blocker(change: Change, review?: Blocker): Blocker | undefined {
  if (timedOut(change) || isDraft(change) || heldFor(change) || change.lastError?.startsWith("held: ")) return;
  const why = change.state === "ci_failed" ? "CI or merge failed" : change.state === "needs_rebase" ? "needs a rebase" : change.state === "reviewing" ? review?.why : undefined;
  if (!why) return;
  const key = fingerprint([change.headSha, change.patchId, change.state, review?.key ?? change.lastError]);
  return { key, why, ...(review?.findings ? { findings: true } : {}) };
}

/** Whether the Change went back conflicting with its base (the hub's back.ts). */
const conflicting = (c: Change) => c.state === "needs_rebase" && c.lastError?.startsWith("conflicts with ") === true;

const samePr = (change: Authored, url: string) => {
  const target = targetOf(url);
  return target?.kind === "pr" && target.repo.toLowerCase() === change.repo.toLowerCase() && target.number === change.prNumber;
};

/** What names a PR's agents: its Change, or what stands in for one while the PR isn't on the train. */
type Authored = Pick<Change, "changeId" | "projectRef" | "workstreamId" | "repo" | "prNumber" | "prUrl" | "taskId"> & { branch?: string };

/** An agent that may write a Change's PR, when it is watching until, and whether it waits for an answer or a helper. */
type Author = { data: Task; watching: string | null; waiting: boolean };

/** Of each Change, the agent it names (the one that took it over by a push, when one did) and those of open orders that write its PR too, in one statement however many Changes: it reads the agents of every open order. */
export async function authorsOf(tx: Tx, changes: Authored[]): Promise<Map<string, Author[]>> {
  const text = (of: (change: Authored) => string) => tx.array(changes.map(of), "text");
  const last = await pushers(tx, changes);
  const rows = await tx<(Author & { change: string })[]>`
    with asked as (
      select change, named, machine_id, project_id, pr from unnest(${text((c) => c.changeId)}::text[], ${tx.array(changes.map((c, i) => numberOf("T", last[i]?.id ?? c.taskId ?? "") ?? 0), "int8")}::bigint[],
        ${text((c) => c.projectRef.machineId)}::text[], ${text((c) => c.projectRef.projectId)}::text[], ${text((c) => c.prUrl)}::text[]) as c(change, named, machine_id, project_id, pr)
    ), writers as materialized (
      select n, machine_id, project_id, workstream_id, thread_id, asked_ms, data, lower(data ->> 'pr') as pr from (${openOrderTasks(tx)}) candidates
      where state in ('running', 'idle', 'queued', 'done') and data ->> 'kind' = 'write' and lower(data ->> 'pr') in (select lower(pr) from asked)
    )
    select t.change, t.data, th.data ->> 'watchingUntil' as watching,
      t.asked_ms is not null or exists (select 1 from tasks helper where helper.machine_id = t.machine_id and helper.project_id = t.project_id
        and helper.workstream_id = t.workstream_id and helper.state in ('running', 'idle', 'queued') and helper.data ->> 'helperOf' = 'T' || t.n) as waiting from (
        select asked.change, named.n, named.machine_id, named.project_id, named.workstream_id, named.thread_id, named.asked_ms, named.data
          from asked join tasks named on named.n = asked.named and named.machine_id = asked.machine_id and named.project_id = asked.project_id
        union all
        select asked.change, w.n, w.machine_id, w.project_id, w.workstream_id, w.thread_id, w.asked_ms, w.data
          from asked join writers w on w.pr = lower(asked.pr) and w.n <> asked.named and w.machine_id = asked.machine_id and w.project_id = asked.project_id
      ) t
      left join threads th on th.thread_id = t.thread_id and th.machine_id = t.data #>> '{threadRef,machineId}'`;
  const out = new Map<string, Author[]>();
  for (const { change, ...author } of rows) out.set(change, [...(out.get(change) ?? []), author]);
  return out;
}

async function strandedWriter(tx: Tx, change: Change, authors: Author[], now: number, conflict: boolean): Promise<string | undefined> {
  let why = "no writer on record";
  const named = (await pushers(tx, [change]))[0]?.id ?? change.taskId;
  for (const author of authors) {
    const reason = await writerReason(tx, change, author, now, conflict);
    if (!reason) return;
    if (author.data.taskId === named) why = reason;
  }
  return why;
}

async function writerReason(tx: Tx, change: Authored, author: Author, now: number, conflict: boolean) {
  const writer = author.data;
  if (["running", "queued", "idle"].includes(writer.state)) return;
  if (writer.state === "failed" && writer.recovery && writer.recovery.count >= writer.recovery.max) return `writer failed (${used(writer.recovery)})`;
  if (writer.state !== "done") return `writer ${writer.state}`;
  if (author.waiting || (author.watching && Date.parse(author.watching) > now)) return;
  const waits = await tx<{ url: string; merged: string | null; created_ms: string }[]>`select url, merged, created_ms from ci_waits where task_id = ${writer.taskId}`;
  let self = false;
  for (const wait of waits) {
    if (!targetOf(wait.url) || now - Number(wait.created_ms) >= giveUpMs(wait.merged !== null)) continue;
    if (!samePr(change, wait.url) || (wait.merged === null && !conflict)) return;
    self = true;
  }
  return self ? "writer waiting on its own blocked PR; that wait cannot unblock it" : "writer finished without a push";
}

/** Who is behind a PR (the hub's train/next.ts `inHand`): its writer, or another agent of an open order that has it, and its order. */
export async function inHand(tx: Tx, pr: Pick<Change, "projectRef" | "repo" | "prNumber" | "prUrl">, latest: Change | undefined, now: number): Promise<InHand> {
  let of: Authored | undefined = latest;
  if (!of) {
    // Not on the train: the newest write task that has the PR as its own.
    const [task] = await tx<{ id: string; workstream_id: string }[]>`select data ->> 'taskId' as id, workstream_id from tasks
      where machine_id = ${pr.projectRef.machineId} and project_id = ${pr.projectRef.projectId} and data ->> 'kind' = 'write'
        and (lower(data ->> 'pr') = ${pr.prUrl.toLowerCase()} or lower(data #>> '{result,prUrl}') = ${pr.prUrl.toLowerCase()}) order by n desc limit 1`;
    if (!task) return {};
    of = { ...pr, changeId: "", workstreamId: task.workstream_id, taskId: task.id };
  }
  const waits = latest ? await tx<{ kind: string; since: string; conflict: boolean }[]>`select kind, since_ms as since,
    case when kind = ${STRANDED} then head = ${latest.headSha} and state::jsonb @> '{"conflict":true}' else false end as conflict
    from train_waits where change_id = ${latest.changeId} and kind in (${STRANDED}, ${WAIT_FIXING})` : [];
  // GitHub runs no CI on a PR that conflicts, so a wait on its checks brings nobody back.
  const conflict = (latest !== undefined && conflicting(latest)) || waits.some((wait) => wait.conflict);
  // The one the train has as its writer now, too: a new agent for it may name the PR in its result alone.
  const authors = (await authorsOf(tx, [of, { ...of, taskId: await currentWriter(tx, of), branch: undefined }])).get(of.changeId) ?? [];
  for (const author of authors) if (!await writerReason(tx, of, author, now, conflict)) return { working: true };
  const fixing = waits.find((wait) => wait.kind === WAIT_FIXING);
  const last = authors.map(({ data }) => ({ state: data.state, atMs: Date.parse(data.endedAt ?? "") || 0 })).sort((a, b) => b.atMs - a.atMs)[0];
  return { orderClosed: ((await workstreamGet(tx, of.workstreamId))?.state ?? "open") !== "open", ...(fixing ? { fixingMs: Number(fixing.since) } : {}), ...(last ? { ended: last } : {}) };
}

export async function dueCi(tx: Tx, change: Change, now: number): Promise<boolean> {
  const problem = blocker(change);
  if (change.state !== "ci_failed" || !problem || now - Date.parse(change.updatedAt) < BACK_IDLE_MS) return false;
  const [wait] = await tx<{ notice: Notice }[]>`select state::jsonb as notice from train_waits where change_id = ${change.changeId} and kind = ${STRANDED}`;
  return !wait?.notice.ciAt || wait.notice.key !== problem.key || now - wait.notice.ciAt >= BACK_IDLE_MS;
}

export async function track(tx: Tx, change: Change, now: number, pull: Pull | undefined, problem: Blocker | undefined, green?: boolean) {
  if (!problem) {
    await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${STRANDED}`;
    return false;
  }
  const [row] = await tx<{ notice: Notice; since: string }[]>`select state::jsonb as notice, since_ms as since from train_waits
    where change_id = ${change.changeId} and kind = ${STRANDED} for update`;
  const same = row?.notice.key === problem.key;
  const since = same ? Number(row.since) : row || change.state === "reviewing" ? now : Date.parse(change.updatedAt);
  const paused = !pull || pull.draft || pull.labels?.some((label) => label.name.toLowerCase() === "hold") === true;
  const conflict = pull?.mergeable === false || pull?.mergeable_state === "dirty" || conflicting(change);
  const notice: Notice = { ...(same ? row.notice : problem), paused, conflict };
  if (green !== undefined) {
    if (green && !notice.green && !notice.greenReported && !notice.receipt?.startsWith("queue:")) delete notice.receipt;
    notice.green = green;
    notice.ciAt = now;
  }
  if (!same || paused !== row.notice.paused || conflict !== row.notice.conflict || green !== undefined) {
    await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
      values (${change.changeId}, ${STRANDED}, ${change.repo}, ${change.headSha}, ${since}, ${JSON.stringify(notice)})
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
  }
  return !paused && !notice.receipt && now - since >= BACK_IDLE_MS;
}

export const fold = (id: string, key: string) => `stranded:${id}:${key}`;

async function reasonFor(tx: Tx, change: Change, notice: Notice, now: number, authors = () => authorsOf(tx, [change])) {
  if (notice.paused) return;
  const { currentBlocker } = await import("./reviews.ts");
  const [order, latest, problem] = await together(workstreamGet(tx, change.workstreamId), latestFor(tx, change.repo, change.prNumber), currentBlocker(tx, change));
  if (order?.state !== "open" || latest?.changeId !== change.changeId || problem?.key !== notice.key) return;
  const reason = await strandedWriter(tx, change, (await authors()).get(change.changeId) ?? [], now, notice.conflict === true);
  if (!reason) return;
  const evidence = notice.green ? " The same head now reports green checks; reconcile the stale failure before any retry." : "";
  return `Recovery needed: ${notice.why}; ${reason} at ${change.headSha.slice(0, 12)}.${evidence}`;
}

export async function current(tx: Tx, change: Change, notice: Notice, now: number) {
  const reason = await reasonFor(tx, change, notice, now);
  if (!reason) return;
  const detail = change.state !== "reviewing" && change.lastError ? ` Recorded: ${oneLine(redact(change.lastError), 110)}.` : "";
  return prNote(change.changeId, change.prUrl, `${reason} ${change.prUrl}.${detail}` +
    " Check the current evidence with review_read, confirm an authorized writer actually accepted this PR, or record the hold or disposition. Do not waive gates or retry blindly.");
}

export async function shipping(tx: Tx, now: number, rows: PrRow[], heads: Map<string, string>) {
  const open = new Map(rows.flatMap((row) => row.state === "open" && row.queue && !row.queue.heldFor && ["reviewing", "needs_rebase", "ci_failed"].includes(row.queue.state)
    ? [[row.queue.changeId, row] as const] : []));
  if (!open.size) return;
  const waiting = await tx<Stored[]>`select c.data, w.state::jsonb as notice from changes c join train_waits w on w.change_id = 'X' || c.n
    where w.kind = ${STRANDED} and w.change_id = any(${tx.array([...open.keys()], "text")}) and w.head = c.data ->> 'headSha' and w.since_ms <= ${now - BACK_IDLE_MS}`;
  const shown = waiting.flatMap(({ data: change, notice }) => {
    const row = open.get(change.changeId);
    const queue = row?.queue;
    const stands = queue?.state === change.state && heads.get(`${change.repo.toLowerCase()}#${change.prNumber}`) === change.headSha;
    return stands ? [{ row: row!, queue, change, notice }] : [];
  });
  // Side by side, and their agents read once for them all: a page of held PRs waits as one of them does.
  let authors: ReturnType<typeof authorsOf> | undefined;
  const once = () => (authors ??= authorsOf(tx, shown.map(({ change }) => change)));
  const reasons = await together(...shown.map(({ change, notice }) => reasonFor(tx, change, notice, now, once)));
  for (const [i, { row, queue, change, notice }] of shown.entries()) {
    const reason = reasons[i];
    if (!reason) continue;
    queue.reason = clip([reason, queue.reason].filter(Boolean).join(" "), 2000);
    if (change.state === "reviewing" && !notice.findings) {
      row.review = { ...row.review, state: "changes_requested" };
      if (row.council?.verdict === "reviewing" && row.council.lanes.length) row.review.blocking = Math.max(1, row.review.blocking ?? 0);
    }
  }
}

export function wakeSource(origin: Origin): OrderSource {
  if (origin.kind === "order") return { order: origin.workstreamId };
  if (origin.kind === "background" && origin.continuations?.length === 1) return { continuations: origin.continuations };
  return {};
}

export function chatSource(r: ProjectRef, inputs: ChatMessage[]): OrderSource {
  const personId = inputs[0]?.person?.personId;
  return personId && chatOrigin(r, inputs).kind === "chat" && inputs.every((message) => message.author === "human" && message.person?.personId === personId)
    ? { personId } : {};
}

export async function inputSource(tx: Tx, project: ProjectRef, origin: Origin): Promise<OrderSource> {
  if (origin.kind !== "chat") return wakeSource(origin);
  const messages: ChatMessage[] = [];
  for (const id of origin.messageIds) {
    const input = await byId(tx, id);
    if (!input) return {};
    messages.push(input);
  }
  return chatSource(project, messages);
}

export async function pending(tx: Tx, r: ProjectRef, now: number, source: OrderSource) {
  const result: { id: string; key: string; text: string }[] = [];
  if (!source.order && !source.personId && !source.continuations?.length) return result;
  const rows = await tx<Stored[]>`select c.data, w.state::jsonb as notice from changes c join train_waits w on w.change_id = 'X' || c.n
    where c.machine_id = ${r.machineId} and c.project_id = ${r.projectId} and c.state in ('reviewing', 'needs_rebase', 'ci_failed')
      and w.kind = ${STRANDED} and w.head = c.data ->> 'headSha' and w.since_ms <= ${now - BACK_IDLE_MS}
      order by c.n for update of w`;
  for (const { data: change, notice } of rows) {
    if (notice.paused) continue;
    if (notice.receipt) {
      if (notice.receipt.startsWith("queue:")) {
        if ((await tx`select 1 from queued_writes where client_request_id = ${notice.receipt.slice(6)}`).length) continue;
      } else if (notice.receipt.startsWith("start:")) {
        if ((await tx`select 1 from leases where name = ${`lead:${r.machineId}/${r.projectId}`} and holder = ${notice.receipt.slice(6)} and expires_at > now()`).length) continue;
      } else continue;
      await undelivered(tx, notice.receipt);
    }
    // The turn about its order carries it; any turn could act on it (src/leads/requester.ts `requireOrderAccount`).
    const order = await workstreamGet(tx, change.workstreamId);
    if (!order || !(source.order === order.workstreamId || source.continuations?.includes(order.workstreamId) ||
      (source.personId && source.personId === order.startedBy?.personId))) continue;
    try {
      await requireReviewOrders(tx, r, change);
    } catch (error) {
      if (error instanceof ToolError) continue;
      throw error;
    }
    const text = await current(tx, change, notice, now);
    if (text) result.push({ id: change.changeId, key: notice.key, text });
  }
  return result;
}

export async function offered(tx: Tx, notices: Awaited<ReturnType<typeof pending>>, run: string, queued?: { request: string; base: string }) {
  if (!notices.length) return;
  if (queued && (await tx`update queued_writes set message = ${queued.base} where client_request_id = ${queued.request} and sent_ms is null returning 1`).length) {
    run = `queue:${queued.request}`;
  }
  for (const notice of notices) {
    await tx`update train_waits set state = (state::jsonb || jsonb_build_object('receipt', ${run}::text,
        'greenReported', state::jsonb @> '{"green":true}' or state::jsonb @> '{"greenReported":true}'))::text
      where change_id = ${notice.id} and kind = ${STRANDED} and case when kind = ${STRANDED} then
        state::jsonb ->> 'key' = ${notice.key} and not (state::jsonb ? 'receipt') end`;
  }
}

export async function transfer(tx: Tx, from: string, to: string) {
  await tx`update train_waits set state = (state::jsonb || jsonb_build_object('receipt', ${to}::text))::text
    where kind = ${STRANDED} and case when kind = ${STRANDED} then state::jsonb ->> 'receipt' end = ${from}`;
}

export async function undelivered(tx: Tx, run: string, request?: string) {
  return await tx<{ change_id: string }[]>`update train_waits set state = (state::jsonb - 'receipt')::text
    where kind = ${STRANDED} and case when kind = ${STRANDED} then state::jsonb ->> 'receipt' end in (${run}, ${request ? `queue:${request}` : run}) returning change_id`;
}

export async function queued(tx: Tx, now: number, run: string, request: string, base: string) {
  const claims = await undelivered(tx, `queue:${request}`);
  if (!claims.length) return base;
  const [binding] = await tx<{ machine_id: string; project_id: string; origin: Origin }[]>`select machine_id, project_id, input::jsonb as origin
    from lead_run_inputs where run_id = ${run}`;
  if (!binding) return base;
  const project = { machineId: binding.machine_id, projectId: binding.project_id };
  const source = await inputSource(tx, project, binding.origin);
  const notices = (await pending(tx, project, now, source)).filter((notice) => claims.some((row) => row.change_id === notice.id));
  await offered(tx, notices, run);
  return [base, ...notices.map((notice) => notice.text)].join("\n");
}

export async function refused(tx: Tx, r: ProjectRef, now: number, runs: string[], call: LeadCall) {
  if (!runs.length) return;
  const rows = await tx<Stored[]>`select c.data, w.state::jsonb as notice from changes c join train_waits w on w.change_id = 'X' || c.n
    where c.machine_id = ${r.machineId} and c.project_id = ${r.projectId} and w.kind = ${STRANDED} and w.head = c.data ->> 'headSha'
      order by c.n for update of w`;
  const matches = rows.filter(({ data, notice }) => {
    if (!notice.receipt || !runs.includes(notice.receipt)) return false;
    switch (call.op) {
      case "task_message": return data.taskId === call.taskId;
      case "task_spawn": return data.workstreamId === call.workstreamId && call.kind === "write" && typeof call.pr === "string" && samePr(data, call.pr);
      case "change_enqueue": return typeof call.prUrl === "string" && samePr(data, call.prUrl);
      case "review_choose":
      case "review_plan": return call.repo === data.repo && call.number === data.prNumber && (!call.headSha || call.headSha === data.headSha);
      default: return false;
    }
  });
  const match = matches[0];
  if (matches.length !== 1 || !match || !await current(tx, match.data, match.notice, now)) return;
  await tx`update train_waits set state = (state::jsonb - 'receipt')::text where change_id = ${match.data.changeId} and kind = ${STRANDED}`;
}
