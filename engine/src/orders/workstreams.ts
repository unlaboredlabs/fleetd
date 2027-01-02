// An order's life (the hub's leads/records.ts and leads/workstreams.ts, and the stop in chat/stop.ts): opened once
// per clientRequestId, briefed, its brief edited, closed or stopped. The hub keeps a request to one order by its one
// write transaction, which looks for the clientRequestId and inserts in turn; here two instances can do that at
// once, so the insert stands on the table's unique key (project, clientRequestId): the second waits for the first to
// commit, finds its row and answers with it, and the number it would have taken is given back.
//
// These are what the lead's calls (`brief`, `close`), a person's stop, the train's fixes and automations run, each
// inside its caller's transaction. A project that asked for the order hears what becomes of it in the same
// transaction (asks.ts `askerNews`). Stopping a closed order's agents is the tasks area's, after the close commits.
import type { Brief, ModelChip, ProjectRef, UserStep, Workstream, WorkstreamState } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { briefSteps } from "fleetd/hub/leads/steps_text";
import { isClosed, titleOf, type WorkstreamFilter } from "fleetd/hub/leads/stored";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { append, numberOf, projectExists, type Tx } from "../area.ts";
import { orderSender, requireOrderAccount } from "../leads/requester.ts";
import { finishDraft } from "./draft_delivery.ts";
import { askerNews, linkAsk } from "./asks.ts";
import { checklistReminder } from "./checklist.ts";
import {
  armIncident,
  claimWake,
  INCIDENT_STALL_MS,
  incidentMotion,
  type IncidentBrief,
  type IncidentOrder,
  type IncidentRecovery,
  proofOf,
  TAKES_INCIDENTS,
} from "./incident.ts";
import { incidentStall } from "fleetd/hub/leads/incident_rules";
import { SOURCES, type Sources } from "./sources.ts";

/** An order opened: its words, where they came from and who sent them ("human", a keyId, "lead:<m>/<p>", "automation:<id>"). */
export type IntakeInput = {
  projectRef: ProjectRef;
  text: string;
  clientRequestId: string;
  channel: Workstream["source"]["channel"];
  by: string;
  /** Only the verified origin of the lead call, never a field from the call itself. */
  startedBy?: Workstream["startedBy"];
  requestedBy?: string;
  requestedAt?: string;
  chips?: ModelChip[];
  automationRevision?: string;
  /** A new mail started it, or work a mail started opened it: nothing goes out from it (../leads/requester.ts `fromMail`). */
  fromMail?: true;
};

/** Run inside the transaction that ends an order (done or stopped); another area registers it once, at load. */
export type OrderEnded = (tx: Tx, r: ProjectRef, workstreamId: string, clock: Clock) => Promise<void>;
const ENDED: OrderEnded[] = [];
/** The same code in every instance: what it holds is which functions to run, never state. */
export const onOrderEnded = (fn: OrderEnded): void => {
  ENDED.push(fn);
};

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

export const noProject = (r: ProjectRef) =>
  new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, `Call project_get with machineId ${r.machineId} and no projectId.`);

export async function workstreamGet(tx: Tx, id: string, lock = false): Promise<Workstream | undefined> {
  const n = numberOf("W", id);
  if (n === undefined) return undefined;
  const [row] = await (lock ? tx<{ data: Workstream }[]>`select data from workstreams where n = ${n} for update` : tx<{ data: Workstream }[]>`select data from workstreams where n = ${n}`);
  return row?.data;
}

export async function orderAssignment(tx: Tx, id: string, lock = false) {
  const n = numberOf("W", id);
  if (n === undefined) return;
  const [row] = await tx<{ data: Workstream; chips: ModelChip[] | null }[]>`
    select data, model_chips::jsonb as chips from workstreams where n = ${n} ${lock ? tx`for update` : tx``}`;
  return row;
}

export async function bindChips(tx: Tx, id: string, chips: ModelChip[]) {
  await tx`update workstreams set model_chips = ${JSON.stringify(chips)} where n = ${numberOf("W", id)}`;
}

/**
 * Every user step of the order, hidden ones too, for its check on screens alone (the hub's leads/steps.ts `proofSteps`):
 * null while its bot doesn't check changes on screens, or it has none. Never into an agent's brief, a PR or a commit.
 */
