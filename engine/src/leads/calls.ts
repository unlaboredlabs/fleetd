// The lead's channel (the hub's hub/lead_calls): a node's `lead_call` frame, decoded, put down to
// the project its cwd is in and the agent its session is, checked against what that agent may call, answered by the
// area that owns its `op`, and sent back down the same machine's link as `lead_result`.
//
// What the hub keeps in memory, and where it is here:
// - The registry areas register their handlers into at start, keyed by `op`. Here it is OPS, a table in this file
//   that imports each area's handler from that area's directory, so no area writes into another's memory. An op
//   without one is refused as the hub refuses an op nobody registered.
// - The call is answered off the link's frame loop, so a slow call holds up nothing. Here too: the link runs the
//   handler beside its frames and the answer goes out when it's ready, on whichever instance holds the link by
//   then. The calls under way are this instance's (`perInstance`), and a stopping instance waits for them in its
//   drain. The call's attribution is one short transaction; the op opens its own, so one that waits holds none.
// - The reads that put a call down to a project and an agent are the projects, tasks and memory areas'. Here they
//   go through ./ports.ts.
// - Which bot a call comes from is read as the workspace (`callerOf`); everything the call then does, as that bot.
import { clip } from "fleetd/hub/mcp/rpc";
import type { MachineId, ProjectRef, Task } from "fleetd/contracts";
import { DecodeError, decodeLeadCall } from "fleetd/hub/api/decode";
import { launchIds } from "fleetd/hub/executor/launch_call";
import { outsideEveryProject, projectIndexForCwd } from "fleetd/hub/lead_calls/cwd";
import { checkCall, saysWaiting } from "fleetd/hub/lead_calls/policy";
import type { CallerAgent, LeadCall, LeadCaller, LeadCallFrame, LeadResultFrame } from "fleetd/hub/lead_calls/types";
import { leadSource } from "fleetd/hub/chat/history";
import { namedIn, peopleOnly, SETUP_OPS } from "fleetd/hub/projects/people_only";
import { requestId } from "fleetd/hub/tasks/launch";
import { NotImplemented, ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { LeadCallOp } from "fleetd/shared/wire_tags";
import { byBot, bySystem, failure, type NodeHandler, perInstance, type Service, type Tx, viewing } from "../area.ts";
import { triedAgain } from "../db.ts";
import { LEAD_CALLS as ARTIFACT_CALLS } from "../artifacts/lead_calls.ts";
import { LEAD_CALLS as AUTOMATION_CALLS } from "../automations/lead_calls.ts";
import { LEAD_CALLS as BROWSER_CALLS } from "../browser/area.ts";
import { LEAD_CALLS as CHAT_CALLS } from "../chat/lead_calls.ts";
import { LEAD_CALLS as GITHUB_CALLS } from "../github/lead_calls.ts";
import { LEAD_CALLS as DECISION_CALLS } from "../decisions/lead_calls.ts";
import { LEAD_CALLS as MAC_CALLS } from "../machines/area.ts";
import { LEAD_CALLS as MEMORY_CALLS } from "../artifacts/memory_calls.ts";
import { LEAD_CALLS as GOOGLE_CALLS } from "../google/call.ts";
import { LEAD_CALLS as MCP_CALLS } from "../mcp_servers/lead_calls.ts";
import { LEAD_CALLS as ORDER_CALLS } from "../orders/lead_calls.ts";
import { LEAD_CALLS as PERSONAL_CALLS } from "../personal/area.ts";
import { cloudCalls, roomForCall } from "../plugs/leads.ts";
import { LEAD_CALLS as PROJECT_CALLS } from "../projects/area.ts";
import { LEAD_CALLS as TASK_CALLS } from "../tasks/lead_calls.ts";
import { replayLegacySpawn, type SpawnInput } from "../tasks/spawn.ts";
import { wakeMonitor } from "../tasks/tasks.ts";
import { retrySoon } from "../tasks/retry.ts";
import { bindWriterNote } from "../tasks/calls/list.ts";
import { LEAD_CALLS as USAGE_CALLS } from "../tasks/usage/lead_calls.ts";
import { LEAD_CALLS as TRAIN_CALLS } from "../train/lead_calls.ts";
import { LEAD_CALLS as SHARE_CALLS } from "../share_links/area.ts";
import { LEAD_CALLS as VAULT_CALLS } from "../vault/lead_calls.ts";
import { callOrder, TOUCHING_OPS, touched } from "../chat/whom.ts";
import { leadGet } from "./lead_wakes.ts";
import { ports, type WorkspaceProject } from "./ports.ts";
import { agentMessage, agentMessagesCall } from "./dm.ts";
import { mailCall, mailChecks } from "./mail_turn.ts";
import { OwnTurn, queueOwnTurn } from "./own_turn.ts";
import { bindCall, bindLinkedInputs, bindMail, dispatchedRuns, nameCall, type Receipt } from "./requester.ts";
import { refused } from "../train/stranded.ts";
import { keepMonitor, once } from "./once.ts";
import { directTurn } from "../vault/turn_account.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { LEAD_CALLS as REPLY_CALLS, personWaiting } from "./reply.ts";
import { taskMessage } from "./steer.ts";

/**
 * An area's answer to an op, exported by that area as `LEAD_CALLS`: the call's result without its `op` (the dispatch
 * tags it), or a thrown ToolError, which is the call's refusal. It opens its own transactions
 * (`service.db.transaction(team, …)`), so one that waits (on a machine, for a person) holds none meanwhile.
 */
export type LeadOp = (service: Service, team: string, caller: LeadCaller, call: LeadCall) => Promise<Record<string, unknown>>;

/**
 * Chat's `nudge` flags the message the lead's turn ends with, which it takes from `call.source`: the dispatcher names
 * the lead's thread (`lead:<thread>:`, the hub's chat/calls.ts), whose next message to land is that turn's (only a
 * turn's last text posts, as the turn ends). A `source` the lead's own frame carries is never taken.
 */
const nudge: LeadOp = async (service, team, caller, call) => {
  const { source: _given, ...rest } = call as LeadCall & { source?: unknown };
  const lead = caller.agent.kind === "lead" ? await service.db.transaction(team, (tx) => leadGet(tx, caller.projectRef)) : undefined;
  const flag = CHAT_CALLS.nudge;
  if (!flag) throw new NotImplemented("src/chat (nudge)");
  return await flag(service, team, caller, { ...rest, ...(lead === undefined ? {} : { source: leadSource(lead.threadId, "") }) } as LeadCall);
};

const monitorWake: LeadOp = async (service, team, caller, call) => {
  const { threadId, via } = caller;
  if (!threadId || !via) throw new ToolError("forbidden", "Only a session can wake itself.");
  const runId = `${threadId}-monitor-${call.wake}`;
  if (caller.agent.kind === "task" && call.queued === true) {
    const queued = await service.db.transaction(team, async tx => {
      if (!await wakeMonitor(tx, service.clock, { machineId: via, threadId }, String(call.text), runId)) return false;
      await keepMonitor(tx, runId);
      return true;
    });
    if (queued) {
      retrySoon(service, team);
      return { runId };
    }
  }
  const turn = await service.db.transaction(team, tx => directTurn(tx, { machineId: via, threadId }));
  if (turn.wait) throw new ToolError("failed", turn.wait);
  await executors(service).call(team, via, "send", { op: "send", sessionId: threadId, runId, text: String(call.text), ...turn.send }, READ_TIMEOUT_MS);
  return { runId };
};

/** Every op the service answers, each imported from the area that owns it; the others land as one line each. */
export const OPS: { readonly [O in LeadCallOp]?: LeadOp } = { ...ARTIFACT_CALLS, ...AUTOMATION_CALLS, ...BROWSER_CALLS, ...CHAT_CALLS, nudge, monitor_wake: monitorWake, ...DECISION_CALLS, ...GITHUB_CALLS, ...GOOGLE_CALLS, ...MAC_CALLS, ...MCP_CALLS, ...MEMORY_CALLS, ...ORDER_CALLS, ...PERSONAL_CALLS, ...PROJECT_CALLS, ...SHARE_CALLS, ...TASK_CALLS, ...TRAIN_CALLS, ...USAGE_CALLS, ...VAULT_CALLS, task_message: (service, team, caller, call) => taskMessage(service, team, caller, call), agent_message: agentMessage, agent_messages: agentMessagesCall, ...(REPLY_CALLS as { readonly [O in LeadCallOp]?: LeadOp }) };

/** The ops this instance answers: OPS and those plugged in beside them, or a test's own. */
export const leadOps = perInstance((): Map<string, LeadOp> => new Map(Object.entries({ ...OPS, ...cloudCalls() }) as [string, LeadOp][]));

/** The calls a runner's node makes for a session it hosts for an agent on another machine. */
export const HOSTED_OPS: readonly string[] = ["browser_session", "browser_recording_part", "browser_takeover", "browser_signins_get", "browser_signins_put", "vault_fill", "vault_filled", "vault_items"];

/** A screen's own reports, which name it (`sessionId`): answered in its bot's name when its session is no longer an
 * agent of the bot's (its lead started anew), so the screen goes on. */
export const SCREEN_OPS: readonly string[] = ["browser_session", "browser_recording_part", "browser_takeover", "browser_signins_get", "browser_signins_put"];

export const leadBy = (r: ProjectRef) => `lead:${r.machineId}/${r.projectId}`;

const failedHandling = () => new ToolError("failed", "fleetd failed while handling this call", "try again shortly");

const refuse = (detail: string) =>
  new ToolError("invalid", clip(`Invalid lead call: ${detail}`, 1000), "Send the call as its contract has it (LeadCall.json); a node on another fleetd than the workspace's may need updating.");

/** `checked!` on BriefCreateCall, RequestSecretCall and TaskSpawnCall: what the schema can't say. */
function rules(call: Record<string, unknown>): string | undefined {
  switch (call.op) {
    case "brief_create":
      if (call.workstreamId === undefined && call.text === undefined) return "give workstreamId to brief an open workstream, or text to open one";
      if (call.workstreamId !== undefined && call.text !== undefined) return "text opens a workstream; leave it out with workstreamId";
      return undefined;
    case "request_secret":
      if (call.envName !== undefined && !String(call.sink).startsWith("env:") && !String(call.sink).startsWith("order:")) return "only an env: or order: sink has an env name";
      return undefined;
    case "task_spawn":
      if (call.kind === "review" && call.pr === undefined) return "a review task needs --pr <PR URL>";
      if (call.qa === true && call.kind !== "review") return "--qa applies only to --kind review";
      if (call.notDuplicateOf !== undefined && call.notDuplicateWhy === undefined) return "notDuplicateOf needs notDuplicateWhy: one line on why it is different work";
      return undefined;
    default:
      return undefined;
  }
}

/** `frame` with its call decoded against its contract; throws the `invalid` refusal (the hub's lead_calls/decode.ts). */
export function decodeFrame(frame: LeadCallFrame): LeadCallFrame {
  if (typeof frame.cwd !== "string" || !frame.cwd.startsWith("/")) throw refuse("cwd must be an absolute path");
  if (frame.threadId !== undefined && frame.threadId !== null && typeof frame.threadId !== "string") throw refuse("threadId must be a string");
  // A setup call that names what guards people is refused as sent, before its unnamed fields are dropped.
  const sent = frame.call as { op?: unknown } | null | undefined;
  if (typeof sent?.op === "string" && SETUP_OPS.includes(sent.op)) {
    const named = namedIn(sent);
    if (named) throw peopleOnly(named.thing, `${sent.op} has no ${named.field}.`);
  }
  if (sent?.op === "gated_task_run" || sent?.op === "gated_run") {
    if (sent.op === "gated_task_run" && "secretEnv" in sent) throw refuse("linked commands cannot use Vault variables or secretEnv; nothing was requested");
    const fields = ["op", "argv", "reason", "class", "timeoutSec", "workstreamId", ...(sent.op === "gated_task_run" ? ["taskId"] : ["cwd", "secretEnv"])];
    if (Object.keys(sent).some((k) => !fields.includes(k))) throw refuse(`unsupported field on ${sent.op}`);
  }
  if (sent?.op === "task_spawn" && "split" in sent && sent.split !== undefined && sent.split !== null) {
    throw refuse("Resubmit both parts in one prompt with all paths and leave out split.");
  }
  let call: Record<string, unknown>;
  try {
    call = decodeLeadCall(frame.call) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof DecodeError) throw refuse(error.message);
    throw error;
  }
  // An older fleetd package drops the new optional field in decodeLeadCall. The task handler checks it against
  // the authorized target's pending questions, never against the message text.
  if (call.op === "task_message" && sent && "answerTo" in sent) call.answerTo = sent.answerTo;
  if (call.op === "job_run" && sent && "setupSecretName" in sent) call.setupSecretName = sent.setupSecretName;
  const broken = rules(call);
  if (broken) throw refuse(broken);
  const decoded: LeadCallFrame = { id: frame.id, cwd: frame.cwd, call: call as LeadCall };
  if (typeof frame.threadId === "string") decoded.threadId = frame.threadId;
  return decoded;
}

