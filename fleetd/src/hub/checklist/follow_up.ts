import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { leadWakes } from "../api/leads.ts";
import { chat } from "../chat/index.ts";
import { openFor } from "../chat/unanswered.ts";
import { leadWiring, openRequests } from "../leads/ports.ts";
import { LeadRecords, threadOf } from "../leads/records.ts";
import { orderActivity, STALLED_MS } from "../leads/stalled.ts";
import { oneLine } from "../leads/text.ts";
import { store } from "../store/hub_store.ts";
import { liveness, read } from "./index.ts";
import { linkEmpty, linkLive } from "./list.ts";

type Dispatch = { request: string; thread: ThreadRef; machine: string };
type Due = { obligation: string; evidence: string; detail: string; retry?: Dispatch };
type Receipt = Pick<Due, "obligation" | "evidence"> & { request: string | null };

function available(hub: Hub, project: ProjectRef): ThreadRef | undefined {
  if (hub.shutdown.signal.aborted) return;
  const records = new LeadRecords(hub.db);
  const lead = records.leadGet(project);
  const bot = store(hub).projectGet(project);
  if (!lead || !bot || bot.archivedAt || records.handingOff(project)) return;
  const thread = threadOf(lead);
  const state = store(hub).threadGet(thread)?.thread;
  const { hooks, ports } = leadWiring(hub);
  return !!state && !state.stale && (state.status === "idle" || state.status === "completed") &&
    ports.isOnline?.(thread.machineId) !== false && !hooks.leadWorking?.(project) && !hooks.moved?.() &&
    !hooks.usageGate?.(project, thread.machineId) && !hooks.usageHold?.(thread) && !hooks.parkedOf?.(thread) ? thread : undefined;
}

function due(hub: Hub, project: ProjectRef, thread: ThreadRef, claiming?: string): Due[] {
  const { machineId, projectId } = project;
  const now = hub.clock.now();
  const before = now - STALLED_MS;
  const open = new LeadRecords(hub.db).workstreamsList({ projectRef: project, state: "open", limit: Number.MAX_SAFE_INTEGER });
  const items = read(hub.db, project).items.filter(item => item.state === "doing" && !item.person && Date.parse(item.updatedAt) < before);
  if (!items.length && !open.length) return [];
  const live = liveness(hub, project, now);
  const receipts = new Map(hub.db.all<Receipt>(
    "SELECT obligation, evidence, request FROM lead_follow_up WHERE machine_id = ? AND project_id = ?", [machineId, projectId],
  ).map(row => [row.obligation, row]));
  const pending: Due[] = [];
  function add(obligation: string, evidence: string, detail: string) {
    const prior = receipts.get(obligation);
    let retry: Dispatch | undefined;
    if (claiming) {
      if (prior?.request !== claiming || prior.evidence !== evidence) return;
    } else if (prior?.evidence === evidence && prior.request !== "") {
      if (!prior.request?.startsWith("pending:") || Number(prior.request.split(":")[1]) >= before) return;
      const dispatch = prior.request.split(":").slice(3).join(":");
      if (dispatch) {
        if (!dispatch.startsWith("{")) return;
        retry = JSON.parse(dispatch) as Dispatch;
        if (retry.thread.machineId !== thread.machineId || retry.thread.threadId !== thread.threadId) return;
      }
    }
    pending.push({ obligation, evidence, detail: oneLine(detail, 120), ...(retry ? { retry } : {}) });
  }
  const held = new Set(openRequests(hub, project, Number.MAX_SAFE_INTEGER).map(request => request.workstreamId));
  let possibleOwner = held.size > 0;
  let stoppedAt = 0;
  if (items.some(item => !item.link || linkEmpty(item.link))) {
    const stop = hub.db.all<{ at: string | null }>(
      `SELECT MAX(json_extract(data, '$.updatedAt')) AS at FROM workstreams WHERE machine_id = ? AND project_id = ? AND state = 'stopped'`,
      [machineId, projectId],
    )[0]?.at;
    if (stop) stoppedAt = Date.parse(stop);
  }
  const decisions = hub.db.all<{ id: string | null; state: string; at: string; running: number }>(
    `SELECT json_extract(data, '$.workstreamId') AS id, state,
            coalesce(json_extract(data, '$.finishedAt'), json_extract(data, '$.answeredAt'), json_extract(data, '$.createdAt')) AS at,
            state = 'approved' AND (json_type(data, '$.gated') = 'object' OR json_type(data, '$.taskGated') = 'object') AS running
       FROM requests WHERE project_key = ? AND state <> 'open' ORDER BY n DESC`, [`${machineId}/${projectId}`],
  );
  const seen = new Set<string>();
  for (const decision of decisions) {
    if (decision.running || Date.parse(decision.at) >= before) possibleOwner = true;
    if (decision.state === "denied" || decision.state === "withdrawn") stoppedAt = Math.max(stoppedAt, Date.parse(decision.at));
    if (!decision.id || (seen.has(decision.id) && !decision.running)) continue;
    seen.add(decision.id);
    if (decision.running || decision.state === "denied" || decision.state === "withdrawn" || Date.parse(decision.at) >= before) held.add(decision.id);
  }
  const owed = hub.db.all<{ workstream_id: string }>(
    "SELECT workstream_id FROM research_owed WHERE machine_id = ? AND project_id = ? AND settled_ms IS NULL", [machineId, projectId],
  );
  for (const row of owed) held.add(row.workstream_id);
  if (owed.length) possibleOwner = true;
  for (const order of open) {
    const id = order.workstreamId;
    if (linkLive({ workstreamId: id }, live) || order.brief?.incident) {
      possibleOwner = true;
      continue;
    }
    const last = hub.db.all<{ n: number; state: string; ended_at: string | null }>(
      `SELECT n, state, ended_at FROM tasks WHERE workstream_id = ? AND +machine_id = ? AND +project_id = ?
       ORDER BY ended_at DESC, n DESC LIMIT 1`, [id, machineId, projectId],
    )[0];
    if (last?.state === "cancelled") {
      held.add(id);
      if (last.ended_at) stoppedAt = Math.max(stoppedAt, Date.parse(last.ended_at));
      else possibleOwner = true;
      continue;
    }
    if (held.has(id) || !order.brief) continue;
    const activity = orderActivity(hub.db, project, order);
    if (activity.lastMovedMs >= before) continue;
    const reason = !last ? "no agent started" : last.state === "failed" ? `T${last.n} failed` : "no active agent or wait";
    add(id, JSON.stringify([last?.n.toString(), activity.task, activity.change]), `${reason}: ${order.title}`);
  }
  for (const item of items) {
    const link = item.link;
    if (!link || linkEmpty(link)) {
      if (!possibleOwner && Date.parse(item.updatedAt) > stoppedAt) {
        add(`checklist:${item.id}`, "unlinked", `doing without a link or active owner: ${item.text}`);
      }
      continue;
    }
    if (linkLive(link, live)) continue;
    const outcome = live.outcome(link);
    if (!outcome || held.has(outcome.workstreamId)) continue;
    const ended = Date.parse(outcome.at);
    if (ended < before && Date.parse(item.updatedAt) <= ended) {
      add(`checklist:${item.id}`, JSON.stringify([link.workstreamId, link.taskId, link.pr, outcome.at]), `linked work ended; verify outcome: ${item.text}`);
    }
  }
  if (!pending.length || chat(hub).held(project).length || openFor(hub, project).length) return [];
  const retry = pending.find(item => item.retry)?.retry;
  return pending.filter(item => item.retry?.request === retry?.request).slice(0, 50);
}

