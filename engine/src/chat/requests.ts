// Requests (`Q<n>`, the hub's hub/approvals): what a lead needs a person for that a chat can't
// carry safely, each shown as its item in the project's chat. A secret is sealed in the app and handed to its sink's
// node without being kept; an approved command runs on the project's node exactly once.
//
// What the hub leans on, and what does here:
// - One SQLite writer, and a write guarded by the request's state. Here a change locks the request's row and checks
//   its state first: of two answers on two instances exactly one moves it, the other is told who settled it.
// - The chat item, brought in line by a follower of `request.*` events. Here the item changes in the same
//   transaction as its request, so the chat never shows a state the request doesn't have.
// - An approved command, run by an in-memory call that waits for the node's answer (`runApproved`, `recover`). Here
//   the approval queues the job `chat.gated_run`; the job writes that the command went out (`chat_gated`, a
//   transaction of its own committed before the frame leaves, so no retry sends it twice) and sends `gated_run`
//   with its own id. The node's `gated_result` settles it on whichever instance holds the link. A link that changed
//   before the result came (the node relinked, maybe to another instance; the asking instance died) is asked again
//   with `gated_resume` by `chat.gated_check`, which also gives the command back to the person, saying it may have
//   run, when the node stays away 15 minutes or keeps no result. On fleetd's computers the service answers it,
//   running the command in the bot's own computer, whose start its wait allows for.
// - A tool prompt's request and its answer to the session: ./prompts.ts. The lead's wake with a request's outcome and
//   an order's variable: the leads and projects areas' (./ports.ts).
//
// The hub's own rules, items and words are the package's (approvals/request, rules, sink, outcome and text).
import type {
  ApprovalAnswerInput,
  ApprovalAnswerOutput,
  HumanRequest,
  ProjectRef,
  RequestKind,
  RequestState,
  RequestsListInput,
  RequestsListOutput,
  SecretEnvEntry,
  SecretSubmitInput,
  SecretSubmitOutput,
  SignInDismissInput,
  SignInDismissOutput,
} from "fleetd/contracts";
import { AUTOMATION_CONFIRM_TOOL } from "fleetd/hub/approvals/names";
import { chatItem, FILL_WINDOW_MINUTES, notDeliveredLine, requestAttention, undeliveredEvidence, undeliveredWhy, wakeLine } from "fleetd/hub/approvals/outcome";
import { canonical, kindRule, kindText, nOf, projectKey, settled } from "fleetd/hub/approvals/request";
import { closedTaskEvidence, EVIDENCE_MAX, FOLDER_REMOVED, HUMAN_ONLY_SECRET_FIX, mayHaveRun, NO_ASK, OFFLINE_WAIT_MS, ORDER_CLOSED, RELINK_WAIT_MS, RUNNING } from "fleetd/hub/approvals/rules";
import { base64Bytes, isFingerprint, parseSecretSink, secretEnvName } from "fleetd/hub/approvals/sink";
import { secretSkipped, SIGN_IN_SESSION_ENDED, signInDismissed, signInHeldNext } from "fleetd/hub/approvals/sign_in_rules";
import { SEAL_OVERHEAD } from "fleetd/shared/sealed_box_core";
import { clip, shownArgv } from "fleetd/hub/approvals/text";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { ItemRow } from "fleetd/hub/vault/item";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { addJob, allows, append, type Call, type Caller, type Job, type Run, requireRole, type Service, type Tx } from "../area.ts";
import { computerReadyMs } from "../plugs/frame.ts";
import { serviceLabel } from "../plugs/words.ts";
import { homeRun } from "../leads/runs_on.ts";
import { homeOnly, outsideHome } from "../machines/own.ts";
import { machine } from "../link/area.ts";
import { PROJECT_PROPOSE_TOOL, PROPOSAL_JOB } from "../projects/proposal.ts";
import { confirmAutomation } from "./prompt_hooks.ts";
import { botAdminRefusal, mayAdminBot } from "../projects/admin_only.ts";
import { ensureChat, told } from "./flow.ts";
import { showItem } from "./messages.ts";
import { type Kept, ports, type Ports, type SignInRelay } from "./ports.ts";
import { confirmedLocation, unavailable } from "./task_target.ts";
import { requestForMany } from "./whom.ts";

/** Past its own timeout, how long a command's answer may take before the node is asked for it again. */
const ANSWER_GRACE_SEC = 30;
/** How long past its own timeout a command's answer may take on `machine`: on fleetd's computers, also the start of a
 * box of its own (`computerReadyMs` plug). */
const graceOf = (machine: string) => ANSWER_GRACE_SEC + (machine === RUNNER_ID ? Math.ceil(computerReadyMs() / 1000) : 0);
/** How long a node's answer waits for the run it answers to be committed: RESULT_TRIES looks, RESULT_RETRY_MS apart. */
const RESULT_TRIES = 20;
const RESULT_RETRY_MS = 100;
/** A node that keeps an approved command's result for a `gated_resume`. */
const CAP_GATED_RESUME = "gated_resume";

export const GATED_RUN_JOB = "chat.gated_run";
export const TASK_RUN_JOB = "chat.gated_task_run";
export const TASK_CHECK_JOB = "chat.gated_task_check";
export const GATED_CHECK_JOB = "chat.gated_check";
export const FILL_EXPIRY_JOB = "chat.fill_expiry";
/** A tool prompt's answer for its waiting session (./prompts.ts): `{ requestId, said? }`, or `{ requestId, refused }`. */
export const PROMPT_ANSWER_JOB = "chat.prompt_answer";

const refuse = (code: ToolError["code"], message: string, fix?: string) => new ToolError(code, message, fix);
const notFound = (id: string) => refuse("not_found", `No request ${id}.`, "Use a requestId from the chat or requests_list.");
export const projectOf = (r: HumanRequest): ProjectRef => ({ machineId: r.projectRef.machineId, projectId: r.projectRef.projectId });

export { canonical, FILL_WINDOW_MINUTES, settled };

export async function get(tx: Tx, id: string): Promise<HumanRequest | undefined> {
  const n = nOf(id);
  if (n === undefined) return undefined;
  const [row] = await tx<{ data: HumanRequest }[]>`select data from requests where n = ${n}`;
  return row ? canonical(row.data) : undefined;
}

/**
 * Newest first: of one project, in some states, of one kind.
 * Only what the asker sees: requests are of the bots of whoever lists them.
 */
export async function list(tx: Tx, filter: { projectRef?: ProjectRef; states?: RequestState[]; kind?: RequestKind; limit: number }): Promise<HumanRequest[]> {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (filter.projectRef) {
    args.push(projectKey(filter.projectRef));
    clauses.push(`project_key = $${args.length}`);
  }
  if (filter.states) {
    args.push(filter.states.join(","));
    clauses.push(`state = any (string_to_array($${args.length}, ','))`);
  }
  if (filter.kind) {
    args.push(kindText(filter.kind));
    clauses.push(`kind = $${args.length}`);
  }
  const lim = Math.max(1, Math.min(filter.limit, 1_000_000));
  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const rows = await tx.unsafe<{ data: HumanRequest }[]>(`select data from requests ${where} order by n desc limit ${lim}`, args);
  return rows.map((r) => canonical(r.data));
}