const outsideEvery = (machineId: MachineId, cwd: string, projects: WorkspaceProject[]) => {
  const [message, fix] = outsideEveryProject(
    machineId,
    cwd,
    projects.map((p) => p.workspaceRoot),
  );
  return new ToolError("forbidden", message, fix);
};

const notAnAgent = (threadId: string) =>
  new ToolError("forbidden", `session ${threadId} is neither a bot's lead nor a task, so it can't make fleetd's lead calls`, "a person runs these commands from their own shell; agents use their fleetd tools");

type Attribution = { caller: LeadCaller; call: LeadCall; op: LeadOp };

/** Who a call comes from, and the op that answers it; throws the refusal. */
async function attribute(tx: Tx, service: Service, machineId: MachineId, frame: LeadCallFrame, received?: Receipt): Promise<Attribution | undefined> {
  const seams = ports(service);
  const ops = leadOps(service);
  const name = frame.call.op;
  // A runner's report of a session it hosts for an agent on another machine: answered in that agent's name.
  if (HOSTED_OPS.includes(name) && frame.threadId !== undefined) {
    const hosted = await seams.hosts.hosted(tx, machineId, frame.threadId);
    const op = ops.get(name);
    if (hosted && op) {
      const call: LeadCall = name === "browser_session" ? { ...frame.call, threadId: hosted.threadId } : frame.call;
      const caller: LeadCaller = { by: leadBy(hosted.projectRef), projectRef: hosted.projectRef, agent: hosted.agent, threadId: hosted.threadId };
      // Its turn is on the machine its own thread runs on, not on the one that hosts the session.
      if (mailChecks(name)) await bindMail(tx, caller);
      return { caller: { ...caller, via: machineId }, call, op };
    }
  }
  const thread = frame.threadId === undefined ? undefined : { machineId, threadId: frame.threadId };
  // Pipeline machine projects + agent directory lookup together in one round trip.
  const [projects, initial] = await Promise.all([
    seams.projects.on(tx, machineId),
    thread ? seams.directory.agentOf(tx, thread) : Promise.resolve(undefined),
  ]);
  let foundThread = initial;
  const agentOf = () => {
    if (!thread) return undefined;
    if (!foundThread) throw notAnAgent(thread.threadId);
    return foundThread;
  };
  // A screen's report from a session that is no agent now (a lead session before the bot's current one): the
  // screen's, in its bot's name, as long as the screen is that session's own on this machine.
  if (SCREEN_OPS.includes(name) && thread && !foundThread) {
    const screen = await seams.hosts.screen(tx, machineId, thread.threadId, (frame.call as { sessionId?: unknown }).sessionId);
    const op = ops.get(name);
    if (screen && op) return { caller: { by: leadBy(screen.projectRef), projectRef: screen.projectRef, agent: screen.agent, threadId: screen.threadId, via: machineId }, call: frame.call, op };
  }
  if (thread && !foundThread && machineId !== RUNNER_ID && (name === "task_list" || name === "artifact_read")) {
    const [reserved] = await tx`select 1 from thread_accounts where machine_id = ${machineId} and thread_id = ${thread.threadId}`;
    if (reserved) {
      const starting = await tx<{ data: Task }[]>`
        select t.data from tasks t join leases l on l.name = 'start:T' || t.n::text
        where t.machine_id = ${machineId} and t.state = 'queued' and l.expires_at >= now()`;
      if (starting.some(({ data }) => launchIds(machineId, requestId(data, [String(data.attempt)])).sessionId === thread.threadId)) return undefined;
      foundThread = await seams.directory.agentOf(tx, thread);
    }
  }
  // The project whose workspace holds the cwd, else the calling session's own: a writer works in a worktree outside
  // every workspace, so its calls are known by the session the node put them down to. A task's session this machine
  // runs for a bot on another machine (fleetd's computers, for a bot on a person's own) works for that bot, and so does
  // a lead's session moved there while its bot's machine is down.
  const i = projectIndexForCwd(
    projects.map((p) => p.workspaceRoot),
    frame.cwd,
  );
  let projectRef: ProjectRef;
  if (i !== undefined) projectRef = { machineId, projectId: (projects[i] as WorkspaceProject).projectId };
  else {
    const found = agentOf();
    const own = found?.projectRef;
    const elsewhere = (found?.agent.kind === "task" || found?.agent.kind === "lead") && own?.machineId !== machineId;
    if (!own || (!elsewhere && (own.machineId !== machineId || !projects.some((p) => p.projectId === own.projectId)))) throw outsideEvery(machineId, frame.cwd, projects);
    projectRef = own;
  }
  const op = ops.get(name);
  if (!op) throw new ToolError("forbidden", "this workspace does not take lead-side calls yet", "carry on without this call and say so in your result");
  // Fails closed: an unknown session, or one acting on another project than its own, is refused.
  const found = agentOf();
  let agent: CallerAgent = { kind: "person" };
  if (found) {
    if (found.projectRef.machineId !== projectRef.machineId || found.projectRef.projectId !== projectRef.projectId) {
      throw new ToolError(
        "forbidden",
        `this session works for bot ${found.projectRef.machineId}/${found.projectRef.projectId}, not for the bot its working directory is in`,
        "act only on your own bot, from its workspace",
      );
    }
    agent = found.agent;
  }
  checkCall(agent, frame.call);
  const caller: LeadCaller = { by: leadBy(projectRef), projectRef, agent, via: machineId };
  if (frame.threadId !== undefined) caller.threadId = frame.threadId;
  if (["gated_task_run", "task_spawn", "task_message", "change_enqueue", "review_choose", "review_plan", "automation_create", "automation_update", "automation_delete", "project_setup", "remember", "forget", "memory_read", "personal_computer"].includes(name)) await bindCall(tx, caller, received, name);
  if (name === "brief_create") nameCall(caller, received);
  if (name === "google_tool" || mailChecks(name)) await bindMail(tx, caller, received);
  return { caller, call: frame.call, op };
}

