// A session's tool prompt as an approval (the hub's approvals/permissions.ts, run as it is from the package): a
// `thread.waiting` carrying `data.permission` is decided by the hub's own order of checks (the policy, the lead's
// confirm step and bridge, automation confirm, the site gate, the project's approval mode) and either answered on
// its node or filed as a card in the project's chat; the person's answer goes back to the session; a prompt that goes
// away closes its request.
//
// What the hub does in its process, and what does here:
// - One follower of thread events for the whole hub. Here chat's follower (./follow.ts) queues `chat.prompt` for a
//   thread whose event may change a prompt's request, and the job brings the thread's requests in line with what its
//   row says it waits on now: the event the hub would act on is made from the row, so a job that runs late, or once
//   for several events, still acts on the latest. One thread's jobs take turns under the lease `prompt:<thread>`.
// - SQLite's store, called synchronously in the middle of the decision. Here the hub's code is handed a `Relay`: the
//   thread's requests read before, the writes it asks for kept and made in one transaction after, each under its
//   row's lock and state as chat's `change` makes every change, so one that lost to another (a person's answer at
//   the same moment) is logged and passed over, as the hub's `quietly` does.
// - The node's answer, sent in the follower or the answer's own call. Here both jobs hold no transaction (an outside
//   job): the hooks read and write in short ones of their own, and the answer goes to the machine through whichever
//   instance holds its link (the tasks area's executor). `chat.prompt_answer` delivers a person's answer, a
//   withdrawal or a closed project's refusal; a try that runs again after its instance died sends nothing when the
//   thread no longer waits on that prompt, so a session hears one answer.
import type { HubEvent, HumanRequest, ProjectRef, RequestState } from "fleetd/contracts";
import { requestOutcome, wakeLine } from "fleetd/hub/approvals/outcome";
import { AUTOMATION_CONFIRM_TOOL } from "fleetd/hub/approvals/names";
import { answerPrompt, checksDone, isDirectProposal, onThreadEvent, refusePrompt } from "fleetd/hub/approvals/permissions";
import type { ApprovalEvents, PromptApprovals } from "fleetd/hub/approvals/ports";
import { canonical, type NewRequest, nOf, projectKey, type RequestFilter, settled } from "fleetd/hub/approvals/request";
import { EVIDENCE_MAX } from "fleetd/hub/approvals/rules";
import { clip } from "fleetd/hub/approvals/text";
import { isoMs } from "fleetd/hub/store/time";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import type { Clock } from "fleetd/shared/clock";
import { acquireLease, addJob, byBot, type Job, releaseLease, type Tx, viewing } from "../area.ts";
import { failure } from "../log.ts";
import { PROJECT_PROPOSE_TOOL, PROPOSAL_JOB } from "../projects/proposal.ts";
import { type Tracked, tracked } from "../tasks/executor/store.ts";
import { leadAt, mailPrompt } from "../leads/mail_turn.ts";
import { bindLinkedInputs, bindMail } from "../leads/requester.ts";
import { botOfThread, threadMachine } from "../leads/runs_on.ts";
import { hooks, hub, type LeadAt, nodes, type Outside } from "./prompt_hooks.ts";
import { type Ports, ports } from "./ports.ts";
import { change, create, get, PROMPT_ANSWER_JOB } from "./requests.ts";

export const PROMPT_JOB = "chat.prompt";
/** How long one thread's job holds its turn: longer than its waits on a machine (a proposal's check, a checker's session, an answer). */
const TURN_SECONDS = 300;
/** A thread's job that finds another's turn under way comes back this much later. */
const AGAIN_SECONDS = 1;

type Thread = { machineId: string; projectId: string; threadId: string };
const lease = (t: { machineId: string; threadId: string }) => `prompt:${t.machineId}/${t.threadId}`;

/** The hub's follower is the only one that reads the event log here: the relay never waits on it. */
const NO_EVENTS: ApprovalEvents = {
  append: () => undefined,
  head: () => 0,
  wait: () => Promise.reject(new Error("chat follows the thread events itself")),
};