/** Every open request, newest first (what push and the orders board count). */
export const openRequests = (tx: Tx, limit = 500, projectRef?: ProjectRef) => list(tx, { ...(projectRef ? { projectRef } : {}), states: ["open"], limit });

/** One request, when it is still open (push). */
export async function openRequest(tx: Tx, id: string): Promise<HumanRequest | undefined> {
  const r = await get(tx, id);
  return r?.state === "open" ? r : undefined;
}

/** The request is told: its event, and its item in the project's chat with the chat's state. */
async function shown(tx: Tx, clock: Clock, p: Ports, type: "request.opened" | "request.updated", r: HumanRequest): Promise<void> {
  const project = projectOf(r);
  let what = "";
  if (r.secret) what = `secret ${r.secret.key}`;
  else if (r.taskGated) what = shownArgv(r.taskGated.argv);
  else if (r.gated) what = shownArgv(r.gated.argv);
  else if (r.permission) what = `${r.permission.toolName} ${r.permission.summary}`;
  else if (r.purchase) what = `purchase at ${r.purchase.shop.domain} (${r.purchase.total.amount} ${r.purchase.total.currency})`;
  const attention = requestAttention(r);
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type,
    machineId: project.machineId,
    projectId: project.projectId,
    summary: clip(`${r.requestId} ${r.state}: ${what}`, 200),
    data: { requestId: r.requestId, kind: r.kind, state: r.state, workstreamId: r.workstreamId ?? null, by: r.answeredBy ?? null },
    ...(attention ? { attention } : {}),
  });
  await ensureChat(tx, clock, project);
  // Who answered shows only where it could have been somebody else.
  const [team] = await tx<{ several: boolean }[]>`select count(*) > 1 as several from (select 1 from people where removed_ms is null limit 2) here`;
  await showItem(tx, clock, project, chatItem(r, team?.several), r);
  await told(tx, clock, p, project);
}

export type NewRequest = Omit<HumanRequest, "requestId" | "state" | "createdAt">;

/** Opens a request, numbered as the team's next; announced and shown. An invalid one never takes a number. */
export async function create(tx: Tx, clock: Clock, p: Ports, add: NewRequest, approved = false, given?: { fingerprint?: string; evidence: string }): Promise<HumanRequest> {
  const at = isoMs(clock.now());
  const record = (n: number) => canonical({ ...add, requestId: `Q${n}`, projectRef: projectOf(add as HumanRequest), state: "open", createdAt: at } as HumanRequest);
  const why = kindRule(record(1));
  if (why) throw refuse("invalid", why);
  const [row] = await tx<{ n: string }[]>`insert into requests (project_key, kind, state, created_ms, data)
    values (${projectKey(add.projectRef)}, ${kindText(add.kind)}, 'open', ${clock.now()}, '{}'::jsonb) returning n`;
  let request = record(Number(row?.n));
  if (approved) request = canonical({ ...request, state: "approved", answeredAt: at, answeredBy: NO_ASK });
  // A secret's record stored as it opens, with nobody asked: an order given a kept answer's value again (the hub's `givenAgain`).
  if (given && request.secret) {
    const secret = { ...request.secret, ...(given.fingerprint !== undefined ? { fingerprint: given.fingerprint } : {}) };
    request = canonical({ ...request, state: "stored", answeredAt: at, answeredBy: NO_ASK, secret, evidence: given.evidence });
  }
  await tx`update requests set state = ${request.state}, data = ${request}::jsonb where n = ${Number(row?.n)}`;
  if (approved && (request.purchase || request.secureInput)) await addJob(tx, FILL_EXPIRY_JOB, { requestId: request.requestId }, FILL_WINDOW_MINUTES * 60 + 1);
  await shown(tx, clock, p, "request.opened", request);
  return request;
}

/**
 * Changes the request under its row's lock, only while it is still `from` (any state without): of two changes at
 * once exactly one moves it, the other is refused with what it came to. Announced and shown.
 */
export async function change(tx: Tx, clock: Clock, p: Ports, id: string, from: RequestState | undefined, f: (r: HumanRequest) => void): Promise<HumanRequest> {
  const n = nOf(id);
  const [row] = n === undefined ? [] : await tx<{ data: HumanRequest }[]>`select data from requests where n = ${n} for update`;
  if (!row) throw notFound(id);
  const request = canonical(row.data);
  if (from !== undefined && request.state !== from) throw refuse("invalid", `${settled(id, request.state)}.`, "Nothing to do: someone settled it first.");
  f(request);
  const saved = canonical(request);
  const why = kindRule(saved);
  if (why) throw refuse("invalid", why);
  await tx`update requests set state = ${saved.state}, data = ${saved}::jsonb where n = ${n ?? 0}`;
  await shown(tx, clock, p, "request.updated", saved);
  return saved;
}

/**
 * How long a value may be on its way before its request is free again by itself: past the node's own time to answer (30 s)
 * and the relay's, so only an instance that died leaves one waiting it out.
 */
const ENTERING_MS = 60_000;

/** Refuses while a value for the request is on its way, on any instance. Locks its row, so none sets out before this ends. */
export async function notEntering(tx: Tx, clock: Clock, id: string, fix: string): Promise<void> {
  const [row] = await tx<{ until: string | null }[]>`select entering_until_ms as until from requests where n = ${nOf(id) ?? 0} for update`;
  if (Number(row?.until ?? 0) > clock.now()) throw refuse("invalid", `${id} is being entered right now.`, fix);
}

const ENTER_AGAIN = "Enter it again if that fails.";

/** Holds an open request while its value goes to the node; answers until when, which a try that failed takes back. */
async function holdEntering(tx: Tx, clock: Clock, id: string): Promise<number> {
  await notEntering(tx, clock, id, ENTER_AGAIN);
  const until = clock.now() + ENTERING_MS;
  const held = await tx`update requests set entering_until_ms = ${until} where n = ${nOf(id)!} and state = 'open' returning n`;
  if (held.length === 0) throw refuse("invalid", `${settled(id, (await get(tx, id))!.state)}.`, "Nothing to enter: it is settled.");
  return until;
}

/** An approved request back to open, with why. */
const reopen = (tx: Tx, clock: Clock, p: Ports, id: string, why: string) =>
  change(tx, clock, p, id, "approved", (r) => {
    r.state = "open";
    r.evidence = clip(why, EVIDENCE_MAX);
    delete r.answeredAt;
    delete r.answeredBy;
    delete r.answeredByPerson;
  });

/** Wakes the project's lead with a request's outcome. */
const wake = (tx: Tx, p: Ports, r: HumanRequest) => p.leads.wake(tx, projectOf(r), wakeLine(r));

/** A tool prompt's answer goes to its waiting session (the tasks area's executor runs the job). */
const answerPrompt = (tx: Tx, r: HumanRequest, said: string | undefined) =>
  r.permission ? addJob(tx, PROMPT_ANSWER_JOB, { requestId: r.requestId, ...(said !== undefined ? { said } : {}) }) : Promise.resolve();