export async function proofSteps(tx: Tx, workstreamId: string, sources: Sources = SOURCES): Promise<UserStep[] | null> {
  const w = await workstreamGet(tx, workstreamId);
  const steps = w?.brief?.steps;
  if (!w || !steps || steps.length === 0 || !(await sources.proofOn(tx, w.projectRef))) return null;
  return steps.map((s) => ({ ...s }));
}

/** When the project's newest order was made (its createdAt), by the project's index. */
export async function lastOrderAt(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const [row] = await tx<{ at: string | null }[]>`select data ->> 'createdAt' as at from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId} order by n desc limit 1`;
  return row?.at ?? undefined;
}

/** Newest first. Only what the asker sees: orders are of the bots of whoever lists them. */
export async function workstreamsList(tx: Tx, filter: WorkstreamFilter): Promise<Workstream[]> {
  const r = filter.projectRef;
  // Only the filters given, each a plain `=`: a `($1 is null or column = $1)` reads no index once Postgres plans the
  // statement for any value (its generic plan after a few runs), and the board would read a team's every order.
  const rows = await tx<{ data: Workstream }[]>`
    select data from workstreams where true
      ${r === undefined ? tx`` : tx`and machine_id = ${r.machineId} and project_id = ${r.projectId}`}
      ${filter.state === undefined ? tx`` : tx`and state = ${filter.state}`}
    order by n desc limit ${filter.limit}`;
  return rows.map((row) => row.data);
}

async function put(tx: Tx, w: Workstream): Promise<void> {
  await tx`update workstreams set state = ${w.state}, data = ${w}::jsonb where n = ${numberOf("W", w.workstreamId) ?? 0}`;
}

/** The order's event, and what it means to a project that asked for the order: its lead is woken with it. */
async function event(tx: Tx, clock: Clock, sources: Sources, w: Workstream, type: string, summary: string, data: Record<string, unknown>): Promise<void> {
  const told = { type, machineId: w.projectRef.machineId, projectId: w.projectRef.projectId, data };
  await append(tx, clock, { at: w.updatedAt, ...told, type: type as never, summary });
  await askerNews(tx, clock, told, sources);
}

/**
 * Opens an order as a draft (open, no brief) and wakes its project's lead with it, once per clientRequestId in its
 * project: the same request again, from any instance and at any time, answers with the first. What the train's
 * fixes and automations open (the hub's `intake(hub).intake`).
 */
export const intake = (tx: Tx, clock: Clock, input: IntakeInput, asked?: string, sources: Sources = SOURCES) => create(tx, clock, input, true, asked, sources);

/** The same draft without the wake: a lead's `brief_create` opens it (`asked`: the ask `N12` it is for). */
export const open = (tx: Tx, clock: Clock, input: IntakeInput, asked?: string, sources: Sources = SOURCES) => create(tx, clock, input, false, asked, sources);

async function create(tx: Tx, clock: Clock, input: IntakeInput, wake: boolean, asked: string | undefined, sources: Sources): Promise<{ workstreamId: string; created: boolean }> {
  const r = input.projectRef;
  if (!(await projectExists(tx, r))) throw noProject(r);
  const existing = async () => {
    const [row] = await tx<{ data: Workstream }[]>`
      select data from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId} and client_request_id = ${input.clientRequestId}`;
    return row?.data;
  };
  const first = await existing();
  if (first) return { workstreamId: first.workstreamId, created: false };
  // The number comes from the team's counter in the insert; a request another transaction is opening makes this
  // insert wait for it, and then do nothing. Rolled back to here, the counter is as it was.
  await tx`savepoint intake`;
  const [row] = await tx<{ n: string }[]>`
    insert into workstreams (machine_id, project_id, client_request_id, automation_revision, from_mail, state, data) values (${r.machineId}, ${r.projectId}, ${input.clientRequestId}, ${input.automationRevision ?? null}, ${input.fromMail === true}, 'open', '{}'::jsonb)
    on conflict (team_id, machine_id, project_id, client_request_id) do nothing returning n`;
  if (!row) {
    await tx`rollback to savepoint intake`;
    const won = await existing();
    if (!won) throw new Error(`order ${input.clientRequestId} is neither new nor found`);
    return { workstreamId: won.workstreamId, created: false };
  }
  await tx`release savepoint intake`;
  const at = isoMs(clock.now());
  const w: Workstream = {
    workstreamId: `W${row.n}`,
    projectRef: r,
    title: titleOf(input.text),
    source: { text: input.text, channel: input.channel, by: input.by, at },
    state: "open",
    createdAt: at,
    updatedAt: at,
  };
  // Keep the historical metric separate from the principal used to select accounts.
  if (input.startedBy) w.startedBy = input.startedBy;
  if (input.fromMail) w.fromMail = true;
  if (input.channel === "lead") {
    const askedAt = input.requestedAt && parseMs(input.requestedAt);
    const [atMs, basis] = typeof askedAt === "number" ? [askedAt, "chat"] : [clock.now(), "opened"];
    await tx`update workstreams set requested_ms = ${atMs}, requested_basis = ${basis},
      model_chips = ${input.chips?.length ? JSON.stringify(input.chips) : null} where n = ${row.n}`;
  }
  await put(tx, w);
  const id = w.workstreamId;
  if (asked !== undefined) await linkAsk(tx, asked, r, id);
  await event(tx, clock, sources, w, "workstream.created", `New intent ${id}: ${w.title}`, { workstreamId: id, asked, requestedBy: input.requestedBy });
  if (wake) await sources.wakeLead(tx, clock, r, { kind: "intent", workstreamId: id, text: input.text });
  return { workstreamId: id, created: true };
}

