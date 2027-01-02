// An urgent incident order (the node hub's hub/leads/incident.ts): the lead judges an order an incident
// with `brief.incident` (the failing action as reported, and the retry that proves recovery) and stays its one owner
// until that retry succeeds. A step of it stalled for INCIDENT_STALL_MS, or one the same failure recurred on, comes
// back to the lead once (fleetd/hub/leads/incident_rules says which and when); it closes only with what the retry showed or with
// what still blocks it, never on a merge, a rollout or a reply alone (./workstreams.ts `closeOrder`).
//
// What the hub keeps in its process, and where it is here:
// - Its check every minute over every open incident. Here each open incident order has at most one `orders.incident`
//   job pending, its due time on the order's row (`incident_check_at`): armed at its step's deadline when one waits,
//   brought forward by its own news (a task of it ending or asking: `pokeIncident`), and while its work runs looked at
//   again INCIDENT_RECHECK_MS later, as the hub does, since an agent starting or a wait running out raises no news. A
//   job whose due time is no longer the row's ends at once, so arms from several instances leave one check. Closed or
//   stopped, its next check ends it. No other order is read.
// - The key it last woke the lead for, on the order's row (`incident_woken`): claimed in the transaction that raises the
//   wake, so two instances, a restart or a rolled-back release never wake it twice for one stall, and one that came due
//   while nothing ran wakes it at the next check.
//
// Until the fleetd package's contract has these fields (`TAKES_INCIDENTS`), the lead's calls can't carry them and no
// order is an incident; once it has them, they are kept from then on.
import type { Brief, Change, HumanRequest, Workstream } from "fleetd/contracts";
import { decodeLeadCall } from "fleetd/hub/api/decode";
import type { LineKind } from "fleetd/hub/api/lead_lines";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { BLOCKED_PREFIX } from "fleetd/hub/train/notes";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import type { Clock } from "fleetd/shared/clock";
import { addJob, numberOf, type Tx } from "../area.ts";
import { INCIDENT_STALL_MS, incidentStall, type IncidentMotion, type IncidentStall } from "fleetd/hub/leads/incident_rules";

export { INCIDENT_STALL_MS, type IncidentStall };

/** The contract's `Incident`, `IncidentRecovery` and Workstream fields, written here until the package has them. */
export type Incident = { report: string; retry: string };
export type IncidentRecovery = { at: string; recovered?: string; blocker?: string };
export type IncidentBrief = Brief & { incident?: Incident };
export type IncidentOrder = Omit<Workstream, "brief"> & { brief?: IncidentBrief; recurredAt?: string; recovery?: IncidentRecovery };

export const INCIDENT_JOB = "orders.incident";
/** The node hub's line kind, for a package whose LineKind doesn't list it yet. */
export const INCIDENT_LINE = "incident" as LineKind;
/** While an incident's work runs, how soon it is looked at again: the hub's INCIDENT_CHECK_MS. */
const INCIDENT_RECHECK_MS = 60_000;
/** The ability an instance lists when it keeps `brief.incident` on a brief edit and holds an incident's close to its proof. */
export const INCIDENTS = "incidents";