/**
 * The hub's approvals, as permissions.ts reaches them, over what was read of one thread's requests: what it changes
 * or opens is kept, and written by `flush`.
 */
class Relay implements PromptApprovals {
  readonly deps: PromptApprovals["deps"];
  readonly checking = new Set<string>();
  readonly idle = new Set<() => void>();
  private readonly writes: { what: string; write: (tx: Tx) => Promise<unknown> }[] = [];

  constructor(
    private readonly run: Outside,
    private readonly known: Map<string, HumanRequest>,
    at?: LeadAt,
  ) {
    this.deps = { hooks: hooks(run, at), hub: hub(run, at), nodes: nodes(run), clock: run.clock, events: NO_EVENTS };
  }

  now(): string {
    return isoMs(this.run.clock.now());
  }

  listQuiet(filter: Omit<RequestFilter, "limit">): HumanRequest[] {
    const key = filter.projectRef ? projectKey(filter.projectRef) : undefined;
    return [...this.known.values()]
      .filter((r) => (key === undefined || projectKey(r.projectRef) === key) && (!filter.states || filter.states.includes(r.state)) && (!filter.kind || r.kind === filter.kind))
      .sort((x, y) => (nOf(y.requestId) ?? 0) - (nOf(x.requestId) ?? 0));
  }

  create(add: NewRequest): HumanRequest {
    const { at, atMs: _, ...request } = add;
    const { clock, service } = this.run;
    this.writes.push({ what: "request", write: (tx) => create(tx, clock, ports(service), request) });
    return canonical({ ...request, requestId: "Q0", state: "open", createdAt: at } as HumanRequest);
  }

  changeFrom(id: string, from: RequestState, f: (r: HumanRequest) => void): HumanRequest {
    return this.change(id, from, f);
  }

  reopen(id: string, why: string): HumanRequest {
    const evidence = clip(why, EVIDENCE_MAX);
    return this.change(id, "approved", (r) => {
      r.state = "open";
      r.evidence = evidence;
      delete r.answeredAt;
      delete r.answeredBy;
      delete r.answeredByPerson;
    });
  }

  note(id: string, evidence: string): HumanRequest {
    const text = clip(evidence, EVIDENCE_MAX);
    return this.change(id, undefined, (r) => {
      r.evidence = text;
    });
  }

  quietly<T>(f: () => T): T | undefined {
    try {
      return f();
    } catch (error) {
      if (!(error instanceof ToolError)) console.warn(`approvals: ${failure(error)}`);
      return undefined;
    }
  }

  /** The change on what was read, and kept to make under the request's lock, while it is still `from`. */
  private change(id: string, from: RequestState | undefined, f: (r: HumanRequest) => void): HumanRequest {
    const was = this.known.get(id);
    if (!was) throw new ToolError("not_found", `No request ${id}.`);
    if (from !== undefined && was.state !== from) throw new ToolError("invalid", `${settled(id, was.state)}.`);
    const next = structuredClone(was);
    f(next);
    const saved = canonical(next);
    this.known.set(id, saved);
    const { clock, service } = this.run;
    this.writes.push({ what: `change of ${id}`, write: (tx) => change(tx, clock, ports(service), id, from, f) });
    return saved;
  }

  /** Writes what was kept, in one transaction: one that can't be made is logged and passed over. */
  async flush(): Promise<void> {
    if (this.writes.length === 0) return;
    const { service, team } = this.run;
    await service.db.transaction(team, async (tx) => {
      for (const { what, write } of this.writes) {
        await tx`savepoint prompt_write`;
        try {
          await write(tx);
          await tx`release savepoint prompt_write`;
        } catch (error) {
          await tx`rollback to savepoint prompt_write`;
          if (!(error instanceof ToolError && error.code === "invalid")) console.warn(`approvals: a tool prompt's ${what} was not written: ${failure(error)}`);
        }
      }
    });
  }
}