export async function requestsList({ tx, caller, clock }: Call, input: RequestsListInput): Promise<RequestsListOutput> {
  if (input.projectRef) requireRole(caller, "read", input.projectRef.machineId);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw refuse("invalid", "limit is 1 to 100.");
  const listed = await list(tx, { ...(input.projectRef ? { projectRef: input.projectRef } : {}), ...(input.state ? { states: [input.state] } : {}), limit });
  // An open one says whom it waits on, so each app marks only its own person's (./whom.ts `requestFor`).
  const readable = listed.filter((r) => allows(caller, "read", r.projectRef.machineId));
  const open = readable.filter((r) => r.state === "open");
  const forBy = await requestForMany(tx, clock, open);
  const requests: HumanRequest[] = readable.map((r) => {
    const person = r.state === "open" ? forBy.get(r.requestId) : undefined;
    return person ? { ...r, for: person } : r;
  });
  return { requests };
}

const operates = (caller: Caller, machine: string) => {
  if (!allows(caller, "operate", machine)) throw refuse("forbidden", `This key has no operate grant on machine ${machine}.`, "Use a human key with an operate grant there.");
};

/**
 * `approval_answer`: a person approves or denies an open approval. Guarded on open, so of two answers at once only
 * one moves it: an approved command is queued to run once, a tool prompt's answer goes to its session.
 */
export async function approvalAnswer({ tx, caller, clock, service }: Call, input: ApprovalAnswerInput): Promise<ApprovalAnswerOutput> {
  if (caller.kind !== "human") throw refuse("forbidden", "Only a person approves or denies a request.", "Answer it in the fleetd app, or with a --human key.");
  const p = ports(service);
  const r = await get(tx, input.requestId);
  if (!r || r.kind !== "approval") throw notFound(input.requestId);
  operates(caller, r.projectRef.machineId);
  if (r.state !== "open") throw refuse("invalid", `${settled(r.requestId, r.state)}.`, "Nothing to answer: it is settled.");
  const approve = input.decision === "approve";
  if (approve && r.taskGated) {
    if (!input.confirmationId || input.confirmationId !== r.taskGated.confirmationId) {
      throw refuse("invalid", "Open the current approval on an updated app and check the computer, command and working folder first.");
    }
    operates(caller, r.taskGated.machineId);
    await confirmedLocation(tx, r, caller.keyId, caller.person?.personId);
  } else if (approve && input.confirmationId !== undefined) throw unavailable();
  // Letting an automation run on its own is a change to the bot's automations: an admin's alone.
  if (approve && r.permission?.toolName === AUTOMATION_CONFIRM_TOOL && (!caller.person || !(await mayAdminBot(tx, caller, r.projectRef.machineId)))) throw botAdminRefusal("automations");
  const at = isoMs(clock.now());
  const reason = !approve && input.message !== undefined && input.message.trim() !== "" ? input.message : undefined;
  const answered = await change(tx, clock, p, r.requestId, "open", (q) => {
    q.state = approve ? "approved" : "denied";
    if (reason !== undefined) q.evidence = clip(reason, EVIDENCE_MAX);
    else delete q.evidence;
    q.answeredAt = at;
    q.answeredBy = `human:${caller.name}`;
    if (caller.person) q.answeredByPerson = caller.person;
    else delete q.answeredByPerson;
  });
  if (answered.permission) {
    // Letting an automation run on its own is the person's alone: their approval marks it here.
    const preview = answered.permission.preview;
    if (approve && answered.permission.toolName === AUTOMATION_CONFIRM_TOOL && preview) await confirmAutomation(tx, clock, projectOf(answered), preview.input, answered.answeredBy ?? "");
    // A new project is the person's alone to make: their Approve of a lead's card makes it (the projects area's job), which then answers the prompt.
    if (approve && answered.permission.toolName === PROJECT_PROPOSE_TOOL) await addJob(tx, PROPOSAL_JOB, { requestId: answered.requestId });
    else {
      // From this yes on it is known that no try has begun to hand it over, until one does (`requests.handed_over`,
      // the prompts' `mayBeHandedOver`). Never taken back: one handed over before it was asked again stays so.
      if (approve) await tx`update requests set handed_over = false where n = ${nOf(answered.requestId)!} and handed_over is null`;
      await answerPrompt(tx, answered, reason);
    }
  }
  else if (answered.purchase || answered.secureInput) {
    if (approve) await addJob(tx, FILL_EXPIRY_JOB, { requestId: answered.requestId }, FILL_WINDOW_MINUTES * 60 + 1);
    await wake(tx, p, answered);
  } else if (approve && answered.taskGated) {
    await addJob(tx, TASK_RUN_JOB, { requestId: answered.requestId, keyId: caller.keyId, confirmationId: answered.taskGated.confirmationId });
  } else if (approve) await addJob(tx, GATED_RUN_JOB, { requestId: answered.requestId });
  else await wake(tx, p, answered);
  return { request: answered };
}

/** Closes every open request of a project (or of one of its orders) nobody needs any more; `why` is the evidence. */
export async function closeOpen(tx: Tx, clock: Clock, service: Service, project: ProjectRef, workstream: string | undefined, why: string): Promise<void> {
  const p = ports(service);
  for (const r of await list(tx, { projectRef: project, states: ["open"], limit: 1_000_000 })) {
    if (workstream !== undefined && r.workstreamId !== workstream) continue;
    const closed = await change(tx, clock, p, r.requestId, "open", (q) => {
      q.state = q.kind === "secret" ? "withdrawn" : "denied";
      q.evidence = why;
      q.answeredAt = isoMs(clock.now());
      q.answeredBy = "hub";
    });
    await answerPrompt(tx, closed, undefined);
  }
}

/**
 * `sign_in_dismiss`: a person skips a secret, or dismisses a sign-in form, for good (the hub's `dismissSecret`). Nothing
 * is sent; a sign-in's task is told at once, as when it is filled, else the lead is woken with it. Refused while the
 * value is on its way, on any instance: the lead never hears of a skip for a value that was delivered.
 */
export async function signInDismiss({ tx, caller, clock, service }: Call, input: SignInDismissInput): Promise<SignInDismissOutput> {
  if (caller.kind !== "human") throw refuse("forbidden", "Only a person skips a secret or dismisses a sign-in form.", "Do it in the fleetd app, or with a --human key.");
  const p = ports(service);
  const r = await get(tx, input.requestId);
  if (r?.kind !== "secret") throw notFound(input.requestId);
  operates(caller, r.projectRef.machineId);
  if (r.state !== "open") throw refuse("invalid", `${settled(r.requestId, r.state)}.`, "Nothing to skip: it is settled.");
  await notEntering(tx, clock, r.requestId, "Skip it if that fails.");
  const dismissed = await change(tx, clock, p, r.requestId, "open", (q) => {
    q.state = "withdrawn";
    q.evidence = clip(q.secureInput?.signIn ? signInDismissed(caller.name) : secretSkipped(caller.name), EVIDENCE_MAX);
    q.answeredAt = isoMs(clock.now());
    q.answeredBy = `human:${caller.name}`;
    if (caller.person) q.answeredByPerson = caller.person;
    else delete q.answeredByPerson;
  });
  if (!(await p.leads.signedIn(tx, dismissed))) await wake(tx, p, dismissed);
  return { request: dismissed };
}