const decodes = (call: Record<string, unknown>): Record<string, unknown> | undefined => {
  try {
    return decodeLeadCall(call) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

/**
 * Whether the package's contract carries the incident fields to the lead's calls: `close` keeps `recovered`. Where
 * it doesn't, a close can't carry the proof, so none is asked for.
 */
export const TAKES_INCIDENTS = decodes({ op: "close", workstreamId: "W1", why: "probe", recovered: "probe" })?.recovered === "probe";

export const isIncident = (w: IncidentOrder) => w.state === "open" && w.brief?.incident !== undefined;

const ms = (at: string | null | undefined) => (at ? parseMs(at) : undefined) ?? undefined;
/** The train's send-back to its writer (the package's train/back.ts `isBack`, which brings the train's service with it). */
const isBack = (c: Change) => c.state === "needs_rebase" || c.state === "ci_failed" || (c.state === "reviewing" && c.lastError?.startsWith(BLOCKED_PREFIX) === true);

/**
 * The order's facts as the rule reads them (the hub's `incidentMotion`), by its order's indexes.
 * Only what the asker sees: the order's own agents, by its bot and its id, and what they wait for.
 */
export async function incidentMotion(tx: Tx, w: IncidentOrder, requests: readonly HumanRequest[], nowMs: number): Promise<IncidentMotion> {
  const r = w.projectRef;
  const now = isoMs(nowMs);
  const tasks = await tx<{ state: string; ended_at: string | null; created: string | null; queued_ms: string | null; watching: boolean }[]>`
    select t.state, t.ended_at, t.data->>'createdAt' as created, t.queued_ms,
      ('T' || t.n in (select task_id from ci_waits)
        or exists (select 1 from threads th where th.machine_id = t.data->'threadRef'->>'machineId' and th.thread_id = t.thread_id
          and th.data->>'watchingUntil' > ${now})) as watching
    from tasks t where t.machine_id = ${r.machineId} and t.project_id = ${r.projectId} and t.workstream_id = ${w.workstreamId} order by t.n`;
  const changes = (
    await tx<{ data: Change }[]>`
      select data from changes where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${w.workstreamId} order by n`
  ).map((row) => row.data);
  const ended = new Set<string>(TERMINAL_STATES);
  const live = changes.filter((c) => !ended.has(c.state));
  const back = live.filter(isBack);
  // Queued since its latest queueing: a later attempt is queued again when tasks.ts `goOn` stamped it, or (an older
  // release's goOn) when its last one ended.
  const queued = tasks.filter((t) => t.state === "queued").map((t) => Math.max(ms(t.created) ?? 0, ms(t.ended_at) ?? 0, Number(t.queued_ms ?? 0)));
  const running = tasks.some((t) => t.state === "running" || t.state === "idle" || (t.state === "done" && t.watching)) || live.some((c) => !isBack(c));
  // The latest agent to end, and whether it failed: a later success or a cancellation clears an earlier failure.
  const last = tasks.filter((t) => t.ended_at).sort((a, b) => (ms(a.ended_at) ?? 0) - (ms(b.ended_at) ?? 0)).at(-1);
  const merged = changes.filter((c) => c.state === "merged").map((c) => ms(c.updatedAt) ?? 0);
  const lastMovedMs = Math.max(ms(w.createdAt) ?? 0, ms(w.updatedAt) ?? 0, ...tasks.map((t) => ms(t.ended_at) ?? 0), ...changes.map((c) => ms(c.updatedAt) ?? 0));
  const recurredAtMs = ms(w.recurredAt);
  return {
    workstreamId: w.workstreamId,
    lastMovedMs,
    running,
    waiting: requests.some((q) => q.workstreamId === w.workstreamId),
    ...(recurredAtMs === undefined ? {} : { recurredAtMs }),
    ...(queued.length > 0 ? { queuedSinceMs: Math.min(...queued) } : {}),
    ...(last?.state === "failed" ? { failedAtMs: ms(last.ended_at) ?? lastMovedMs } : {}),
    ...(back.length > 0 ? { handedBackAtMs: Math.min(...back.map((c) => ms(c.updatedAt) ?? 0)) } : {}),
    ...(merged.length > 0 ? { mergedAtMs: Math.max(...merged) } : {}),
  };
}

/** The project's stalled incidents now, the longest waiting first: the lead state's lines for them (the hub's `incidentStalls`). */
export async function incidentStalls(tx: Tx, open: readonly IncidentOrder[], requests: readonly HumanRequest[], nowMs: number): Promise<IncidentStall[]> {
  const stalls: IncidentStall[] = [];
  for (const w of open.filter(isIncident)) {
    const s = incidentStall(await incidentMotion(tx, w, requests, nowMs), nowMs);
    if (s) stalls.push(s);
  }
  return stalls.sort((a, b) => a.sinceMs - b.sinceMs);
}

/** Records `key` as the stall the order's lead was woken for, unless it already was: whether this call claimed it. */
export async function claimWake(tx: Tx, workstreamId: string, key: string): Promise<boolean> {
  const rows = await tx`update workstreams set incident_woken = ${key}
    where n = ${numberOf("W", workstreamId) ?? 0} and state = 'open' and incident_woken is distinct from ${key} returning n`;
  return rows.length > 0;
}

/**
 * The order's next check at `atMs`, unless one is pending sooner: one pending job per order, whoever arms it. Run where
 * the order's row may be locked (its brief, its check); news of it from elsewhere pokes it instead (`pokeIncident`).
 */
export async function armIncident(tx: Tx, clock: Clock, workstreamId: string, atMs: number): Promise<void> {
  const nowMs = clock.now();
  const at = Math.max(Math.trunc(atMs), nowMs);
  // A pending check due later, or one overdue (its job is late, or went with a rollback), gives way to this one.
  const rows = await tx`update workstreams set incident_check_at = ${at}
    where n = ${numberOf("W", workstreamId) ?? 0} and state = 'open'
      and (incident_check_at is null or incident_check_at <= ${nowMs} or incident_check_at > ${at}) returning n`;
  if (rows.length > 0) await addJob(tx, INCIDENT_JOB, { workstreamId, at }, (at - nowMs) / 1000);
}

/**
 * News of an order (a task of it ended or asks): an open incident's check now, in a job of its own, so the raiser's
 * transaction never locks the order's row. Any other order costs one read by its key.
 */
export async function pokeIncident(tx: Tx, workstreamId: string): Promise<void> {
  const n = numberOf("W", workstreamId);
  if (n === undefined) return;
  const [row] = await tx<{ incident: boolean }[]>`
    select state = 'open' and data->'brief'->'incident' is not null as incident from workstreams where n = ${n}`;
  if (row?.incident) await addJob(tx, INCIDENT_JOB, { workstreamId });
}

/** The order with the job's check, locked: undefined when another check is due instead, or none is any longer. */
export async function dueCheck(tx: Tx, workstreamId: string, at: number | undefined): Promise<{ w: IncidentOrder; woken?: string } | undefined> {
  const n = numberOf("W", workstreamId);
  if (n === undefined) return undefined;
  const [row] = await tx<{ data: IncidentOrder; check_at: string | null; woken: string | null }[]>`
    select data, incident_check_at as check_at, incident_woken as woken from workstreams where n = ${n} for update`;
  if (!row) return undefined;
  // A scheduled check that isn't the row's was put off or superseded; a poke always looks, and leaves the schedule be.
  if (at !== undefined) {
    if (row.check_at === null || Number(row.check_at) !== at) return undefined;
    await tx`update workstreams set incident_check_at = null where n = ${n}`;
  }
  return { w: row.data, ...(row.woken === null ? {} : { woken: row.woken }) };
}

/** When the order is next looked at: its waiting step's deadline, or INCIDENT_RECHECK_MS while nothing of it waits. */
export function nextCheckMs(m: IncidentMotion, nowMs: number): number {
  // The rule at the end of time names the step that waits now and since when, recurrence aside.
  const waits = incidentStall({ ...m, recurredAtMs: undefined }, Number.MAX_SAFE_INTEGER);
  const due = waits ? waits.sinceMs + INCIDENT_STALL_MS : undefined;
  return due !== undefined && due > nowMs ? due : nowMs + INCIDENT_RECHECK_MS;
}

/** `close`'s proof: exactly one of `recovered` and `blocker`, trimmed; the refusal's words otherwise. */
export function proofOf(proof: { recovered?: string; blocker?: string }): { recovered: string } | { blocker: string } | undefined {
  const recovered = proof.recovered?.trim() || undefined;
  const blocker = proof.blocker?.trim() || undefined;
  if ((recovered === undefined) === (blocker === undefined)) return undefined;
  return recovered !== undefined ? { recovered } : { blocker: blocker as string };
}