/** The order of the lead of `caller`'s project, locked until commit, or the refusal that says why. */
async function own(tx: Tx, caller: ProjectRef, id: string): Promise<Workstream> {
  const w = await workstreamGet(tx, id, true);
  if (!w) throw new ToolError("not_found", `There is no workstream ${id}.`, "Use a workstream id from the digest at the top of your last wake.");
  if (!sameProject(w.projectRef, caller)) throw new ToolError("forbidden", `${id} belongs to another bot.`, "Use a workstream id from your own digest.");
  return w;
}

/** A brief as one string with its fields in one order: a stored one comes back from jsonb with its keys reordered. */
const briefKey = (b: IncidentBrief) =>
  JSON.stringify([b.goal, b.why, b.pointers, b.constraints, b.doneWhen, b.steps?.map((s) => [s.text, s.hidden === true]), b.incident && [b.incident.report, b.incident.retry]]);

/** The brief to store, as to its incident: one a brief edit leaves out stays (a lead on an older contract). */
const withIncident = (stored: IncidentBrief | undefined, given: IncidentBrief): IncidentBrief =>
  given.incident === undefined && stored?.incident ? { ...given, incident: stored.incident } : given;

/**
 * The lead's `brief` on an order of its project: sets a draft's brief, which starts it, or edits it. `folded` is an
 * ask the lead folds into it.
 */
export async function brief(
  tx: Tx,
  clock: Clock,
  caller: ProjectRef,
  workstreamId: string,
  given: IncidentBrief,
  folded?: string,
  sources: Sources = SOURCES,
  lead?: LeadCaller,
  recurred = false,
): Promise<{ workstreamId: string; state: WorkstreamState; next: string }> {
  const w: IncidentOrder = await own(tx, caller, workstreamId);
  const id = w.workstreamId;
  if (isClosed(w.state)) {
    if (recurred) throw new ToolError("invalid", `${id} is ${w.state}.`, "Open a new order with `brief`, with brief.incident, for the failure that came back.");
    throw new ToolError("invalid", `${id} is ${w.state}; its brief can no longer change.`);
  }
  if (lead) await requireOrderAccount(tx, w as Workstream, await orderSender(tx, lead));
  if (recurred && w.brief?.incident === undefined) {
    throw new ToolError("invalid", `${id} is no incident order.`, "Set brief.incident (the report and the retry that proves recovery) to make it one; recurred is for an incident's repeat.");
  }
  // Steps only while the bot checks changes on screens: off, they are dropped, and the lead hears so.
  const { brief: set, dropped } = briefSteps(withIncident(w.brief, given) as Brief, await sources.proofOn(tx, w.projectRef)) as { brief: IncidentBrief; dropped: boolean };
  const running = `${dropped ? "Steps dropped: this bot doesn't check changes on screens. " : ""}Spawn its agents with \`spawn_agent\` for ${id}.`;
  // An incident from now on: looked at once its first step could have stalled (./incident.ts).
  if (set.incident !== undefined && w.brief?.incident === undefined) await armIncident(tx, clock, id, clock.now() + INCIDENT_STALL_MS);
  if (folded !== undefined) {
    await linkAsk(tx, folded, w.projectRef, id);
    await event(tx, clock, sources, { ...w, updatedAt: isoMs(clock.now()) }, "workstream.state", `${id} takes ask ${folded}`, { workstreamId: id, state: w.state, asked: folded });
  }
  if (recurred) return { workstreamId: id, state: w.state, next: await recur(tx, clock, sources, w, set, running) };
  if (w.brief !== undefined && briefKey(w.brief) === briefKey(set)) return { workstreamId: id, state: w.state, next: `Unchanged. ${running}` };
  const starts = w.brief === undefined;
  const next = { ...w, brief: set, updatedAt: isoMs(clock.now()) } as Workstream;
  await put(tx, next);
  if (starts) {
    await event(tx, clock, sources, next, "workstream.running", `${id} is running: ${w.title}`, { workstreamId: id });
    return { workstreamId: id, state: w.state, next: `Brief set. ${running}` };
  }
  await event(tx, clock, sources, next, "workstream.state", `${id} brief edited`, { workstreamId: id, state: w.state, briefEdited: true });
  return { workstreamId: id, state: w.state, next: `Brief edited. ${running}` };
}