export function wakeUnattended(hub: Hub): void {
  for (const { projectRef } of new LeadRecords(hub.db).leadsList()) {
    const thread = available(hub, projectRef);
    if (thread && due(hub, projectRef, thread).length) leadWakes(hub).trigger(projectRef, { kind: "line", line: "follow_up", text: "", fold: "follow_up" });
  }
}

function reminder(batch: Due[]): string {
  const details = batch.slice(0, 5).map(item => `${item.obligation} ${item.detail}`);
  if (batch.length > details.length) details.push(`Also check: ${batch.slice(details.length).map(item => item.obligation).join(", ")}`);
  return `Follow up once. Verify outcomes and update the checklist or identify the blocker. This is not authorization to start, fund or retry work. Respect stops, denials and waits. Stay quiet if there is no news.\n${details.join("\n")}`;
}

export type FollowUp = {
  text: string;
  retry?: string;
  current(): boolean;
  identify(request: string, machine: string): string;
  dispatched(): void;
  accepted(request?: string): void;
};

export async function dispatchFollowUp(hub: Hub, project: ProjectRef, deliver: (follow: FollowUp) => Promise<void>): Promise<boolean> {
  const lease = `pending:${hub.clock.now()}:${crypto.randomUUID()}`;
  let token = lease;
  const { batch, thread } = hub.db.transaction(db => {
    const thread = available(hub, project);
    const items = thread ? due(hub, project, thread) : [];
    if (items[0]?.retry) token = `${lease}:${JSON.stringify(items[0].retry)}`;
    const claim = db.query(`INSERT INTO lead_follow_up (machine_id, project_id, obligation, evidence, request) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, project_id, obligation) DO UPDATE SET evidence = excluded.evidence, request = excluded.request`);
    for (const item of items) claim.run(project.machineId, project.projectId, item.obligation, item.evidence, token);
    return { batch: items, thread };
  });
  if (!thread || !batch.length) return false;
  const text = reminder(batch);
  const retry = batch[0]?.retry;
  let sent = false;
  let dispatched = false;
  try {
    await deliver({
      text,
      ...(retry ? { retry: retry.request } : {}),
      current: () => {
        const current = available(hub, project);
        return current?.machineId === thread.machineId && current.threadId === thread.threadId &&
          reminder(due(hub, project, current, token)) === text;
      },
      identify: (request, machine) => {
        if (retry) {
          if (retry.machine !== machine) throw new Error("The follow-up's target changed.");
          return retry.request;
        }
        const next = `${lease}:${JSON.stringify({ request, thread, machine })}`;
        hub.db.conn.query("UPDATE lead_follow_up SET request = ? WHERE request = ?").run(next, token);
        token = next;
        return request;
      },
      dispatched: () => { dispatched = true; },
      accepted: request => {
        hub.db.conn.query("UPDATE lead_follow_up SET request = ? WHERE request = ?").run(request ?? null, token);
        sent = true;
      },
    });
    return sent;
  } finally {
    if (!retry && !sent && !dispatched) hub.db.conn.query("DELETE FROM lead_follow_up WHERE request = ?").run(token);
  }
}