/** Include answered proposals so a runner asking again after an interrupted delivery gets the same answer. */
async function requestsOf(tx: Tx, project: ProjectRef, threadId: string): Promise<Map<string, HumanRequest>> {
  const rows = await tx<{ data: HumanRequest }[]>`select data from requests
    where project_key = ${projectKey(project)} and kind = 'approval' and data ? 'permission' and lead_handoff = 0
      and ((state = 'open' and data #>> '{permission,threadId}' = ${threadId})
        or (state = 'approved' and data #>> '{permission,checker,verdict}' = 'block')
        or (state in ('approved','ran','failed') and data #>> '{permission,threadId}' = ${threadId}
            and data #>> '{permission,toolName}' = ${PROJECT_PROPOSE_TOOL}))
    order by n desc limit 500`;
  return new Map(rows.map(({ data }) => [data.requestId, canonical(data)]));
}

/** Whether the thread has an open tool prompt's request, filed under the bot it is the lead of. */
async function hasOpen(tx: Tx, t: Thread): Promise<boolean> {
  const bot = await botOfThread(tx, t.machineId, t.projectId, t.threadId);
  const rows = await tx`select 1 from requests where project_key = ${projectKey(bot)} and state = 'open' and kind = 'approval'
    and data #>> '{permission,threadId}' = ${t.threadId} limit 1`;
  return rows.length > 0;
}

/**
 * Chat's follower, on a thread event: a prompt asked, or a thread with an open prompt's request moved on, queues the
 * thread's job, unless one that hasn't started is queued already (it reads the thread when it starts).
 */
export async function promptEvent(tx: Tx, event: Omit<HubEvent, "seq">): Promise<void> {
  const { machineId, projectId, threadId } = event;
  if (machineId === undefined || projectId === undefined || threadId === undefined) return;
  const t = { machineId, projectId, threadId };
  // A `thread.waiting` whose `data` was trimmed to `{"truncated": true}` still queues `chat.prompt`, which reads
  // `threads.tracked.pending` directly from Postgres (`eventOf`).
  const asks = event.type === "thread.waiting" || (event.data as { permission?: unknown } | undefined)?.permission !== undefined;
  if (!asks && !(await hasOpen(tx, t))) return;
  const [queued] = await tx`select 1 from jobs where kind = ${PROMPT_JOB} and attempts = 0
    and data ->> 'machineId' = ${machineId} and data ->> 'threadId' = ${threadId} limit 1`;
  if (!queued) await addJob(tx, PROMPT_JOB, t);
}

/** Outcome of reconciling an orphaned waiting lead's prompt: covered by active/open work, re-queued once, or exhausted. */
export type ReconcileResult = "covered" | "requeued" | "exhausted";

/**
 * Whether active prompt handling already covers `(t, requestId)`: an active `prompt:` turn lease (e.g. checker or
 * answer delivery), a freshly queued `chat.prompt`, an open non-blocked approval card, or a queued/running
 * `chat.prompt_answer` / `projects.proposal` job.
 */
export async function promptCovered(tx: Tx, t: { machineId: string; threadId: string }, requestId: string): Promise<boolean> {
  const [busy] = await tx`select 1 from leases where name = ${lease(t)} and expires_at >= now() limit 1`;
  if (busy) return true;
  const [queued] = await tx`select 1 from jobs where kind = ${PROMPT_JOB} and attempts = 0
    and data ->> 'machineId' = ${t.machineId} and data ->> 'threadId' = ${t.threadId} limit 1`;
  if (queued) return true;
  if (requestId !== "") {
    const [open] = await tx`select 1 from requests
      where kind = 'approval' and state = 'open'
        and data #>> '{permission,threadId}' = ${t.threadId}
        and data #>> '{permission,requestId}' = ${requestId}
        and coalesce(data #>> '{permission,checker,verdict}', '') <> 'block'
      limit 1`;
    if (open) return true;
    const [answering] = await tx`select 1 from jobs j
      join requests q on q.data ->> 'requestId' = j.data ->> 'requestId'
      where j.kind in (${PROMPT_ANSWER_JOB}, ${PROPOSAL_JOB}) and q.kind = 'approval'
        and q.data #>> '{permission,threadId}' = ${t.threadId}
        and q.data #>> '{permission,requestId}' = ${requestId}
      limit 1`;
    if (answering) return true;
  }
  return false;
}