/**
 * `brief` with `recurred`: the lead judged a new report the same failure as the open incident `w` (the hub's `recur`).
 * Stamped on the order without counting as progress (its stall clock goes on), its brief edited as given, and the answer
 * names its step stalled now, whose wake it claims: the lead hears it here, not again.
 */
async function recur(tx: Tx, clock: Clock, sources: Sources, w: IncidentOrder, set: IncidentBrief, running: string): Promise<string> {
  const id = w.workstreamId;
  const atMs = clock.now();
  const at = isoMs(atMs);
  const edited = w.brief === undefined || briefKey(w.brief) !== briefKey(set);
  const now: IncidentOrder = { ...w, brief: set, recurredAt: at, ...(edited ? { updatedAt: at } : {}) };
  await put(tx, now as Workstream);
  await event(tx, clock, sources, { ...(now as Workstream), updatedAt: at }, "workstream.state", `${id}: the same failure was reported again`, { workstreamId: id, state: now.state });
  const motion = await incidentMotion(tx, now, await sources.openRequests(tx, 200, now.projectRef), atMs);
  const stall = incidentStall(motion, atMs);
  if (stall) await claimWake(tx, id, stall.key);
  // Looked at again once what it waits on could stall (./incident.ts).
  await armIncident(tx, clock, id, atMs + INCIDENT_STALL_MS);
  // An explicit wait (a person's answer or approval) is what it waits on: no step of it stalled, and nothing to start.
  if (!stall && motion.waiting) {
    return `Recorded the recurrence on ${id}; no new order. ${id} waits on a person's answer or approval: tell them the failure recurred if it changes what they decide, and start nothing of it until they answer. ${edited ? "Brief edited." : "Unchanged."}`;
  }
  const step = stall ? stall.line : `${id}: its work is moving; tell its running agents the failure recurred, and keep its retry as the proof.`;
  return `Recorded the recurrence on ${id}; no new order. ${step} ${edited ? "Brief edited." : "Unchanged."} ${running}`;
}

/**
 * The order's secret and sign-in forms still open: closing it would lose what the person is typing (an order's variable
 * is refused once it closed, an agent's sign-in form goes with its browser). Only its lead's `close` waits for them, as
 * only the lead can take one back: the train's own close (../train/label.ts) and a person's stop never wait.
 */
async function openForms(tx: Tx, w: Workstream, sources: Sources): Promise<string[]> {
  const open = await sources.openRequests(tx, 1_000_000, w.projectRef);
  return open.filter((r) => r.kind === "secret" && r.workstreamId === w.workstreamId).map((r) => `${r.requestId} (${r.secureInput?.label ?? r.secret?.key})`);
}

/**
 * The lead's `close`: the order is done, with why. Refused while a PR of it is still in the train, or a secret form of
 * it is open in front of the person (`openForms`). Its agents still at it are the tasks area's to stop, after this
 * commits; its ended ones go on no more, and `waited` names those whose waits went.
 */