/**
 * `attribute` in a transaction that sees every bot: until it has answered, nothing says which bot is asking. A call
 * without a session is anyone's at that computer's shell, so nobody is named, and a limited bot's folder is none.
 */
const callerOf = (service: Service, team: string, machineId: MachineId, frame: LeadCallFrame, received?: Receipt) =>
  viewing(frame.threadId === undefined ? undefined : bySystem("a computer's call says its folder and its session, and which bot that is has to be found"), () =>
    service.db.transaction(team, (tx) => attribute(tx, service, machineId, frame, received)),
  );

type Detail = { note?: Awaited<ReturnType<typeof bindWriterNote>> };

export async function recoverSpawn(service: Service, team: string, machineId: MachineId, sent: LeadCallFrame) {
  const frame = decodeFrame(sent);
  const found = await callerOf(service, team, machineId, frame);
  if (!found || found.call.op !== "task_spawn" || found.caller.agent.kind !== "lead") return;
  const { projectRef } = found.caller;
  return await viewing(byBot(projectRef), () => replayLegacySpawn(service, team, projectRef, found.call as unknown as SpawnInput));
}

/** What `caller`'s call does, as its bot: it sees what the bot does. */
async function run(service: Service, team: string, frame: LeadCallFrame, { caller, call, op }: Attribution, resent: boolean, received?: Receipt, detail?: Detail): Promise<Record<string, unknown>> {
  roomForCall(service, team, frame.call.op);
  await bindLinkedInputs(service, team, caller);
  if (mailChecks(call.op)) await service.db.transaction(team, (tx) => mailCall(tx, caller, call));
  if (detail && call.op === "task_list" && !resent) {
    const note = await bindWriterNote(service, team, caller, call, received);
    detail.note = note && (() => viewing(byBot(caller.projectRef), note));
  }
  const done = await op(service, team, caller, call).catch(async (error: unknown) => {
    if (error instanceof OwnTurn) await queueOwnTurn(service, team, caller, error);
    const refusedSpawn = call.op === "task_spawn" && error instanceof ToolError && error.code === "forbidden";
    if (refusedSpawn && caller.agent.kind === "lead") {
      const runs = dispatchedRuns(caller);
      await service.db.transaction(team, (tx) => refused(tx, caller.projectRef, service.clock.now(), runs, call))
        .catch((cause: unknown) => console.warn(`lead call ${call.op}: could not retain a refused follow-up: ${failure(cause)}`));
    }
    throw error;
  });
  // What the lead's turn did for an order says whom its chat messages are for (src/chat/whom.ts).
  if (caller.agent.kind === "lead" && TOUCHING_OPS.includes(frame.call.op)) {
    await service.db
      .transaction(team, async (tx) => {
        const order = await callOrder(tx, frame.call as unknown as Record<string, unknown>, done);
        if (order !== undefined) await touched(tx, caller.projectRef, order, service.clock.now());
      })
      .catch((e: unknown) => console.warn(`lead call ${frame.call.op}: its order not noted for the chat: ${failure(e)}`));
  }
  if (caller.agent.kind !== "lead" || !saysWaiting(frame.call.op)) return done;
  const waiting = await service.db
    .transaction(team, (tx) => personWaiting(tx, caller, service.clock.now()))
    .catch((e: unknown) => void console.warn(`lead call ${frame.call.op}: who waits not read: ${failure(e)}`));
  return waiting === undefined ? done : { ...done, personWaiting: waiting };
}