/**
 * Re-queues `chat.prompt` once for an orphaned waiting lead prompt `(t, runId, requestId)` when nothing already covers
 * it and no settled approval request already exists for that prompt. Deduped across instances via `leases`.
 */
export async function reconcilePrompt(tx: Tx, t: Thread, runId: string, requestId: string, holdSeconds: number): Promise<ReconcileResult> {
  if (await promptCovered(tx, t, requestId)) return "covered";
  // A prompt whose approval card was already settled must never re-queue a second card.
  if (requestId !== "") {
    const [settled] = await tx`select 1 from requests
      where kind = 'approval' and state <> 'open'
        and data #>> '{permission,threadId}' = ${t.threadId}
        and data #>> '{permission,requestId}' = ${requestId}
      limit 1`;
    if (settled) return "exhausted";
  }
  // One row per thread: retries a new `(runId, requestId)` once across all instances and suppresses repeats until expiry.
  const retryKey = `watchdog.prompt_retry:${t.machineId}/${t.threadId}`;
  const attempt = JSON.stringify([runId, requestId]);
  const claimed = await tx`
    insert into leases (name, holder, expires_at) values (${retryKey}, ${attempt}, now() + make_interval(secs => ${holdSeconds}))
    on conflict (team_id, name) do update set holder = excluded.holder, expires_at = excluded.expires_at
      where leases.holder <> excluded.holder or leases.expires_at < now()
    returning name`;
  if (claimed.length === 0) return "exhausted";
  await addJob(tx, PROMPT_JOB, t);
  return "requeued";
}

/**
 * The thread event the hub would act on, made from what the thread's row says now: waiting on a prompt, its run
 * going on without one (answered elsewhere), or no run (it ended).
 */
async function eventOf(tx: Tx, t: Thread): Promise<HubEvent> {
  const row = await tracked(tx, { machineId: t.machineId, threadId: t.threadId });
  const projectId = row?.summary.projectId ?? t.projectId;
  const base = { seq: 0, at: row?.summary.lastProgressAt ?? "", machineId: t.machineId, projectId, threadId: t.threadId, summary: "" };
  if (row?.pending) {
    const { requestId, toolName, summary } = row.pending;
    return { ...base, type: "thread.waiting", data: { status: "waiting", permission: { requestId, toolName, summary } } };
  }
  const going = row?.activeRunId !== undefined || row?.summary.status === "running";
  return { ...base, type: going ? "thread.started" : "thread.completed", data: { status: row?.summary.status ?? "completed" } };
}

/** Runs `work` in the thread's turn; false when another's turn is under way. */
async function inTurn(run: Outside, t: { machineId: string; threadId: string }, work: () => Promise<void>): Promise<boolean> {
  const { service, team } = run;
  const holder = crypto.randomUUID();
  if (!(await service.db.transaction(team, (tx) => acquireLease(tx, lease(t), holder, TURN_SECONDS)))) return false;
  try {
    await work();
  } finally {
    await service.db.transaction(team, (tx) => releaseLease(tx, lease(t), holder)).catch((error) => console.warn(`approvals: a thread's turn was not given back: ${failure(error)}`));
  }
  return true;
}

/** The prompt a lead's thread waits on, when work a new mail started may not have it (../leads/mail_turn.ts). */
async function mailHeld({ service, team }: Outside, lead: LeadCaller, pending: Tracked["pending"]): Promise<{ requestId: string; why: string } | undefined> {
  if (!pending) return undefined;
  await bindLinkedInputs(service, team, lead);
  const why = await service.db.transaction(team, (tx) => mailPrompt(tx, lead, pending.toolName, pending.input));
  return why === undefined ? undefined : { requestId: pending.requestId, why };
}

/**
 * `chat.prompt`: the thread's requests brought in line with the prompt it waits on now. The job says where the thread
 * runs, which a moved lead's bot doesn't: whose it is is looked up for the whole workspace, and the rest runs as that bot.
 */