/**
 * Withdraws, telling no one, every open sign-in form of the team whose browser session isn't live any more: nothing
 * can fill it (the hub's `closeEndedSignIns`). The chat's follower runs it on a session's end (`browser.session`), and
 * once per team on an instance's first follow, for forms a session left before. Returns how many it withdrew.
 */
export async function closeEndedSignIns(tx: Tx, clock: Clock, service: Service): Promise<number> {
  const p = ports(service);
  const ended = await tx<{ n: string }[]>`select r.n from requests r
    where r.state = 'open' and r.kind = ${kindText("secret")} and r.data -> 'secureInput' -> 'signIn' is not null
      and not exists (select 1 from browser_sessions b where b.session_id = r.data -> 'secureInput' ->> 'sessionId' and b.state = 'live')
    order by r.n`;
  let n = 0;
  for (const row of ended) {
    try {
      await change(tx, clock, p, `Q${row.n}`, "open", (q) => {
        q.state = "withdrawn";
        q.evidence = SIGN_IN_SESSION_ENDED;
        q.answeredAt = isoMs(clock.now());
        q.answeredBy = "hub";
        delete q.answeredByPerson;
      });
      n += 1;
    } catch (error) {
      // Settled meanwhile (filled or dismissed): nothing to withdraw.
      if (!(error instanceof ToolError)) throw error;
    }
  }
  return n;
}

export async function closeEndedCommands(tx: Tx, clock: Clock, service: Service, taskId?: string): Promise<void> {
  const ended = await tx<{ n: string; closed: boolean }[]>`
    select r.n, w.state <> 'open' as closed from requests r
    join workstreams w on w.n = substring(r.data ->> 'workstreamId' from '^W([0-9]+)$')::bigint
    join tasks t on t.n = substring(r.data #>> '{taskGated,taskId}' from '^T([0-9]+)$')::bigint
    where r.state = 'open' and r.kind = 'approval' and (w.state <> 'open' or t.worktree = 'removed')
      ${taskId ? tx`and r.data #>> '{taskGated,taskId}' = ${taskId}` : tx``}
    order by r.n for update of r`;
  for (const row of ended) {
    await change(tx, clock, ports(service), `Q${row.n}`, "open", request => {
      request.state = "denied";
      request.evidence = closedTaskEvidence(row.closed ? ORDER_CLOSED : FOLDER_REMOVED, request.evidence, request.taskGated!.machineId);
      request.answeredAt = isoMs(clock.now());
      request.answeredBy = "hub";
    });
  }
}

/** The machine's box key: undefined for no machine, null for one that takes no secrets. */
async function boxKey(tx: Tx, machineId: string): Promise<string | null | undefined> {
  const found = await machine(tx, machineId);
  return found ? (found.boxPubKey ?? null) : undefined;
}

/**
 * `secret_submit`: a value sealed to the vault's key (`sealTo`) is kept in the vault and delivered from it; one sealed
 * to the sink's node, and a secure input's, go to the node as they came, never stored. A sign-in form's box is the
 * vault's to open: its fields go on sealed to the node, and `save` keeps the login once they filled. The request is
 * stored with the fingerprint the node or the vault answers. Waits on the node outside any transaction, the request
 * held meanwhile (`holdEntering`).
 */
export async function secretSubmit(call: Omit<Call, "tx">, input: SecretSubmitInput): Promise<SecretSubmitOutput> {
  const { team, caller, clock, service } = call;
  const p = ports(service);
  if (caller.kind !== "human") throw refuse("forbidden", "Only a person enters secrets.", HUMAN_ONLY_SECRET_FIX);
  const opened = await service.db.transaction(team, async (tx) => {
    const r = await get(tx, input.requestId);
    const sink = r?.secret ? parseSecretSink(r.secret.sink) : undefined;
    if (!r || !sink) throw notFound(input.requestId);
    for (const m of [...new Set([sink.machineId, r.projectRef.machineId])].sort()) operates(caller, m);
    if (r.state !== "open") throw refuse("invalid", `${settled(r.requestId, r.state)}.`, "Nothing to enter: it is settled.");
    // The order may have closed since the lead asked: its variable would outlive it.
    if (sink.order !== undefined) {
      const why = await p.orderVars.refusal(tx, projectOf(r), sink.order);
      if (why !== undefined) throw refuse("invalid", why, "Nothing to enter: tell the lead in chat if an open order still needs it.");
    }
    const box = await boxKey(tx, sink.machineId);
    if (box === undefined) throw refuse("not_found", `No machine ${sink.machineId}.`, "Tell the lead in chat: it asks again with a sink on a known machine.");
    // Sealed to the vault's key: kept, and the request stored with it in this transaction.
    const kept = sink.fill === undefined ? await p.vault.keep({ tx, caller, clock, service }, r, input.sealed) : undefined;
    if (kept !== undefined) {
      await notEntering(tx, clock, r.requestId, ENTER_AGAIN);
      return await keptStored(tx, clock, p, caller, r.requestId, sink.machineId, kept);
    }
    // A sign-in form's box, sealed to the vault's key: opened and checked here, sealed again to the node.
    const signIn = sink.fill !== undefined && r.secureInput?.signIn && typeof box === "string" ? await p.vault.signIn({ tx, service }, r, input.sealed, box) : undefined;
    const until = box === null ? undefined : await holdEntering(tx, clock, r.requestId);
    return { r, sink, box, signIn, until };
  });
  if (!("r" in opened)) return opened;
  const { r, until } = opened;
  try {
    return await toNode(call, input, opened);
  } catch (e) {
    // It didn't land: the request can be entered again, or skipped. Should this fail too, it is so once the hold runs out.
    if (until !== undefined) await service.db.transaction(team, (tx) => tx`update requests set entering_until_ms = null where n = ${nOf(r.requestId)!} and entering_until_ms = ${until}`).catch(() => undefined);
    throw e;
  }
}

/** The value handed to its sink's node, and its request stored once the node has it. */
async function toNode(
  { team, caller, clock, service }: Omit<Call, "tx">,
  input: SecretSubmitInput,
  { r, sink, box, signIn }: { r: HumanRequest; sink: NonNullable<ReturnType<typeof parseSecretSink>>; box: string | null; signIn: SignInRelay | undefined },
): Promise<SecretSubmitOutput> {
  const p = ports(service);
  const m = sink.machineId;
  if (box === null) throw refuse("invalid", `${m}'s node takes no secrets: it publishes no box key.`, `Update fleetd on ${m} and restart its node.`);
  const secret = r.secret as NonNullable<HumanRequest["secret"]>;
  const deliver: Record<string, unknown> = { sink: secret.sink, sealed: signIn?.forNode ?? input.sealed, secretKey: secret.key };
  if (secret.envName !== undefined) deliver.envName = secret.envName;
  if (sink.order !== undefined) deliver.projectId = r.projectRef.projectId;
  // A secure input's value fills its own field, of the several its browser session may wait for.
  if (sink.fill !== undefined) deliver.requestId = r.requestId;
  // A sign-in form's node may keep what it could not type in and answer `held`: only a hub that says so here is answered that.
  if (signIn) deliver.hold = true;
  // The ciphertext is never queued nor kept: the person enters it again once the node is back.
  let delivered: { fingerprint?: string; error?: string; held?: string };
  try {
    delivered = await p.vault.deliver(service, team, m, deliver);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw refuse("machine_offline", `${m}'s node did not take the secret: ${message}.`, `Try again when ${m} is online.`);
  }
  const fingerprint = delivered.fingerprint;
  if (fingerprint === undefined) {
    throw refuse("invalid", `${m}'s node could not save it: ${delivered.error ?? "no reason given"}.`, "Seal it to the machine's current boxPubKey and try again, or tell the lead in chat to fix the sink.");
  }
  if (sink.order !== undefined) {
    const name = secret.envName ?? secretEnvName(secret.key) ?? "";
    const bytes = Math.max(0, (base64Bytes(input.sealed) ?? 0) - SEAL_OVERHEAD);
    const saved = { project: projectOf(r), orderId: sink.order, name, fingerprint, bytes, requestId: r.requestId };
    const why = await p.orderVars.saved(service, team, saved, isoMs(clock.now()));
    if (why !== undefined) throw refuse("failed", why, "Enter it again; the request is still open.");
  }
  if (signIn) {
    // A form the node took but could not type in: it holds it sealed for the agent, which is told to have it filled.
    return await service.db.transaction(team, async (tx) => {
      const kept = await signIn.save({ tx, caller, clock, service }, input.save === true);
      return await stored(tx, clock, p, caller, r.requestId, fingerprint, undefined, kept, undefined, delivered.held);
    });
  }
  return await service.db.transaction(team, (tx) => stored(tx, clock, p, caller, r.requestId, fingerprint, `Saved on ${m}; the lead hears it in its next wake.`));
}