/** The answer to a call from `machineId`'s node in `team`: its result tagged with its op, or its refusal. */
export async function answer(service: Service, team: string, machineId: MachineId, sent: LeadCallFrame, received?: Receipt, detail?: Detail): Promise<LeadResultFrame> {
  const { id } = sent;
  try {
    const frame = decodeFrame(sent);
    const lookup = () => callerOf(service, team, machineId, frame, received);
    const deadline = performance.now() + 25_000;
    let attribution = await lookup();
    for (let delay = 50; !attribution; delay = Math.min(1000, delay * 2)) {
      if (performance.now() >= deadline) throw new ToolError("failed", "The task is still starting.", "Retry this read once the task has started.");
      await Bun.sleep(delay);
      attribution = await lookup();
    }
    const { caller, call, op } = attribution;
    const done = await viewing(frame.threadId === undefined ? undefined : byBot(caller.projectRef), () => run(service, team, frame, { caller, call, op }, sent.resent === true, received, detail));
    return { id, result: { ...done, op: frame.call.op } };
  } catch (error) {
    if (error instanceof ToolError) return { id, error: error.toJSON() };
    // It wrote to a bot its own doesn't see: the same as to one that isn't there.
    if ((error as { errno?: unknown } | null)?.errno === "42501" && failure(error).includes("row-level security")) {
      console.error(`lead call ${sent.call?.op} refused by a row rule: ${failure(error)}`);
      return { id, error: new ToolError("not_found", "That isn't there.", "Read the list again: it was removed, or was never there.").toJSON() };
    }
    // A call whose handler reaches a part the service doesn't have can never work here: say what, so the agent stops retrying.
    if (error instanceof NotImplemented) return { id, error: new ToolError("failed", error.message, "carry on without this call and say so in your result").toJSON() };
    console.error(`lead call ${sent.call?.op} failed: ${error instanceof Error ? error.message : String(error)}`);
    return { id, error: failedHandling().toJSON() };
  }
}