export async function promptJob(run: Outside, job: Job): Promise<void> {
  const t = job.data as Thread;
  const took = await inTurn(run, t, async () => {
    // The thread runs on `t.machineId`; a lead moved off its bot's machine files its prompts under the bot.
    const { event, known, at, lead, pending } = await run.service.db.transaction(run.team, async (tx) => {
      const event = await eventOf(tx, t);
      const bot = await botOfThread(tx, t.machineId, event.projectId as string, t.threadId);
      const lead = leadAt(bot, t);
      await bindMail(tx, lead);
      return { event, known: await requestsOf(tx, bot, t.threadId), at: { bot, runMachine: t.machineId, threadId: t.threadId }, lead, pending: (await tracked(tx, t))?.pending };
    });
    await viewing(byBot(at.bot), async () => {
      const held = await mailHeld(run, lead, pending);
      // Work a new mail started sends nothing, in every setting: no card, no checker.
      if (held) {
        await nodes(run).answerPermission(t.machineId, t.threadId, held.requestId, { behavior: "deny", message: held.why }, "hub_rule").catch((error: unknown) => console.warn(`approvals: the answer to a prompt was not delivered: ${failure(error)}`));
        return;
      }
      const relay = new Relay(run, known, at);
      try {
        await onThreadEvent(relay, event);
        await checksDone(relay);
      } catch (error) {
        // As the hub's follower: one event's failure is logged, and what was decided before it is still written.
        console.error(`approvals: a thread event wasn't handled (${t.machineId}/${t.threadId}): ${failure(error)}`);
      }
      await relay.flush();
    });
  });
  if (!took) await run.service.db.transaction(run.team, (tx) => addJob(tx, PROMPT_JOB, t, AGAIN_SECONDS));
}

/** What an approval's card says when the bot's lead was switched to another model before the approved call ran. */
export const SWITCHED = "The bot switched models before this ran, so it was not carried out. It asks again if it is still needed.";

/** What a switch's new lead is told of a yes that never reached the lead that asked: `lost` is its request, ended. */
const neverRan = (lost: HumanRequest) =>
  `${wakeLine(lost)} You are the bot's new session: the person approved this call, and it never ran. If it is still needed, make the call again; the person is asked again.`;
/** The same of approvals that reached the lead that asked, or may have, in a turn that was cut off: nobody knows
 * whether their calls ran, so their cards stay as approved and the new lead looks first. One text for them all. */
const mayHaveRun = (reached: HumanRequest[]) =>
  [
    "The previous session's turn was cut off before it ended. The person had approved what follows, and it may or may not have run:",
    ...reached.map((r) => `- ${r.requestId} ${requestOutcome(r).what}`),
    "Check whether each went out before you try it again, don't repeat one that did, and tell the person what you found.",
  ].join("\n");

/** An approval that takes effect by itself, without its lead's call: a new bot is made, an automation confirmed. Its
 * lead's retirement loses nothing of it. */
const selfEffective = (r: HumanRequest) => r.permission?.toolName === PROJECT_PROPOSE_TOOL || r.permission?.toolName === AUTOMATION_CONFIRM_TOOL;

/** An approval a person gave for a call of the lead's own: what a switch can cut short. */
const personsYes = (q: HumanRequest | undefined): q is HumanRequest =>
  !!q?.permission && !isDirectProposal(q.permission) && !selfEffective(q) && q.answeredBy?.startsWith("human:") === true;

/**
 * A switch retires the lead of `threadId`, and `kept` are the yeses that still wait for its computer, which wasn't
 * linked: they never reached the lead. Each ends as not carried out, with why on its card, and the new lead is told
 * once that it may ask again.
 */
export async function lostAtSwitch(tx: Tx, clock: Clock, p: Ports, r: ProjectRef, threadId: string, kept: string[]): Promise<void> {
  if (kept.length === 0) return;
  const rows = await tx<{ id: string }[]>`select data ->> 'requestId' as id from requests
    where project_key = ${projectKey(r)} and kind = 'approval' and state = 'approved' and lead_handoff <> 2
      and data #>> '{permission,threadId}' = ${threadId} order by n for update`;
  const never: HumanRequest[] = [];
  for (const row of rows) {
    const q = await get(tx, row.id);
    if (!personsYes(q) || !kept.includes(q.permission!.requestId)) continue;
    never.push(await change(tx, clock, p, q.requestId, "approved", (lost) => {
      lost.state = "failed";
      lost.evidence = SWITCHED;
      lost.finishedAt = isoMs(clock.now());
    }));
    // Its answer's job, if one is still there, says nothing more (`promptAnswerJob`).
    await tx`update requests set lead_handoff = 2 where n = ${nOf(q.requestId)!}`;
  }
  if (never.length) await p.leads.wake(tx, r, never.map(neverRan).join("\n"));
}