/**
 * A value the vault kept, stored. An env: or file: sink's machine doesn't hold it yet: its lead hears it is stored
 * only once its pass delivered it (`sinkSettled`), and meanwhile why not when no pass is about to take it there.
 */
async function keptStored(tx: Tx, clock: Clock, p: Ports, caller: Caller, requestId: string, m: string, kept: Kept): Promise<SecretSubmitOutput> {
  const away = kept.undelivered;
  if (away === undefined) return await stored(tx, clock, p, caller, requestId, kept.fingerprint);
  const next = away.soon
    ? `Kept in fleetd's vault and on its way to ${m}; the lead hears once it lands there.`
    : `Kept in fleetd's vault, but ${notDeliveredLine(m, away.why)}. fleetd tries again by itself; you needn't enter it again.`;
  return await stored(tx, clock, p, caller, requestId, kept.fingerprint, next, undefined, away);
}

/**
 * Marks a secret request stored with its fingerprint and wakes its lead, a sign-in form's task its task (the hub's
 * `stored`). `undelivered`: a vault-kept value its sink's machine doesn't hold yet, why, and whether its pass is about
 * to tell the lead instead. `held`: a sign-in form its node took but could not type in, why (the node's words).
 */
async function stored(
  tx: Tx,
  clock: Clock,
  p: Ports,
  caller: Caller,
  requestId: string,
  fingerprint: string,
  savedNext?: string,
  signIn?: Awaited<ReturnType<SignInRelay["save"]>>,
  undelivered?: { why: string; soon: boolean },
  held?: string,
): Promise<SecretSubmitOutput> {
  const at = isoMs(clock.now());
  const saved = await change(tx, clock, p, requestId, "open", (q) => {
    q.state = "stored";
    if (q.secret) {
      if (isFingerprint(fingerprint)) q.secret.fingerprint = fingerprint;
      else delete q.secret.fingerprint;
    }
    q.evidence =
      signIn?.notSaved !== undefined
        ? `not saved to the vault: ${clip(signIn.notSaved, 200)}`
        : undelivered !== undefined
          ? undeliveredEvidence(fingerprint, undelivered.why)
          : `fingerprint ${fingerprint}`;
    if (q.secureInput) q.secureInput.filledAt = at;
    if (q.secureInput?.signIn && signIn?.saved) q.secureInput.signIn.saved = signIn.saved;
    if (q.secureInput?.signIn && held !== undefined) q.secureInput.signIn.held = clip(held, 300);
    q.answeredAt = at;
    q.answeredBy = `human:${caller.name}`;
    if (caller.person) q.answeredByPerson = caller.person;
    else delete q.answeredByPerson;
  });
  // A value on its way to its sink: the pass its write queued tells the lead what came of it.
  if (!undelivered?.soon && !(saved.secureInput?.signIn && (await p.leads.signedIn(tx, saved)))) await wake(tx, p, saved);
  if (saved.secureInput?.signIn) {
    const form = saved.secureInput.signIn;
    if (form.held !== undefined) return { requestId: saved.requestId, fingerprint, next: signInHeldNext(form.fields, saved.secureInput.site) };
    const kept = signIn?.saved ? `; saved to the vault as ${signIn.saved.label}` : signIn?.notSaved ? `; not saved to the vault: ${signIn.notSaved}` : "";
    return { requestId: saved.requestId, fingerprint, next: `Filled on ${saved.secureInput.site.domain}${kept}. The agent never sees it.` };
  }
  if (saved.secureInput) return { requestId: saved.requestId, fingerprint, next: `Filled into ${saved.secureInput.label} on ${saved.secureInput.site.domain}; the lead never sees it.` };
  return { requestId: saved.requestId, fingerprint, next: savedNext ?? "Kept in fleetd's vault and delivered to its machine; the lead hears it in its next wake." };
}

/**
 * What a vault pass's delivery of an env: or file: sink's item came to (src/vault/deliver.ts), told to the newest
 * request for that sink and key once stored, when it changes what its lead was told: why it isn't on the machine (a
 * new reason), or that it is now (the hub's vault/sink_delivery.ts `sinkSettled`). A request still open is its
 * submit's to tell.
 */
export async function sinkSettled(tx: Tx, clock: Clock, service: Service, row: ItemRow, outcome: { fingerprint: string } | { why: string }): Promise<void> {
  const sink = row.meta.sink;
  if (!sink || (sink.kind !== "env" && sink.kind !== "file")) return;
  const name = `${sink.kind}:${sink.machineId}:${sink.path}`;
  const [found] = await tx<{ data: HumanRequest }[]>`select data from requests
    where project_key = ${projectKey({ machineId: row.machineId!, projectId: row.projectId! })} and kind = ${kindText("secret")}
      and data #>> '{secret,sink}' = ${name} and data #>> '{secret,key}' = ${sink.secretKey ?? ""}
    order by n desc limit 1`;
  const r = found ? canonical(found.data) : undefined;
  if (r?.state !== "stored") return;
  const landed = "fingerprint" in outcome;
  const evidence = landed ? `fingerprint ${outcome.fingerprint}` : undeliveredEvidence(row.meta.fingerprint ?? "", outcome.why);
  // Delivered as it already said, or refused for the reason it already gave: no news.
  if (landed ? undeliveredWhy(r) === undefined : r.evidence === evidence) return;
  const p = ports(service);
  const told = await change(tx, clock, p, r.requestId, "stored", (q) => {
    q.evidence = evidence;
    if (q.secret && landed && isFingerprint(outcome.fingerprint)) q.secret.fingerprint = outcome.fingerprint;
  });
  await wake(tx, p, told);
}

// An approved command, from the approval to its result.

type Gated = { request_n: string; run_id: string; machine_id: string; link_id: string; sent_ms: string; lost_ms: string | null; resumed: boolean };