export async function closeOrder(
  tx: Tx,
  clock: Clock,
  caller: ProjectRef,
  workstreamId: string,
  why: string,
  by: string,
  sources: Sources = SOURCES,
  given: { recovered?: string; blocker?: string } = {},
  takesProof = TAKES_INCIDENTS,
): Promise<{ workstreamId: string; state: WorkstreamState; next: string; waited: string[] }> {
  const w: IncidentOrder = await own(tx, caller, workstreamId);
  const id = w.workstreamId;
  if (isClosed(w.state)) throw new ToolError("invalid", `${id} is already ${w.state}.`, "Open a new workstream if there is more to do.");
  // An incident closes on what its retry showed, or on what still blocks it: never a merge, a deploy or a reply alone.
  // Under a contract that can't carry either it closes with no recovery recorded.
  const incident = w.brief?.incident;
  const proof = incident !== undefined && takesProof ? proofOf(given) : undefined;
  if (incident !== undefined && takesProof && !proof) {
    throw new ToolError(
      "invalid",
      `${id} is an urgent incident: close it with recovered or blocker, one of them.`,
      `recovered: what "${incident.retry}" showed once retried after the fix. A merge, a deploy or an agent's reply isn't recovery: until the retry runs, keep it open or close with blocker saying what stops it.`,
    );
  }
  const left = await sources.unlanded(tx, caller, id);
  if (left.length > 0) {
    throw new ToolError("invalid", `${id} still has PRs in the train: ${left.join(", ")}.`, "Close it once they merge. To drop one, close the PR on GitHub and the train lets it go.");
  }
  const forms = by.startsWith("lead:") ? await openForms(tx, w, sources) : [];
  if (forms.length > 0) {
    throw new ToolError(
      "invalid",
      `${id} still has a secret form open in front of the person: ${forms.join(", ")}.`,
      "Close it once they fill it in or skip it. If it is no longer needed, take it back with request_withdraw, then close.",
    );
  }
  const at = isoMs(clock.now());
  const recovery: IncidentRecovery | undefined = proof && { at, ...proof };
  const done = { ...w, state: "done", updatedAt: at, ...(recovery ? { recovery } : {}) } as Workstream;
  await put(tx, done);
  await event(tx, clock, sources, done, "workstream.done", `${id} is done: ${why}`, { workstreamId: id, reason: why, by, ...(recovery ? { recovery } : {}) });
  for (const fn of ENDED) await fn(tx, w.projectRef, id, clock);
  // Its ended agents go on no more either (no wait_ci, no Monitor): its variables, its GitHub token among them, go with it.
  const waited = await sources.endFor(tx, w.projectRef, id);
  let next = "Closed.";
  if (recovery?.recovered) next += ` Tell the person what worked: ${recovery.recovered}`;
  if (recovery?.blocker) next += ` Tell the person it is not recovered, and what still blocks it: ${recovery.blocker}`;
  if (incident !== undefined && !recovery) next += " Its recovery isn't recorded: this release's contract can't carry it. Tell the person what its retry showed, or what still blocks it.";
  const reminder = await checklistReminder(tx, w.projectRef, id, clock, by);
  if (reminder) next += `\n${reminder}`;
  return { workstreamId: id, state: "done", next, waited };
}

/**
 * Stops an open order (a person's stop, or its project gone): stopped, with the headline the app shows. Undefined
 * when it was no longer open. Cancelling its tasks and taking its PRs off the train is the caller's.
 */
export async function stopOrder(tx: Tx, clock: Clock, workstreamId: string, why: string, headline: string, by?: string, sources: Sources = SOURCES): Promise<Workstream | undefined> {
  const w = await workstreamGet(tx, workstreamId, true);
  if (!w || w.state !== "open") return undefined;
  const at = isoMs(clock.now());
  const stopped: Workstream = { ...w, state: "stopped", headline, headlineAt: at, updatedAt: at };
  await put(tx, stopped);
  if (!w.brief) await finishDraft(tx, workstreamId, "stopped");
  await event(tx, clock, sources, stopped, "workstream.state", `${w.workstreamId} is stopped: ${why}`, { workstreamId: w.workstreamId, state: "stopped", reason: why, ...(by === undefined ? {} : { by }) });
  for (const fn of ENDED) await fn(tx, w.projectRef, w.workstreamId, clock);
  await sources.endFor(tx, w.projectRef, w.workstreamId);
  return stopped;
}