/**
 * Whether a try may have begun handing an approval's answer to the session that asked: from then on it may have
 * reached it, and the call may have run. The approval's own `requests.handed_over`, the one place it is kept, whichever
 * job hands it over and whatever becomes of that job: false once the person's yes is recorded (`approvalAnswer`), true
 * once `handsAnswerOver` begins a handing over, and never cleared after. Null is unknown, an approval answered before
 * the column came or by an instance of the release before, and reads as "may have": only a definite false says no try
 * began. Read here, for what `promptAnswerJob` says once the lead that asked is retired; by `handsAnswerOver`, for a
 * try after one that handed it over; and by `cutShort`, for a switch's new lead's first message.
 */
const mayBeHandedOver = async (tx: Tx, requestId: string): Promise<boolean> =>
  (await tx<{ handed: boolean | null }[]>`select handed_over as handed from requests where n = ${nOf(requestId)!}`)[0]?.handed !== false;
/** Writes that a handing over of the approval's answer begins, and says whether one is known to have begun before. */
const handsAnswerOver = async (tx: Tx, requestId: string): Promise<boolean> =>
  (await tx<{ was: boolean | null }[]>`update requests q set handed_over = true from (select n, handed_over as was from requests where n = ${nOf(requestId)!} for update) o
    where q.n = o.n returning o.was`)[0]?.was === true;

/**
 * For the first message of a switch's new lead: the calls a person approved for the lead of `threadId` since `since`,
 * when the turn that was cut off began (undefined when none was), whose answer reached that lead or may have
 * (`mayBeHandedOver`). Nobody knows whether they ran, so their cards stay as approved and the new lead looks before
 * it tries one again. Read from the requests alone, so it is the same whether an answer's job is over, still there,
 * added again or just ending, and the same when the switch is tried again. Left out is only what certainly didn't
 * run: a yes known to have had no try begin to hand it over, which its job ends as not carried out when it finds the
 * retirement (`promptAnswerJob`).
 *
 * What is named stays marked (`lead_handoff = 3`) until a lead that was given it has ended a turn: `read` says the
 * lead retired now has. One retired before that, by a second pick, hands it on to the next with its own.
 */
export async function cutShort(tx: Tx, r: ProjectRef, threadId: string, since: number | undefined, read: boolean): Promise<string | undefined> {
  if (read) await tx`update requests set lead_handoff = 2 where project_key = ${projectKey(r)} and kind = 'approval' and lead_handoff = 3`;
  const rows = await tx<{ id: string; n: string; given: boolean }[]>`select q.data ->> 'requestId' as id, q.n, q.lead_handoff = 3 as given from requests q
    where q.project_key = ${projectKey(r)} and q.kind = 'approval' and q.state = 'approved' and (q.lead_handoff = 3 or (${since !== undefined}
      and q.data #>> '{permission,threadId}' = ${threadId} and q.handed_over is not false))
    order by q.n for update`;
  const reached: HumanRequest[] = [];
  for (const row of rows) {
    const q = await get(tx, row.id);
    if (!row.given && !(personsYes(q) && Date.parse(q.answeredAt ?? "") >= since!)) continue;
    reached.push(q!);
    if (!row.given) await tx`update requests set lead_handoff = 3 where n = ${row.n}`;
  }
  return reached.length ? mayHaveRun(reached) : undefined;
}

/** `chat.prompt_answer`'s data: the request, and a denial's reason, or why a person's approval couldn't go ahead. */
type Answer = { requestId: string; said?: string; refused?: string };