/** A run's frame id: the request it is for, and a new part each time it is asked of the node. */
const runId = (requestId: string) => `gated:${requestId}:${crypto.randomUUID()}`;
const requestOfRun = (id: unknown) => (typeof id === "string" ? /^gated:(Q[1-9][0-9]{0,15}):/.exec(id)?.[1] : undefined);

/** The node's answer for an approved command: it ran (its exit code and output) or it didn't (why); `again` with an
 * error: nothing ran, and approving it again may run it. */
export type GatedOutcome = { exitCode?: number; outputTail: string; timedOut: boolean; error?: string; unknown?: string; again?: boolean };

/** Where a command ran, as the person reads it: a machine by its id, fleetd's computers by that name. */
const placeOf = (machine: string) => (machine === RUNNER_ID ? "fleetd's computers" : machine);
/** What answers for a machine's commands: its node, or the service for its computers. */
const nodeOf = (machine: string) => (machine === RUNNER_ID ? serviceLabel() : `${machine}'s node`);
/**
 * The words for a command given back that may have run: on a machine, the person checks there; fleetd's computers are
 * no place a person can look, so there the lead, which works in the bot's computer, is asked.
 */
const mayHaveRunOn = (why: string, machine: string) =>
  machine === RUNNER_ID ? `interrupted, may have run: ${why}; ask the lead whether it ran before you approve it again` : mayHaveRun(why, machine);

async function settle(tx: Tx, clock: Clock, p: Ports, r: HumanRequest, ranOn: string, o: GatedOutcome): Promise<HumanRequest> {
  const machine = placeOf(ranOn);
  const by = r.answeredBy ?? "";
  const at = isoMs(clock.now());
  if (o.error !== undefined) {
    const why = clip(`not run on ${machine}: ${o.error}`, EVIDENCE_MAX);
    return await change(tx, clock, p, r.requestId, "approved", (q) => {
      q.state = "failed";
      q.finishedAt = at;
      q.evidence = why;
    });
  }
  const code = o.exitCode === undefined ? "none (ended by a signal)" : String(o.exitCode);
  const head = o.timedOut ? `killed after ${r.taskGated?.timeoutSec ?? r.gated?.timeoutSec ?? 0} s on ${machine}, approved by ${by}` : `exit ${code} on ${machine}, approved by ${by}`;
  const tail = clip(o.outputTail.trimEnd(), EVIDENCE_MAX);
  return await change(tx, clock, p, r.requestId, "approved", (q) => {
    q.state = "ran";
    q.finishedAt = at;
    q.evidence = head;
    if (o.exitCode !== undefined) q.exitCode = o.exitCode;
    else delete q.exitCode;
    q.outputTail = tail;
  });
}

/** Gives the command back to the person, its run forgotten, and tells the lead. */
async function giveBack(tx: Tx, clock: Clock, p: Ports, r: HumanRequest, why: string): Promise<void> {
  await tx`delete from chat_gated where request_n = ${nOf(r.requestId) ?? 0}`;
  // Its waiting checks go with it: approved again, it starts a chain of its own.
  await tx`delete from jobs where kind = ${r.taskGated ? TASK_CHECK_JOB : GATED_CHECK_JOB} and data ->> 'requestId' = ${r.requestId} and (leased_until is null or leased_until < now())`;
  const back = r.taskGated ? await change(tx, clock, p, r.requestId, "approved", (q) => {
    q.state = "failed";
    q.evidence = clip(why, EVIDENCE_MAX);
    q.finishedAt = isoMs(clock.now());
  }) : await reopen(tx, clock, p, r.requestId, why);
  await wake(tx, p, back);
}

/**
 * `chat.gated_run`: sends an approved command to its project's node, at most once. A node that is offline gets
 * OFFLINE_WAIT_MS to link again (the job comes back each second), then the approval goes back to the person.
 *
 * The run is written in the job's own transaction and the frame sent at its end, so no second connection is held
 * meanwhile. What keeps it to once is the job's try count, which its claim commits before this runs: a job run again
 * (its instance died, or its transaction failed, after it may have sent the frame) never sends it again. It writes
 * the run as sent, and `chat.gated_check` asks the node for its result, which gives it back to the person, saying it
 * may have run, when the node has none.
 */