/** The calls this instance is answering. */
const underway = perInstance(() => new Set<Promise<void>>());

/**
 * The link's `lead_call`: answered off the frame loop (the link runs it beside its frames), and sent back as
 * `lead_result` down the machine's link. Resolves once the answer is sent, so the link counts the call under way
 * until then.
 */
export const onLeadCall: NodeHandler = (from, frame, service) => {
  const sent = frame as unknown as LeadCallFrame;
  const received: Receipt | undefined = from.link === undefined ? undefined : { link: from.link, runs: from.runs ?? [], turn: from.turn ?? [] };
  // A call its node sent again (a hand-over cut the first) gets the first's answer: ./once.ts.
  const detail: Detail = {};
  // A transaction of it that lost a deadlock runs again (`triedAgain`): the agent isn't told of a failure that passed.
  const work = triedAgain(() => once(service, from.team, from.machine, sent, () => answer(service, from.team, from.machine, sent, received, detail)))
    .then(async (reply) => {
      if (detail.note && "result" in reply) {
        const note = await detail.note();
        if (note) reply.result.next = [reply.result.next, note].filter(Boolean).join(" ");
      }
      return ports(service).link.send(service, from.team, from.machine, { t: "lead_result", ...reply } as never);
    })
    .catch((error: unknown) => {
      // The link dropped meanwhile: the node asks again on its next link, as it does on the hub.
      console.error(`lead call ${sent.call?.op}: the answer didn't reach ${from.machine}: ${error instanceof Error ? error.message : String(error)}`);
    });
  const calls = underway(service);
  const tracked = work.finally(() => calls.delete(tracked));
  calls.add(tracked);
  return tracked;
};

/** A stopping instance answers the calls it took before it closes the links. */
export async function drainCalls(service: Service): Promise<void> {
  await Promise.all([...underway(service)]);
}