/**
 * `chat.prompt_answer`: a tool prompt's request was answered (approved, denied, withdrawn, closed), or approved and
 * its own step refused: the session hears it, in the thread's turn.
 */
export async function promptAnswerJob(run: Outside, job: Job): Promise<void> {
  const data = job.data as Answer;
  const found = await run.service.db.transaction(run.team, async (tx) => {
    const r = await get(tx, data.requestId);
    // The thread's machine: where the bot's lead runs now, which a moved lead's isn't its bot's.
    return r?.permission ? { r, p: r.permission, on: await threadMachine(tx, r.projectRef, r.permission.threadId) } : undefined;
  });
  if (!found) return;
  const { r, p, on } = found;
  const t = { machineId: on, threadId: p.threadId };
  // The lookup above can race a switch on another instance. Recheck under the same project lease as
  // retirement and keep it through the answer, without holding a transaction while waiting on the node.
  const { locked } = await import("../leads/start.ts");
  await locked<void, boolean>(run.service, run.team, r.projectRef, async (handedOff) => {
    if (handedOff) return;
    const took = await inTurn(run, t, async () => {
      const relay = new Relay(run, new Map([[r.requestId, r]]), { bot: r.projectRef, runMachine: on, threadId: p.threadId });
      // The handing over is a call to the bot's computer, which no transaction holds: so that one begins is written
      // first, in the thread's turn (`mayBeHandedOver`).
      const before = await run.service.db.transaction(run.team, (tx) => handsAnswerOver(tx, r.requestId));
      // A try after one that may have answered, this job's or another's of the same approval: the session takes one
      // answer, so none goes once it no longer waits on it.
      if (before && !isDirectProposal(p) && (await relay.deps.nodes.pendingPermission(t.machineId, t.threadId))?.requestId !== p.requestId) return;
      try {
        if (data.refused !== undefined) await refusePrompt(relay, r, data.refused);
        else await answerPrompt(relay, r, data.said);
      } catch (error) {
        console.error(`approvals: ${r.requestId}'s answer wasn't handled: ${failure(error)}`);
      }
      await relay.flush();
    });
    if (!took) await run.service.db.transaction(run.team, (tx) => addJob(tx, PROMPT_ANSWER_JOB, data, AGAIN_SECONDS));
  }, async (tx) => {
    if (isDirectProposal(p)) return false;
    // A pick alone is reversible. Until retirement commits the waiting session still owns this answer.
    if ((await tx`select 1 from requests where n = ${nOf(r.requestId)!} and (lead_handoff <> 0 or exists (
      select 1 from leads where machine_id = ${r.projectRef.machineId} and project_id = ${r.projectRef.projectId}
        and thread_id = ${p.threadId} and (switch_id is not null or model_rejected)))`).length) {
      // The old permission can neither expire the decision nor authorize a tool in its replacement. Once only,
      // tell the new lead how the person answered. The normal policy still guards any subsequent tool call.
      const [first] = await tx`update requests set lead_handoff = 2 where n = ${nOf(r.requestId)!} and lead_handoff < 2 returning 1`;
      if (!first) return true;
      // A yes whose call the session that asked can no longer make ends as not carried out, with why on its card,
      // where the person sees their yes: the call didn't run, and the new lead may ask again. That is said only of
      // an answer known to have had no try begin to hand it over. One that may have reached the session is in the
      // new lead's first message if its turn was cut off (`cutShort`), and nothing is added here. One that took
      // effect by itself is as it was.
      const yes = (await get(tx, r.requestId))?.state === "approved" && !selfEffective(r);
      if (yes && (await mayBeHandedOver(tx, r.requestId))) return true;
      const line = !yes
        ? `${wakeLine(r)}. The previous session stopped. Check current state; do not repeat any action.`
        : neverRan(await change(tx, run.clock, ports(run.service), r.requestId, "approved", (q) => {
            q.state = "failed";
            q.evidence = SWITCHED;
            q.finishedAt = isoMs(run.clock.now());
          }));
      await ports(run.service).leads.wake(tx, r.projectRef, line);
      return true;
    }
    return false;
  });
}