export async function gatedRun({ tx, team, clock, service }: Run, job: Job): Promise<void> {
  const p = ports(service);
  const { requestId, deadline } = job.data as { requestId: string; deadline?: number };
  const r = await get(tx, requestId);
  const spec = r?.taskGated ?? r?.gated;
  if (!r || !spec || r.state !== "approved" || (job.kind === TASK_RUN_JOB) !== !!r.taskGated) return;
  const n = nOf(requestId) ?? 0;
  if ((await tx`select 1 from chat_gated where request_n = ${n}`).length > 0) return;
  const again = job.attempts > 1;
  let bound: Awaited<ReturnType<typeof confirmedLocation>> | undefined;
  if (r.taskGated) {
    const { keyId, confirmationId } = job.data as { keyId?: string; confirmationId?: string };
    try {
      if (!keyId || !confirmationId || confirmationId !== r.taskGated.confirmationId) throw unavailable();
      bound = await confirmedLocation(tx, r, keyId, r.answeredByPerson?.personId);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      if (again) return giveBack(tx, clock, p, r, mayHaveRunOn("the original destination cannot be verified", r.taskGated.machineId));
      return wake(tx, p, await settle(tx, clock, p, r, r.taskGated.machineId, { outputTail: "", timedOut: false, error: error.message }));
    }
  }
  // The bot's own machine, wherever its lead runs: never fleetd's computers for a bot that lives on another machine.
  const target = bound ?? await homeRun(tx, projectOf(r));
  const machine = target.machineId;
  if (!again && await outsideHome(tx, projectOf(r), machine)) {
    const done = await settle(tx, clock, p, r, machine, { outputTail: "", timedOut: false, error: homeOnly(projectOf(r)) });
    return wake(tx, p, done);
  }
  const by = r.answeredBy ?? "";
  // Asked for another machine (where the lead ran, before approved commands went to the bot's own): its card named
  // that machine and holds a folder there, so it runs nowhere else; the lead asks again for the bot's machine.
  const [asked] = await tx<{ asked_on: string }[]>`select asked_on from chat_gated_asked where request_n = ${n}`;
  if (asked && asked.asked_on !== machine) {
    // A try before this one ran older code, which may have sent it there: it is never called not run, only checked.
    if (again) return giveBack(tx, clock, p, r, mayHaveRunOn(`it may have been sent to ${placeOf(asked.asked_on)}, where its card named, before an update`, asked.asked_on));
    const done = await settle(tx, clock, p, r, asked.asked_on, {
      outputTail: "",
      timedOut: false,
      error: `its card named ${placeOf(asked.asked_on)}, but it runs only on the bot's machine ${placeOf(machine)}; the lead asks again to run it there`,
    });
    return void (await wake(tx, p, done));
  }
  const link = await p.link.state(tx, machine);
  if (bound && (!link?.linked || bound.linkId !== link.linkId)) {
    return giveBack(tx, clock, p, r, again ? mayHaveRunOn("the original link was lost", machine) : `not run: ${machine} disconnected before dispatch`);
  }
  if (!link?.linked && !again) {
    const until = deadline ?? clock.now() + OFFLINE_WAIT_MS;
    if (clock.now() < until) return void (await addJob(tx, GATED_RUN_JOB, { requestId, deadline: until }, 1));
    const back = await reopen(tx, clock, p, requestId, `not run: ${machine}'s node was offline when ${by} approved it; approve it again once it is online`);
    return void (await wake(tx, p, back));
  }
  const cwd = spec.cwd ?? ("workspaceRoot" in target ? target.workspaceRoot : undefined);
  if (cwd === undefined) {
    const done = await settle(tx, clock, p, r, machine, { outputTail: "", timedOut: false, error: "the bot has no workspace on record" });
    return void (await wake(tx, p, done));
  }
  const id = runId(requestId);
  // A Vault variable no file on the node holds goes with this run, sealed for it: in the frame only, never stored.
  const env =
    again || bound || r.gated?.secretEnv === undefined
      ? undefined
      : await p.vault.sentWithRun(
          { tx, service, clock },
          { project: projectOf(r), machineId: machine, requestId, argv: spec.argv, cwd, ...(r.workstreamId ? { order: r.workstreamId } : {}), ...(r.answeredByPerson ? { person: r.answeredByPerson } : {}) },
          await orderNames(tx, r, r.gated.secretEnv),
          link?.capabilities ?? [],
        );
  if (typeof env === "string") {
    const done = await settle(tx, clock, p, r, machine, { outputTail: "", timedOut: false, error: env });
    return void (await wake(tx, p, done));
  }
  // A second try's run is written as sent its whole wait ago, so its check asks the node at once.
  const wait = spec.timeoutSec + graceOf(machine);
  await tx`insert into chat_gated (request_n, run_id, machine_id, link_id, sent_ms) values (${n}, ${id}, ${machine}, ${link?.linkId ?? 0}, ${clock.now() - (again ? wait * 1000 : 0)})`;
  await addJob(tx, bound ? TASK_CHECK_JOB : GATED_CHECK_JOB, { requestId }, again ? 0 : wait);
  if (!again) {
    // The command's bot and order, as the hub sends them: the node reads that order's variables for it (an order:
    // sink's, or the vault's order variables it was delivered), each by the name its request gave.
    const frame: Record<string, unknown> = { id, argv: spec.argv, cwd, timeoutSec: spec.timeoutSec, requestId, projectId: target.projectId,
      ...(bound ? { t: "gated_task_run", machineId: machine, threadId: bound.threadId, binding: bound.binding } : { t: "gated_run" }) };
    if (r.workstreamId) frame.orderId = r.workstreamId;
    if (env !== undefined) frame.secretEnv = env;
    try {
      await p.link.send(service, team, machine, frame as never, tx, bound?.linkId);
    } catch (e) {
      // Offline: nothing ran, so the person can approve it again. Lost: the check asks the node once it is back.
      if (e instanceof NodeCommandError && e.reason === "offline") {
        if (bound) return giveBack(tx, clock, p, r, `not run: ${machine} disconnected before dispatch; a new request is required`);
        return void (await giveBack(tx, clock, p, r, `not run: ${machine}'s node was offline when ${by} approved it; approve it again once it is online`));
      }
    }
  }
  // Last, so the team's events wait on this transaction no longer than its end.
  await change(tx, clock, p, requestId, "approved", (q) => {
    q.evidence = clip(`${RUNNING} ${placeOf(machine)}, approved by ${by}`, EVIDENCE_MAX);
  });
}

/**
 * `secretEnv` with each entry that names no variable itself, and that the command's order was given by an `order:`
 * request under an `envName` of its own, naming that variable, so the node finds it among the order's variables (the
 * hub's `orderNames`). The latest stored request for a key gave the name its value is under now.
 */
async function orderNames(tx: Tx, r: HumanRequest, env: SecretEnvEntry[]): Promise<SecretEnvEntry[]> {
  const order = r.workstreamId;
  if (!order) return env;
  const sink = `order:${r.projectRef.machineId}:${order}`;
  const named = new Map<string, string | undefined>();
  for (const asked of await list(tx, { projectRef: projectOf(r), states: ["stored"], kind: "secret", limit: 1_000_000 })) {
    const s = asked.secret;
    if (s?.sink === sink && !named.has(s.key)) named.set(s.key, s.envName);
  }
  return env.map((e) => {
    const envName = named.get(e.secretKey);
    return e.envName === undefined && envName !== undefined ? { ...e, envName } : e;
  });
}

/**
 * A command the node couldn't run for a secret it doesn't hold, which the vault keeps for a sink of its machine: why its
 * delivery there failed, and that it is retried, never to ask the person again (the hub's approvals `undelivered`).
 */
async function undelivered(tx: Tx, p: Ports, project: ProjectRef, machine: string, env: SecretEnvEntry[], ran: GatedOutcome): Promise<GatedOutcome> {
  const error = ran.error ?? "";
  // One the bot's Vault keeps for the orders that name it, meant under another key: the entry that reads it.
  const hint = error === "" ? undefined : await p.vault.sentHint(tx, project, env, error);
  if (hint !== undefined) return { ...ran, error: hint };
  for (const { secretKey } of env) {
    if (!error.includes(`secret ${secretKey} `)) continue;
    const held = await p.vault.undelivered(tx, machine, secretKey);
    if (held === undefined) continue;
    const why =
      held.why === undefined
        ? `secret ${secretKey} is in fleetd's vault and on its way to ${machine}: run this command again in a minute, and don't ask the person for it again`
        : `secret ${secretKey} is in fleetd's vault, but its delivery to ${machine} failed: ${held.why}. fleetd tries again ` +
          "every few minutes and wakes you once it lands: run this command again then, and don't ask the person for it again";
    return { ...ran, error: why };
  }
  return ran;
}

/**
 * `gated_result`, on the instance holding the machine's link: the node's answer settles the approval, whichever
 * instance sent the command or asked for it again. An answer for a run that is no longer this command's, or that
 * came twice, changes nothing.
 */
export async function gatedResult(from: { team: string; machine: string; link?: number }, frame: Record<string, unknown>, service: Service): Promise<void> {
  const requestId = requestOfRun(frame.id);
  if (requestId === undefined) return;
  const p = ports(service);
  const { clock } = service;
  const outcome: GatedOutcome = {
    ...(typeof frame.exitCode === "number" ? { exitCode: frame.exitCode } : {}),
    outputTail: typeof frame.outputTail === "string" ? frame.outputTail : "",
    timedOut: frame.timedOut === true,
    ...(typeof frame.error === "string" ? { error: frame.error } : {}),
    ...(typeof frame.unknown === "string" ? { unknown: frame.unknown } : {}),
    ...(frame.again === true ? { again: true } : {}),
  };
  // A quick command can answer before the job that sent it has committed its run: looked for again a moment later.
  for (let tries = 0; tries < RESULT_TRIES; tries++) {
    if (tries > 0) await Bun.sleep(RESULT_RETRY_MS);
    const found = await service.db.transaction(from.team, async (tx) => {
      const [run] = await tx<Gated[]>`select team_id, request_n, run_id, machine_id, link_id, sent_ms, lost_ms, resumed from chat_gated where request_n = ${nOf(requestId) ?? 0} for update`;
      if (!run) return false;
      const r = await get(tx, requestId);
      if (run.run_id !== frame.id || run.machine_id !== from.machine || !r || r.state !== "approved") return true;
      if (r.taskGated && (r.taskGated.machineId !== from.machine || from.link !== Number(run.link_id))) return true;
      if (outcome.unknown !== undefined) {
        await giveBack(tx, clock, p, r, mayHaveRunOn(`its result was lost, and ${outcome.unknown}`, from.machine));
        return true;
      }
      // Nothing ran, for a while only (no computer free): the person can approve it again.
      if (outcome.error !== undefined && outcome.again) {
        await giveBack(tx, clock, p, r, clip(`not run: ${outcome.error}`, EVIDENCE_MAX));
        return true;
      }
      await tx`delete from chat_gated where request_n = ${run.request_n}`;
      const done = await settle(tx, clock, p, r, from.machine, await undelivered(tx, p, projectOf(r), from.machine, r.gated?.secretEnv ?? [], outcome));
      await wake(tx, p, done);
      if (done.taskGated && done.state === "ran") {
        const target = await confirmedLocation(tx, done).catch(error => {
          if (!(error instanceof ToolError)) throw error;
        });
        if (target?.finished) await p.leads.commandRan(tx, done, target.taskId, wakeLine(done));
      }
      return true;
    });
    if (found) return;
  }
}

/**
 * `chat.gated_check`: a command sent and not yet answered. On a link that has changed since (the node linked again,
 * on any instance) or past its wait, the node is asked for its result with `gated_resume`; away for RELINK_WAIT_MS,
 * or too old to keep a result, it goes back to the person, saying it may have run.
 */
export async function gatedCheck({ tx, team, clock, service }: Run, job: Job): Promise<void> {
  const p = ports(service);
  const { requestId } = job.data as { requestId: string };
  const [run] = await tx<Gated[]>`select team_id, request_n, run_id, machine_id, link_id, sent_ms, lost_ms, resumed from chat_gated where request_n = ${nOf(requestId) ?? 0} for update`;
  const r = run ? await get(tx, requestId) : undefined;
  const spec = r?.taskGated ?? r?.gated;
  if (!run || !r || !spec || (job.kind === TASK_CHECK_JOB) !== !!r.taskGated) return;
  if (r.state !== "approved") return void (await tx`delete from chat_gated where request_n = ${run.request_n}`);
  const machine = run.machine_id;
  const link = await p.link.state(tx, machine);
  const now = clock.now();
  const syncing = r.taskGated && link?.linked && !(await tx`select 1 from machine_links
    where machine_id = ${machine} and link_id = ${link.linkId} and runner is not null
      and live_link = link_id and caught_up is not null for share`).length;
  if (!link?.linked || syncing) {
    const lost = run.lost_ms === null ? now : Number(run.lost_ms);
    if (now - lost >= RELINK_WAIT_MS) {
      const why = syncing ? `${nodeOf(machine)} did not finish reconnecting` : `its link dropped, and ${nodeOf(machine)} has not linked again since`;
      return giveBack(tx, clock, p, r, mayHaveRunOn(why, machine));
    }
    if (run.lost_ms === null) await tx`update chat_gated set lost_ms = ${now} where request_n = ${run.request_n}`;
    return void (await addJob(tx, job.kind, { requestId }, 60));
  }
  const due = Number(run.sent_ms) + (spec.timeoutSec + graceOf(machine)) * 1000;
  const moved = link.linkId !== Number(run.link_id);
  if (!moved && (now < due || run.resumed)) {
    // Still on the link it went out on: its answer comes there, or the node is asked once its wait is over.
    if (!run.resumed) await addJob(tx, job.kind, { requestId }, Math.max(1, Math.ceil((due - now) / 1000)));
    else if (now >= due + (spec.timeoutSec + graceOf(machine)) * 1000) await giveBack(tx, clock, p, r, mayHaveRunOn(`${nodeOf(machine)} did not answer`, machine));
    else await addJob(tx, job.kind, { requestId }, 60);
    return;
  }
  if (!link.capabilities.includes(CAP_GATED_RESUME)) return void (await giveBack(tx, clock, p, r, mayHaveRunOn(`its link dropped, and ${nodeOf(machine)} is too old to keep a command's result`, machine)));
  if (r.taskGated) {
    try {
      const at = await confirmedLocation(tx, r);
      if (machine !== at.machineId || at.linkId !== link.linkId) throw unavailable();
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      return giveBack(tx, clock, p, r, mayHaveRunOn("the original destination cannot be verified", machine));
    }
  }
  // Asking again is safe to repeat: the node answers with the result it kept, and runs nothing.
  const id = runId(requestId);
  await tx`update chat_gated set run_id = ${id}, link_id = ${link.linkId}, sent_ms = ${now}, lost_ms = null, resumed = true where request_n = ${run.request_n}`;
  try {
    await p.link.send(service, team, machine, { t: "gated_resume", id, requestId, timeoutSec: spec.timeoutSec } as never, tx, r.taskGated ? link.linkId : undefined);
  } catch {
    // Dropped again: the next check finds the link it comes back on.
  }
  await addJob(tx, job.kind, { requestId }, spec.timeoutSec + graceOf(machine));
}

/** The commands a link change may have cut off: each is checked now (the follower, on a machine linking again). */
export async function checkMachine(tx: Tx, machineId: string): Promise<void> {
  for (const run of await tx<{ request_n: string }[]>`select request_n from chat_gated where machine_id = ${machineId}`) {
    const requestId = `Q${run.request_n}`;
    // Its waiting check comes forward, so each command has one check at a time; one under way now needs no other.
    const kind = (await get(tx, requestId))?.taskGated ? TASK_CHECK_JOB : GATED_CHECK_JOB;
    const checks = await tx<{ leased: boolean }[]>`select leased_until is not null and leased_until >= now() as leased from jobs
      where kind = ${kind} and data ->> 'requestId' = ${requestId}`;
    if (checks.length === 0) await addJob(tx, kind, { requestId });
    else if (!checks.some((c) => c.leased)) await tx`update jobs set due_at = now() where kind = ${kind} and data ->> 'requestId' = ${requestId}`;
  }
}

/** `chat.fill_expiry`: an approved purchase or secure input past its fill window fails, saying why. */
export async function fillExpiry({ tx, clock, service }: Run, job: Job): Promise<void> {
  const { requestId } = job.data as { requestId: string };
  const r = await get(tx, requestId);
  if (!r || r.state !== "approved" || !(r.purchase || r.secureInput)) return;
  const at = parseMs(r.answeredAt ?? "") ?? 0;
  const now = clock.now();
  if (now - at <= FILL_WINDOW_MINUTES * 60_000) return void (await addJob(tx, FILL_EXPIRY_JOB, { requestId }, Math.ceil((at + FILL_WINDOW_MINUTES * 60_000 - now) / 1000) + 1));
  await change(tx, clock, ports(service), requestId, "approved", (q) => {
    q.state = "failed";
    q.evidence = `expired: not filled within ${FILL_WINDOW_MINUTES} minutes of the approval`;
    q.finishedAt = isoMs(now);
  });
}
