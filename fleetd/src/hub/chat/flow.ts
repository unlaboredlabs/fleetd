// The chat's moving parts over the hub: a human's message reaches the project's
// lead (a new turn when it is idle, joined to its turn when it is working, held while it starts), each lead turn's
// message lands as its turn ends, the project's past is read in once, and the needs-you state follows.
import { HOSTED_ID, hostedGone } from "../hosted_gone/index.ts";
import type {
  ChatDelivery,
  ChatMessage,
  ChatReplyTo,
  ChatSendInput,
  ChatSendOutput,
  ChatStopInput,
  ChatStopOutput,
  HubEvent,
  HubEventType,
  LeadText,
  MachineId,
  PersonRef,
  ProjectChatState,
  ProjectRef,
  ProjectStopInput,
  ProjectStopOutput,
  ThreadRef,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { type RunInfo, runActive } from "../../shared/sessions.ts";
import { endedTurnInputs } from "../../shared/turn_inputs.ts";
import { zone } from "../attention/index.ts";
import { chipCatalog, chipError } from "../../shared/model_chips.ts";
import { isHuman, requireRole } from "../api/grants.ts";
import { beforeHello } from "../projects/hello.ts";
import { offered } from "../projects/picks.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { approvals, openRequests, projectOf } from "../approvals/index.ts";
import { chatItem } from "../approvals/outcome.ts";
import { readRequest } from "../approvals/store.ts";
import { ExecutorError } from "../executor/error.ts";
import { executors } from "../executor/index.ts";
import { fromExecutor, READ_TIMEOUT_MS } from "../executor/rules.ts";
import { interruptNow } from "../executor/projects.ts";
import * as attachments from "../intake/attachments.ts";
import { LEAD_FRESH_AFTER_MS, leads, RECENT_CHAT_ROWS } from "../leads/index.ts";
import { archivedNote } from "../leads/lead_wakes.ts";
import { CONNECT_MODEL, noModelOnSaid } from "../leads/placement.ts";
import { leadWiring } from "../leads/ports.ts";
import { itemLine } from "../leads/recap.ts";
import { leadEventsRef } from "../leads/start_retry.ts";
import { type StoredLead, threadMachineOf, threadOf } from "../leads/stored.ts";
import { requireHuman } from "../leads/seams.ts";
import { ofPerson, setZone, stamp } from "../leads/zone.ts";
import { mcpServers } from "../mcp_servers/index.ts";
import { allowPasted } from "../project_lead/tools.ts";
import { actorOf, botOf } from "../audit/record.ts";
import { auditLog } from "../audit/store.ts";
import { people, roster, writer as writerName } from "../people/store.ts";
import { prompts, type PromptSet } from "../prompts/store.ts";
import { type SendResult, writeQueue } from "../queue/index.ts";
import { descriptionOf } from "../skills/frontmatter.ts";
import { Skills } from "../skills/index.ts";
import { bindInput, recoveryQuestions, sentInput } from "../leads/inputs.ts";
import { latestRun, sendRunId, turnRefusal } from "../executor/sessions.ts";
import { turnPayer } from "../leads/payer.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { TaskRecords } from "../tasks/records.ts";
import { usageContinueId } from "../usage/service.ts";
import { usage } from "../usage/wire.ts";
import { stampClosed, stampLatest } from "./closed.ts";
import { completedRuns, isReplyOf, leadMessages, leadSource, leadText, replyHash, replyIds, replyTurn, madeUpAt, madeUpLine, order, question, said, steer, type ThreadMessage, turnTexts } from "./history.ts";
import { AGENT_PER_MINUTE, chat, type NewMessage } from "./index.ts";
import { listedFor } from "./listed.ts";
import { parts as partsOf, unshown as unshownBlocks } from "./parts.ts";
import { asksQuestion, type Reach } from "./rules.ts";
import { OFFER_SOURCE, offerOptions, tapped } from "../watchers/checkin.ts";
import { stopOrder } from "./stop.ts";
import { connectedWake, forLead, githubConnectedWake, interruptedLine, stopKept, stopLine } from "./lead_text.ts";
import { githubApps } from "../github_app/index.ts";
import * as repos from "../repos/store.ts";
import { repoKeyOf } from "../../shared/git_host.ts";
import { type ConnectAsk, CONNECTS } from "../../../../app/desktop/src/shared/contracts/connect.ts";
import { announceMention, resolveMentions } from "./mentions.ts";
import { standing, dropFact, reconcileAsks } from "./asks.ts";
import { dueAskOf, interruptedLeft, interrupting, openFor, othersGoOn, unanswered, unansweredLater } from "./unanswered.ts";
import { addressedIds, answerIds, answerMarker, answerQuote, markAnswers } from "./answers.ts";
import { answerFinder } from "./stored_answers.ts";
import { askExpired, checkOwed, resumeOwed } from "../leads/owed.ts";
import { recoveryExpired, withRecovery } from "../leads/stalled.ts";
import { againLine, isResend } from "./resend.ts";
import { requestFor } from "./whom.ts";
import { settingsPath } from "../../shared/settings_path.ts";

export { forLead, stopLine } from "./lead_text.ts";

/** How long the history read waits for the lead's session on its machine before reading without its messages. */
const LEAD_READ_WAIT_MS = 5000;
/** How long a machine that came online gets for the hub's subscription to its node before its leads' missed replies are read. */
const LINK_WAIT_MS = 30_000;
/** Held messages are tried again this often, besides on a lead starting and its machine coming online. */
const HELD_RETRY_MS = 60_000;

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

export function leadThread(hub: Hub, r: ProjectRef): ThreadRef | undefined {
  const lead = leads(hub).records.leadGet(r);
  return lead ? threadOf(lead) : undefined;
}

/** The run of a thread.failed the stall watchdog appended (watchdog/index.ts), or undefined for any other event. */
const stalledRunOf = (e: HubEvent | undefined): string | undefined => {
  const data = e?.data as { reason?: unknown; runId?: unknown } | undefined;
  return data?.reason === "stalled" && typeof data.runId === "string" ? data.runId : undefined;
};

/**
 * The run of each thread the stall watchdog last stopped, by thread: read once from the log, then kept as its stalls are
 * appended.
 */
class Stalls {
  private readonly run = new Map<string, string | null>();
  constructor(private readonly hub: Hub) {
    events(hub).subscribe((e) => {
      const run = e.type === "thread.failed" ? stalledRunOf(e) : undefined;
      if (run !== undefined && e.machineId !== undefined && e.threadId !== undefined) this.run.set(`${e.machineId}/${e.threadId}`, run);
    });
  }

  of(thread: ThreadRef): string | undefined {
    const k = `${thread.machineId}/${thread.threadId}`;
    if (!this.run.has(k)) this.run.set(k, stalledRunOf(events(this.hub).latestOf("thread.failed", thread)) ?? null);
    return this.run.get(k) ?? undefined;
  }
}
const stalls = (hub: Hub) => hub.area("chat_stalls", (h) => new Stalls(h));

/**
 * Whether the thread is mid-turn: running, or held on a permission prompt. Never a run the stall watchdog stopped: its
 * node may never end it (a claude frozen, a host that lost the run), and the chat must not say "working" for ever.
 */
const midTurn = (hub: Hub, thread: ThreadRef) => {
  const status = store(hub).threadGet(thread)?.thread.status;
  if (status !== "running" && status !== "waiting") return false;
  const run = latestRun(hub, thread)?.runId;
  return run === undefined || stalls(hub).of(thread) !== run;
};

/**
 * Whether the project's lead is mid-turn, as its thread last said. A prompt holds the turn, not ends it: when the hub
 * answers it the run goes on with no thread event, so a prompt that read as idle stayed idle until the turn's next
 * event (2026-11-11).
 */
export const leadWorking = (hub: Hub, r: ProjectRef) => {
  const thread = leadThread(hub, r);
  return thread !== undefined && midTurn(hub, thread);
};

/** Whether the project's lead's computer is asleep (a hosted lead's, as its thread last said), and so not mid-turn. */
export const leadAsleep = (hub: Hub, r: ProjectRef) => {
  const thread = leadThread(hub, r);
  return thread !== undefined && store(hub).threadGet(thread)?.thread.asleep === true && !midTurn(hub, thread);
};

/**
 * When each lead's latest run ended, on the hub's own clock (when the hub appended its end), by thread: read once from
 * the log, then kept as ends are appended. Never the node's time, which may run behind the hub's: a quiet turn that
 * ended after a message must never read as older than it.
 */
class LeadEnds {
  private readonly at = new Map<string, number | null>();
  constructor(private readonly hub: Hub) {
    events(hub).subscribe((e) => {
      if (RUN_ENDS.includes(e.type) && e.machineId !== undefined && e.threadId !== undefined) this.at.set(`${e.machineId}/${e.threadId}`, nowMs(hub.clock));
    });
  }

  of(r: ProjectRef, thread: ThreadRef): number | undefined {
    const k = `${thread.machineId}/${thread.threadId}`;
    if (!this.at.has(k)) this.at.set(k, events(this.hub).appendedMs(r, thread, RUN_ENDS) ?? null);
    return this.at.get(k) ?? undefined;
  }
}
const leadEnds = (hub: Hub) => hub.area("chat_lead_ends", (h) => new LeadEnds(h));

/** A lead with no turn end kept (none yet, no lead, or one past the log's retention): idle since before any message. */
export const IDLE_SINCE_EVER = isoMs(0);

/**
 * When the project's lead's latest turn ended, while it isn't mid-turn, on the hub's clock; IDLE_SINCE_EVER when none is
 * kept. The apps take a person's message from before it as one a turn had, answered or not, so the bot leaves the
 * reply's place; one after it, past ten minutes, as one the lead never started on.
 */
export const leadIdleAt = (hub: Hub, r: ProjectRef): string | undefined => {
  const thread = leadThread(hub, r);
  if (thread === undefined) return IDLE_SINCE_EVER;
  if (midTurn(hub, thread)) return undefined;
  const ms = leadEnds(hub).of(r, thread);
  return ms === undefined ? IDLE_SINCE_EVER : isoMs(ms);
};

type ChatStateBatch = ReturnType<ReturnType<typeof chat>["stateBatch"]>;

/** The project's chat state, as the lead's thread says it now. */
export const chatState = (
  hub: Hub,
  r: ProjectRef,
  pre?: {
    thread?: ThreadRef | null;
    threadState?: { status?: string; asleep?: boolean } | null;
    batch?: ChatStateBatch;
  },
): ProjectChatState => {
  const thread = pre && "thread" in pre ? (pre.thread ?? undefined) : leadThread(hub, r);
  const working =
    thread !== undefined &&
    (pre && "threadState" in pre
      ? (pre.threadState?.status === "running" || pre.threadState?.status === "waiting") && midTurn(hub, thread)
      : midTurn(hub, thread));
  const asleep =
    thread !== undefined &&
    !working &&
    (pre && "threadState" in pre ? pre.threadState?.asleep === true : store(hub).threadGet(thread)?.thread.asleep === true);
  const idleAt =
    thread === undefined
      ? IDLE_SINCE_EVER
      : working
        ? undefined
        : (() => {
            const ms = leadEnds(hub).of(r, thread);
            return ms === undefined ? IDLE_SINCE_EVER : isoMs(ms);
          })();
  return chat(hub).state(r, working, asleep, idleAt, pre?.batch);
};

/** The project's chat state, announced as `chat.waiting` when it changed. */
export function state(hub: Hub, r: ProjectRef): ProjectChatState {
  const s = chatState(hub, r);
  chat(hub).tellState(s);
  return s;
}

/** At most `ms` for `p`; undefined after. */
function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Every record of the project's past, as chat messages. */
async function past(hub: Hub, r: ProjectRef): Promise<NewMessage[]> {
  const out: NewMessage[] = [];
  const orders = leads(hub).records.workstreamsList({ projectRef: r, limit: 500 });
  for (const w of orders) out.push(...order(w));
  const ids = new Set(orders.map((w) => w.workstreamId));
  for (const row of hub.db.all<{ n: number; workstream_id: string; data: string }>("SELECT n, workstream_id, data FROM steers ORDER BY n")) {
    if (!ids.has(row.workstream_id)) continue;
    try {
      const m = steer(row.n, JSON.parse(row.data));
      if (m) out.push(m);
    } catch {
      // A row that doesn't read is left out, as the Rust read skips it.
    }
  }
  // The retired questions tool's rows, kept as they were.
  for (const row of hub.db.all<{ data: string }>("SELECT data FROM legacy_asks")) {
    try {
      const v = JSON.parse(row.data) as { projectRef?: ProjectRef } & Record<string, unknown>;
      if (v.projectRef?.machineId === r.machineId && v.projectRef?.projectId === r.projectId) out.push(...question(v));
    } catch {
      // As above.
    }
  }
  const thread = leadThread(hub, r);
  if (thread) {
    const read = await within(turnsOf(hub, thread), LEAD_READ_WAIT_MS);
    if (read && leadProject(hub, thread) && !leads(hub).records.handingOff(r)) out.push(...leadMessages(thread.threadId, read.messages, read.completed));
  }
  return out;
}

/** The lead session's messages and the runs that completed, the ones whose last text posts; undefined unread. */
async function turnsOf(
  hub: Hub,
  thread: ThreadRef,
): Promise<{ messages: ThreadMessage[]; runs: RunInfo[]; completed: ReadonlySet<string>; going: boolean } | undefined> {
  const views = executors(hub).views;
  const [messages, runs] = await Promise.all([views.messages(thread), views.runs(thread)]).catch(() => [undefined, undefined]);
  return messages && runs ? { messages, runs, completed: completedRuns(runs), going: runs.some((r) => runActive(r.status)) } : undefined;
}

/**
 * Where the person's message stood when the lead's turn wrote `text`, from its run: its send in this session
 * (`chat:<id>`), or another run its dispatch was bound to (`bound`, a fresh session's launch), of the node's own stamps
 * in the order it took them: `waiting` when that run hadn't yet started or joined the turn then; `in` when it is the
 * text's run or one a chain of steers carried on into it, or it was still going when the text was written; `earlier`
 * when it had already ended (a steered one, when the last run of its chain had). A chain that leaves the runs read, a
 * run with no stamp of its end, or a send this session has no run for (another session's, a message from before) is no
 * evidence: undefined, read as one in the turn. Any of its runs in the text's turn (an ask's run that took it in, bound
 * `asked`) puts it `in`. `checked`: whether a turn's end checked the message (asks.ts facts).
 */
export function reachOf(
  thread: ThreadRef,
  runs: RunInfo[],
  text: ThreadMessage | undefined,
  checked?: (person: ChatMessage) => boolean,
): (person: ChatMessage, bound?: string[]) => Reach {
  const written = text ? parseMs(text.createdAt) : undefined;
  return (person, bound = []) => {
    if (written === undefined || person.author !== "human") return undefined;
    const ids = [sendRunId(thread, `chat:${person.messageId}`), ...bound];
    const run = runs.find((r) => ids.includes(r.id));
    if (!run) return undefined;
    if (runs.some((r) => ids.includes(r.id) && sameTurn(runs, r.id, text?.runId))) return "in";
    const started = run.startedAt === undefined ? undefined : parseMs(run.startedAt);
    if (started === undefined || started >= written) return "waiting";
    // A steered run goes on in its successor: where the chain's last run stands is where the message does.
    let last: RunInfo | undefined = run;
    for (let i = 0; last?.supersededBy !== undefined && last.supersededByStop !== true && i <= runs.length; i++) {
      const next: string = last.supersededBy;
      last = runs.find((r) => r.id === next);
    }
    if (!last) return undefined;
    const ended = last.endedAt === undefined ? undefined : parseMs(last.endedAt);
    if (ended === undefined) return runActive(last.status) ? "in" : undefined;
    if (ended >= written) return "in";
    // A turn that ended before this one wrote, but whose end no unanswered check has read for the message yet
    // (`checked`): this unrelated turn's text doesn't answer it.
    return checked === undefined || checked(person) ? "earlier" : "unchecked";
  };
}

/**
 * Whether the run `run` wrote in the turn that `first` began: it is that run, or one a chain of steers (never a Stop)
 * carried `first` on into, as a Codex turn closes each run when it takes a steer and goes on in the next.
 */
export function sameTurn(runs: RunInfo[], first: string, run: string | undefined): boolean {
  return turnIncludes(runs, first, (id) => id === run);
}

function turnIncludes(runs: RunInfo[], first: string, matches: (id: string) => boolean): boolean {
  let id: string | undefined = first;
  for (let i = 0; id !== undefined && i <= runs.length; i++) {
    if (matches(id)) return true;
    const at = runs.find((x) => x.id === id);
    id = at?.supersededByStop === true ? undefined : at?.supersededBy;
  }
  return false;
}

/**
 * The person's open messages the lead's turn held when it failed before it replied (`runId`, the run that failed), each
 * marked with that run (`turnFailed`): the chat's line told the person to send it again, so nothing asks the lead for it
 * after, and no restart or replacement carries it. A message is held by its send in this session, a run its dispatch
 * was bound to (a fresh session's launch, a replacement's recovery), or a run a chain of steers carried on into the
 * failed one, as a Codex turn closes each run when it takes a steer. Read from the node's runs alone; with none read,
 * only a message the failed run itself took in.
 */
export function failedHeld(hub: Hub, r: ProjectRef, thread: ThreadRef, runId: string): Promise<void> {
  return withHeldByRun(hub, r, thread, runId, (held) => {
    for (const message of held) chat(hub).setTurnEnd(message, { turnFailed: runId });
  });
}

export async function withHeldByRun(hub: Hub, r: ProjectRef, thread: ThreadRef, runId: string, take: (held: ChatMessage[], turn: Set<string> | undefined) => void): Promise<void> {
  // Those open as it failed, each at its attempt then: one sent again while the runs are read is a new attempt, which
  // this failure never marks.
  const attempts = new Map(chat(hub).open(r).map((m) => [m.messageId, resends(hub).get(m.messageId) ?? 0]));
  if (!attempts.size) return take([], new Set([runId]));
  const runs = await executors(hub).views.runs(thread).catch(() => undefined);
  if (hub.shutdown.signal.aborted) return;
  const turn = endedTurnInputs(runs ?? [], runId);
  const c = chat(hub);
  const bound = c.runsBound(r, [...attempts.keys()]);
  const held = [...attempts.keys()].filter((id) => {
    const ids = [sendRunId(thread, `chat:${id}`), ...(bound.get(id) ?? [])];
    return ids.some((run) => turn.has(run));
  });
  const open = c.open(r).filter((m) => held.includes(m.messageId) && attempts.get(m.messageId) === (resends(hub).get(m.messageId) ?? 0));
  if (!held.length || open.length) take(open, runs ? turn : undefined);
}

/** Reads the project's past into its chat, once. */
export const ensure = (hub: Hub, r: ProjectRef) => chat(hub).readHistory(r, () => past(hub, r));

const waitingReason = (e: ToolError) => (e.fix ? `${e.message} ${e.fix}` : e.message);

const refusedWith = (message: string, fix: string) => new ToolError("forbidden", message, fix);

/** Who writes a message, from the key, never from the text. */
type Writer = { author: "human" | "agent"; by: string; person?: ChatMessage["person"]; client?: ChatMessage["client"] };

/**
 * The author is the key's: a human key writes as the human, from the app unless it says otherwise; any other key as
 * an agent, by the key's name. A message sent from inside a fleetd session (`session`) is an agent's whatever key it
 * holds, and the project's own lead and tasks are refused, so they talk through their fleetd tools and never wake
 * their lead through its chat. `session` is the caller's own report: the key decides.
 */
function writerOf(hub: Hub, caller: Caller, input: ChatSendInput): Writer {
  const r = input.projectRef;
  if (input.session !== undefined) {
    if (leadThread(hub, r)?.threadId === input.session) {
      throw refusedWith(
        "This bot's lead can't write to its own chat.",
        "What you write in your turn is your chat message; talk to your agents with message_agent.",
      );
    }
    const task = TaskRecords.byThreadId(hub.db.conn, input.session);
    if (task && same(task.task.projectRef, r)) {
      throw refusedWith("A task can't write to its own lead's chat.", "Tell your lead through your fleetd tools: report, or ask_lead.");
    }
    if (isHuman(caller)) {
      throw refusedWith("An agent's session can't write as the human.", "Write with an agent key of your own: fleetd workspace key create --agent <name>.");
    }
  }
  if (isHuman(caller)) {
    return { author: "human", by: caller.name, ...(caller.person ? { person: caller.person } : {}), client: input.client ?? "app" };
  }
  return { author: "agent", by: caller.name };
}

/**
 * `chat_send`: a message is stored at once, held until it is in the lead's session, then sent. The same
 * clientRequestId returns the stored message, and tries again to send it if it has not gone yet.
 */
export async function send(hub: Hub, caller: Caller, input: ChatSendInput): Promise<ChatSendOutput> {
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  if (input.text === "" && !(input.attachments?.length ?? 0)) throw new ToolError("invalid", "text is empty: write something, or attach a file");
  const project = store(hub).projectGet(r);
  if (!project) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, "Pick a bot from fleetd_status.");
  const archived = archivedNote(hub, r);
  if (archived) throw new ToolError("invalid", archived.message, archived.fix);
  if (r.machineId === HOSTED_ID) {
    const gone = hostedGone(hub, r);
    throw new ToolError("invalid", gone.message, gone.fix);
  }
  const writer = writerOf(hub, caller, input);
  const tz = writer.author === "human" && input.tz !== undefined ? zone(input.tz) : undefined;
  // Keep the device's zone for interpreting this person's messages and stamping new schedules; existing schedules stay in theirs.
  if (tz !== undefined) setZone(hub.db, writer.person?.personId, tz);
  const now = input.now === true;
  if (now && writer.author !== "human") {
    throw refusedWith("Only a person can stop the lead's step.", "Send it without now: the lead reads it at its next step.");
  }
  if ((input.mentions?.length ?? 0) > 0 && writer.author !== "human") {
    throw refusedWith("Only a person can mention bots or teammates in chat.", "A bot's lead texts another bot's lead with project_message instead.");
  }
  const ids = input.attachments ?? [];
  const request = `${caller.keyId}:${input.clientRequestId}`;
  let message = chat(hub).byRequest(r, request);
  if (!message && writer.author === "human") {
    const again = resent(hub, r, input, writer.person?.personId);
    if (again !== undefined) return sendAgain(hub, r, again, request);
  }
  if (!message) {
    if (input.chips?.length) {
      if (writer.author !== "human") throw new ToolError("forbidden", "Only a person can send model chips.");
      const models = chipCatalog(offered(hub));
      let previousEnd = 0;
      for (const chip of input.chips) {
        const problem = chipError(chip, models);
        if (problem) throw new ToolError("invalid", problem, "Pick a model, effort and speed from ai_chip_catalog.");
        if (chip.start === undefined && chip.end === undefined) continue;
        if (chip.start === undefined || chip.end === undefined || chip.start < previousEnd || chip.start >= chip.end || chip.end > input.text.length) {
          throw new ToolError("invalid", "Model chips must appear in order inside the message text.");
        }
        previousEnd = chip.end;
      }
    }
    const resolved = resolveMentions(hub, caller, r, writer.author, writer.person?.personId, input.mentions);
    if (writer.author === "agent" && !chat(hub).allowAgent(caller.keyId)) {
      throw new ToolError("invalid", `This key wrote ${AGENT_PER_MINUTE} chat messages in the last minute.`, "Wait a minute, and put what you have in one message.");
    }
    attachments.check(hub, caller, ids);
    await ensure(hub, r);
    // Only a lead message of this chat, or the person's own, is answered; any other names nothing, and the text goes
    // as it is. A tap on a check-in offer's button answers that offer, so the lead reads what the person said yes to.
    const tap = writer.author === "human" && input.replyTo === undefined ? offerTapped(hub, r, input.text) : undefined;
    const answered = input.replyTo ? repliedIn(hub, { projectRef: r, author: writer.author, replyTo: input.replyTo, ...(writer.person ? { person: writer.person } : {}) }) : tap?.message;
    const replyTo = answered ? (input.replyTo ?? tap?.replyTo) : undefined;
    // A link the person wrote is a site they gave their project: allowed before its lead reads the message.
    if (writer.author === "human") allowPasted(hub, r, input.text, writer.by);
    const added = chat(hub).add(r, {
      author: writer.author,
      text: input.text,
      attachments: attachments.refs(hub, ids),
      skills: input.skills ?? [],
      request,
      by: writer.by,
      ...(writer.person ? { person: writer.person } : {}),
      ...(writer.client ? { client: writer.client } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(resolved.mentions ? { mentions: resolved.mentions } : {}),
      ...(input.chips?.length ? { chips: input.chips } : {}),
      delivery: "queued",
      held: true,
    });
    // The project's from now on, so the unused-upload cleanup keeps them and the chat can show them.
    if (added.created) {
      attachments.claim(hub, ids, r);
      if (resolved.notifyPeople.length > 0) announceMention(hub, r, added.message, writer.person, writer.by, resolved.notifyPeople);
    }
    message = added.message;
  }
  const starting = leads(hub).heldStart(r);
  if (starting) {
    await starting;
    message = chat(hub).byId(message.messageId) ?? message;
  }
  let leadWaiting: string | undefined;
  if (chat(hub).isHeld(message)) ({ message, waiting: leadWaiting } = waits(hub, r, await go(hub, r, message, now)));
  state(hub, r);
  // Deliver `@bot` mentions to each mentioned bot's lead as the person's own word, idempotently by origin message id.
  if (writer.author === "human" && message.mentions) {
    for (const m of message.mentions) {
      if (m.kind !== "bot") continue;
      await deliverBotMention(hub, r, project.title, message, { machineId: m.machineId, projectId: m.projectId }, writer, now);
    }
  }
  return {
    message,
    ...(leadWaiting === undefined ? {} : { leadWaiting }),
    next: "The lead's reply arrives as chat.message events; read the chat with chat_history.",
  };
}

/** The message each bot's lead was last asked again for (resend.ts): while it works on it, another resend asks nothing. */
const askedAgain = (hub: Hub) => hub.area("chat_asked_again", () => new Map<string, string>());
const projectKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** The person's last message, when `input` only sends it again after the lead's turn on it failed (resend.ts). */
function resent(hub: Hub, r: ProjectRef, input: ChatSendInput, person: string | undefined): ChatMessage | undefined {
  const last = chat(hub).lastHuman(r);
  if (last === undefined) return undefined;
  const c = { last, unanswered: chat(hub).sinceHuman(r).length === 0, state: chatState(hub, r), askedAgain: askedAgain(hub).get(projectKey(r)) === last.messageId };
  return isResend(input, person, c) ? last : undefined;
}

/**
 * A resend after a failed turn: the chat keeps the one message, and the lead, unless it already works on it, is asked
 * again with a line (againLine) under the request's own key, so the same request twice asks once.
 */
/** How many times each of the person's messages was sent again in the same words (`sendAgain`), in memory. */
const resends = (hub: Hub) => hub.area("chat_resends", () => new Map<string, number>());

async function sendAgain(hub: Hub, r: ProjectRef, message: ChatMessage, request: string): Promise<ChatSendOutput> {
  let out: Gone = { message };
  // Sent again as the failure's line asked: it waits on the lead once more.
  resends(hub).set(message.messageId, (resends(hub).get(message.messageId) ?? 0) + 1);
  chat(hub).setTurnEnd(message, undefined);
  // A new attempt: no turn's end has checked it yet.
  dropFact(hub, r, message.messageId);
  if (!chatState(hub, r).leadWorking) {
    askedAgain(hub).set(projectKey(r), message.messageId);
    chat(hub).hold(message);
    out = waits(hub, r, await go(hub, r, message, false, false, request));
  }
  state(hub, r);
  return {
    message: out.message,
    ...(out.waiting === undefined ? {} : { leadWaiting: out.waiting }),
    next: "The lead's reply arrives as chat.message events; read the chat with chat_history.",
  };
}

/**
 * Delivers a person's `@bot` mention from `from`'s chat to `to`'s chat and lead as the person's own word
 * (`author: "human"` with `mentionFrom`), idempotent per origin message.
 */
async function deliverBotMention(
  hub: Hub,
  from: ProjectRef,
  fromTitle: string,
  origin: ChatMessage,
  to: ProjectRef,
  writer: Writer,
  now: boolean,
): Promise<void> {
  if (same(from, to)) return;
  const source = `mention:${from.machineId}/${from.projectId}:${origin.messageId}`;
  let copy = chat(hub).bySource(to, source);
  if (!copy) {
    const target = store(hub).projectGet(to);
    if (!target || target.archivedAt !== undefined || archivedNote(hub, to) || to.machineId === HOSTED_ID) return;
    await ensure(hub, to);
    allowPasted(hub, to, origin.text, writer.by);
    const copiedAttachments = attachments.copyFor(
      hub,
      (origin.attachments ?? []).map((a) => a.attachmentId),
      to,
    );
    const added = chat(hub).add(to, {
      author: "human",
      text: origin.text,
      attachments: copiedAttachments,
      skills: origin.skills ?? [],
      source,
      by: writer.by,
      ...(writer.person ? { person: writer.person } : {}),
      ...(writer.client ? { client: writer.client } : {}),
      ...(origin.mentions && origin.mentions.length > 0 ? { mentions: origin.mentions } : {}),
      ...(origin.chips?.length ? { chips: origin.chips } : {}),
      mentionFrom: {
        machineId: from.machineId,
        projectId: from.projectId,
        title: fromTitle,
        messageId: origin.messageId,
      },
      delivery: "queued",
      held: true,
    });
    if (!added.created) attachments.dropRows(hub, copiedAttachments.map((a) => a.attachmentId));
    copy = added.message;
  }
  if (chat(hub).isHeld(copy)) await go(hub, to, copy, now);
  state(hub, to);
}

/**
 * A message one of fleetd's own agents writes to another project's lead, as the agent `by` (the project bridge): stored
 * held and sent as an agent key's message is, idempotent per `request`. `lead` marks one lead's text to another. Returns
 * it, and why it waits when it does.
 */
export async function sendAsAgent(
  hub: Hub,
  to: ProjectRef,
  by: string,
  text: string,
  request: string,
  lead?: LeadText,
): Promise<{ message: ChatMessage; leadWaiting?: string }> {
  if (to.machineId === HOSTED_ID) {
    const gone = hostedGone(hub, to);
    throw new ToolError("invalid", gone.message, gone.fix);
  }
  let message = chat(hub).byRequest(to, request);
  if (!message) {
    if (!chat(hub).allowAgent(by)) {
      throw new ToolError("invalid", `${by} wrote ${AGENT_PER_MINUTE} chat messages in the last minute.`, "Wait a minute, and put what you have in one message.");
    }
    await ensure(hub, to);
    message = chat(hub).add(to, { author: "agent", text, request, by, ...(lead ? { lead } : {}), delivery: "queued", held: true }).message;
  }
  let leadWaiting: string | undefined;
  if (chat(hub).isHeld(message)) ({ message, waiting: leadWaiting } = waits(hub, to, await go(hub, to, message, false)));
  state(hub, to);
  return { message, ...(leadWaiting === undefined ? {} : { leadWaiting }) };
}

/**
 * A quiet line in a project's own chat that its lead isn't sent: what its lead texted another bot's lead (the project
 * bridge), so the person reads both sides there. Idempotent per `request`.
 */
export async function noteSent(hub: Hub, r: ProjectRef, by: string, text: string, request: string, lead: LeadText): Promise<ChatMessage> {
  await ensure(hub, r);
  const { message } = chat(hub).add(r, { author: "agent", text, request, by, lead });
  state(hub, r);
  return message;
}

type Gone = { message: ChatMessage; waiting?: string };

/**
 * Sends a held message to the project's lead, starting it if it has none: released once its session or the offline
 * queue took it, with how it went in; still held, with why, when it couldn't go. `now` stops a working lead's running
 * step for it; an idle or starting lead takes it as any message. A message that starts the lead ends its first
 * message, so the lead's first turn answers it instead of an empty chat.
 */
async function go(hub: Hub, r: ProjectRef, message: ChatMessage, now: boolean, triedMove = false, again?: string): Promise<Gone> {
  const area = leads(hub);
  if (area.noModel(r)) return { message, waiting: `${noModelOnSaid()} Your message goes in by itself then.` };
  const waiting = () => ({ message, waiting: area.switchError(r) ?? "Switching lead models. Your message will go to the new lead." });
  if (area.records.handingOff(r)) {
    // The change stays pending on a failed launch. A new message (or held-delivery retry) tries it again without
    // handing any input back to the retired thread.
    if (area.switchError(r)) void area.switchIfDue(r).catch((error) => console.warn("chat: lead switch retry failed:", error));
    return waiting();
  }
  // One at a time: a message whose send started the lead was still held when lead.started sent the held ones.
  const release = await chat(hub).sending(r);
  try {
    if (!chat(hub).isHeld(message)) return { message: chat(hub).byId(message.messageId) ?? message };
    if (area.records.handingOff(r)) return waiting();
    // If an existing lead's machine was removed, stopped taking agents, or passed the 2-min offline window, move it
    // before delivering (holding the sending lock ensures the message gets answered exactly once).
    const existingLead = area.records.leadGet(r);
    if (existingLead) {
      // Never onto a computer whose release can't run the lead's model (leads/index.ts placementFor).
      const machines = area.placementFor(r).list;
      if (machines.length > 0 || existingLead.removed) {
        const decision = area.placement(machines, existingLead);
        if (decision.kind === "wait" && decision.reason === "no_machine") {
          const stuck = stuckWaiting(hub, r);
          if (stuck) return { message, waiting: stuck };
          const update = area.runtimeBlock(r);
          return { message, waiting: update ? waitingReason(update) : noMachineWaiting(hub) };
        }
        if (decision.kind === "move" && !triedMove) {
          // Release sending lock briefly so moveLead can acquire it and deliver this held message atomically.
          release();
          let moveError: unknown;
          const moved = await area.moveLead(r, decision.to, decision.reason, decision.from).catch((error) => {
            moveError = error;
            return false;
          });
          if (moved) {
            const updated = chat(hub).byId(message.messageId) ?? message;
            if (!chat(hub).isHeld(updated)) return { message: updated };
            return go(hub, r, updated, now, true, again);
          }
          if (moveError !== undefined) return { message, waiting: stuckWaiting(hub, r) ?? notSentYet(moveError) };
          const refused = area.moveRefusal(r, decision.to);
          if (refused !== undefined) return { message, waiting: waitingReason(refused) };
          return { message, waiting: "Waiting to move this bot's lead to another machine; your message goes in once it is ready." };
        }
      }
    }
    let starts: boolean;
    try {
      starts = area.records.leadGet(r) === undefined || area.freshDue(r);
    } catch {
      starts = false;
    }
    const first = starts ? async (machine: MachineId) => {
      const files = await filesOf(hub, r, message, machine);
      return forLead(prompts(hub.db).current(r), message, replied(hub, message), files, writerName(hub.db, message.person), when(hub, message));
    } : undefined;
    if (first !== undefined && (await area.freshIfDue(r, first, sentInput(hub, message)).catch(() => undefined))) {
      return { message: sent(hub, message, "turn") };
    }
    const started = await area.autoStart(r, first, first === undefined ? undefined : sentInput(hub, message));
    if (started.kind === "held") {
      const reason = started.error.message;
      if (reason.startsWith("Waiting for ")) message = chat(hub).setDelivery(message, "queued", reason);
      return { message, waiting: stuckWaiting(hub, r) ?? waitingReason(started.error) };
    }
    if (started.kind === "started" && first !== undefined) return { message: sent(hub, message, "turn") };
    if (area.records.handingOff(r)) return waiting();
    const lead = started.lead;
    const storedLead = area.records.leadGet(r);
    const thread = storedLead ? threadOf(storedLead) : { machineId: r.machineId, threadId: lead.threadId };
    const stopStep = now && lead.state === "working";
    // A new bot's hello gives way to the person's first message, which it would otherwise greet past.
    const hello = message.author === "human" && beforeHello(hub, r, thread.threadId);
    try {
      const { queued, chatReleased } = await deliver(hub, r, thread, message, stopStep || hello, again);
      const delivery: ChatDelivery = queued
        ? "queued"
        : lead.state === "working"
          ? stopStep
            ? "now"
            : "steer"
          : lead.state === "starting"
            ? "queued"
            : "turn";
      return { message: sent(hub, message, delivery, chatReleased) };
    } catch (error) {
      const payer = turnPayer(hub, r, sentInput(hub, message));
      const refusal = payer && turnRefusal(hub, thread, payer);
      if (refusal && error instanceof Error && error.message.endsWith(refusal.message)) {
        return { message: chat(hub).setDelivery(chat(hub).byId(message.messageId) ?? message, "queued", refusal.message), waiting: refusal.message };
      }
      return { message, waiting: notSentYet(error) };
    }
  } finally {
    release();
  }
}

/**
 * Why a held message isn't in yet, its first sentence whole (the apps show only that): the reason, and that it goes in
 * by itself; then the fix, when the refusal names one.
 */
export function notSentYet(error: unknown): string {
  const said = (error instanceof Error ? error.message : String(error)).trim();
  const why = (/^.+?[.!?](?=\s|$)/u.exec(said)?.[0] ?? said).replace(/[.\s]+$/u, "");
  const fix = typeof error === "object" && error !== null ? (error as { fix?: unknown }).fix : undefined;
  return `Not sent yet: ${why}; it goes in by itself once that's fixed.${typeof fix === "string" && fix !== "" ? ` ${fix}` : ""}`;
}

/** `go`'s answer, with why a message the offline queue took waits there: the chat shows it under the message. */
function waits(hub: Hub, r: ProjectRef, gone: Gone): Gone {
  if (gone.message.payerWait) return { message: gone.message };
  const runM = leads(hub).runMachineOf(r);
  const waiting =
    gone.waiting ??
    (gone.message.delivery === "queued"
      ? stuckWaiting(hub, r) ?? (runM === undefined
        ? noMachineWaiting(hub)
        : machineAway(hub, runM))
      : undefined);
  return { message: gone.message, ...(waiting === undefined ? {} : { waiting }) };
}

/** Why a message waits for the bot's machine though another is online (leads/index.ts `stuck`); undefined otherwise. */
function stuckWaiting(hub: Hub, r: ProjectRef): string | undefined {
  const stuck = leads(hub).stuck(r);
  return stuck && `${stuck.why}, so your message waits and goes in once ${stuck.until}.${stuck.detail ? ` The reason: ${stuck.detail}.` : ""}`;
}

/** Why a message waits while no machine can run the bot's lead: no model connected, said as that, else none online. */
function noMachineWaiting(hub: Hub): string {
  return leads(hub).blocker() === "model"
    ? `${CONNECT_MODEL}. Your message goes in by itself once one is connected.`
    : "No machine is online, so your message waits and goes in once a machine is online.";
}

/** Why nothing reaches the lead now, what's safe and what brings it back; undefined while it is linked. The
 * chat shows its first sentence, so that one says it plainly, naming the machine: no "node", which people needn't know. */
export function machineAway(hub: Hub, m: MachineId): string | undefined {
  const machine = store(hub).machineGet(m);
  if (!machine) {
    return "No machine is online, so your message waits and goes in once a machine is online.";
  }
  if (!writeQueue(hub).isConnected(m)) {
    const name = machine.name.trim() === "" ? m : machine.name;
    return `${name} isn't connected, so your message waits and goes in once it is. If ${name} is on, Repair it in ${settingsPath()} › Machines on a computer.`;
  }
  return undefined;
}

/** Records how a message went in and releases it. */
function sent(hub: Hub, message: ChatMessage, delivery: ChatDelivery, chatReleased?: () => void): ChatMessage {
  let out: ChatMessage = { ...message, delivery };
  try {
    hub.db.transaction(() => {
      out = chat(hub).setDelivery(chat(hub).byId(message.messageId) ?? message, delivery);
      chat(hub).release(out);
      chatReleased?.();
    });
  } catch (error) {
    console.warn("chat: sent message not released:", error);
  }
  return out;
}

/** When a human message was written, on its writer's clock: "Tue 3 Nov 2026, 18:05 Europe/Berlin". */
export function when(hub: Hub, message: ChatMessage): string {
  const ms = parseMs(message.createdAt) ?? nowMs(hub.clock);
  return stamp(ofPerson(hub.db, message.person?.personId), ms);
}

/** The lead message of the project `to` names. */
/**
 * The message of this chat a reply answers: a lead message, or one of the replying person's own (the same person, or
 * both without one on a hub of one person). Undefined for any other.
 */
function repliedIn(hub: Hub, reply: Pick<ChatMessage, "projectRef" | "author" | "person"> & { replyTo: ChatReplyTo }): ChatMessage | undefined {
  const m = chat(hub).byId(reply.replyTo.messageId);
  if (!m || !same(m.projectRef, reply.projectRef)) return undefined;
  const own = reply.author === "human" && m.author === "human" && m.person?.personId === reply.person?.personId;
  return m.author === "lead" || own ? m : undefined;
}

/**
 * The daily check-in's newest offer, when `text` is one of its buttons and nobody wrote after it: the person's tap, as
 * a reply to the offer's bubble.
 */
function offerTapped(hub: Hub, r: ProjectRef, text: string): { message: ChatMessage; replyTo: ChatReplyTo } | undefined {
  const row = hub.db.all<{ seq: number; data: string }>(
    `SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND source LIKE '${OFFER_SOURCE}%' ORDER BY seq DESC LIMIT 1`,
    [r.machineId, r.projectId],
  )[0];
  if (!row) return undefined;
  const later = hub.db.all(
    `SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND json_extract(data, '$.author') = 'human' LIMIT 1`,
    [r.machineId, r.projectId, row.seq],
  );
  if (later.length > 0) return undefined;
  const message = JSON.parse(row.data) as ChatMessage;
  const options = offerOptions(message.text);
  if (message.author !== "lead" || options === undefined || !tapped(options, text)) return undefined;
  return { message, replyTo: { messageId: message.messageId, part: 0 } };
}

/** The message a reply answers: the lead's, or the person's own. */
const replied = (hub: Hub, message: ChatMessage) => (message.replyTo ? repliedIn(hub, { ...message, replyTo: message.replyTo }) : undefined);

/**
 * Into the lead's session, with its files: a plain send, which starts a turn or joins the running one, or with `now`
 * steer_send's own interrupt, which stops the running step first.
 */
async function deliver(hub: Hub, r: ProjectRef, thread: ThreadRef, message: ChatMessage, now: boolean, again?: string): Promise<SendResult> {
  // Let the runner join a person's message at its next safe step. Background messages wait for a new turn.
  const mode = message.author === "human" ? "boundary" : "plain";
  const id = `chat:${message.messageId}` + (again === undefined ? "" : `:again:${again}`);
  // A resend has its own run, but answers the same authenticated input.
  if (again !== undefined) {
    // What its Send Now carried of another person's still goes in with it.
    const input = sentInput(hub, message);
    bindInput(hub, r, thread, sendRunId(thread, id), input);
    return withRecovery(hub, r, input, id, againLine(message), text => writeQueue(hub).send(thread, text, id, undefined, { mode }));
  }
  const files = (await filesOf(hub, r, message, thread.machineId)) + skillsOf(hub, r, message);
  if (leads(hub).records.handingOff(r)) throw new ToolError("failed", "The lead is switching models.");
  // Send Now may stop the turn on the person's earlier asks: kept open, and the lead told which, to say what becomes of each.
  const cut = now ? interrupting(hub, r, thread, message) : [];
  // Another person's ask it carries goes in with it, so the turn has no single requester (leadOrigin): the lead never
  // acts on that ask with this sender's authority.
  const input = sentInput(hub, message);
  bindInput(hub, r, thread, sendRunId(thread, id), input);
  const set = prompts(hub.db).forThread(thread.machineId, thread.threadId);
  const text = chatPrompt(hub, message, set, files, cut);
  return withRecovery(hub, r, input, id, text, prompt => writeQueue(hub).send(thread, prompt, id, undefined, { mode: now ? "now" : mode }));
}

export async function movedChatPrompt(hub: Hub, r: ProjectRef, message: ChatMessage, machine: MachineId): Promise<string> {
  const files = (await filesOf(hub, r, message, machine)) + skillsOf(hub, r, message);
  const cut = (message.interrupted ?? []).flatMap(id => chat(hub).byId(id) ?? []).filter(ask => !ask.turnStopped && !ask.turnFailed);
  return chatPrompt(hub, message, prompts(hub.db).current(r), files, cut);
}

function settledSignIns(hub: Hub, message: ChatMessage): string {
  const project = message.projectRef;
  const rows = hub.db.all<{ data: string }>(
    `SELECT data FROM requests WHERE project_key = ?1 AND kind = 'secret' AND state IN ('stored', 'withdrawn')
       AND json_extract(data, '$.secureInput.signIn') IS NOT NULL
       AND json_extract(data, '$.answeredAt') >= MAX(?2, COALESCE((
         SELECT json_extract(data, '$.createdAt') FROM chat_messages
         WHERE machine_id = ?3 AND project_id = ?4 AND seq < ?5 AND held = 0
           AND json_extract(data, '$.author') IN ('human', 'agent') AND json_extract(data, '$.history') IS NULL
           AND json_extract(data, '$.delivery') IN ('turn', 'steer', 'now')
         ORDER BY seq DESC LIMIT 1
       ), ''))
     ORDER BY json_extract(data, '$.answeredAt') DESC, n DESC LIMIT 5`,
    [projectKey(project), isoMs(hub.clock.now() - LEAD_FRESH_AFTER_MS), project.machineId, project.projectId, message.seq],
  );
  return rows.reverse().map(({ data }) => `System: ${itemLine(chatItem(readRequest(data).request))}\n\n`).join("");
}

function chatPrompt(hub: Hub, message: ChatMessage, set: PromptSet, files: string, cut: ChatMessage[]): string {
  const writer = writerName(hub.db, message.person);
  const aside = cut.map((m) => {
    const by = writerName(hub.db, m.person);
    return { messageId: m.messageId, quote: answerQuote(m), ...(m.person?.personId === message.person?.personId ? {} : { writer: by }) };
  });
  const told = aside.length > 0 ? `${files}\n\n${interruptedLine(aside, message.messageId)}` : files;
  return settledSignIns(hub, message) + forLead(set, message, replied(hub, message), told, writer, when(hub, message));
}

/** The message's files placed on the lead's running machine, as the lines the lead reads after its text. */
async function filesOf(hub: Hub, r: ProjectRef, message: ChatMessage, targetMachine: MachineId): Promise<string> {
  const ids = (message.attachments ?? []).map((a) => a.attachmentId);
  if (ids.length === 0) return "";
  const files = await attachments.place(hub, ids, r, "chat", undefined, targetMachine);
  return files.length === 0 ? "" : `\n\nAttached:\n${files.join("\n")}`;
}

/**
 * The skills a person named with `$name`, as the lines the lead reads after the text: each as the session lists it
 * (`fleetd:<name>`) with where it comes from and what it does, so the lead uses it or names it in a brief.
 */
export function skillsOf(hub: Hub, r: ProjectRef, message: ChatMessage): string {
  const names = message.skills;
  if (!names) return "";
  const skills = Skills.of(hub);
  const lines = names.map((name) => {
    const kept = skills.get("project", r, name) ?? skills.get("global", undefined, name);
    if (!kept) return `- fleetd:${name} (from the repo's .agents/skills or .claude/skills)`;
    return `- fleetd:${name} (${kept.scope === "project" ? "this bot's" : "a global"} skill): ${descriptionOf(kept.text)}`;
  });
  return `\n\nSkills the human named: use each with the Skill tool, or name it in an agent's brief. One added since your session started isn't in your skill list yet: read $FLEETD_SKILLS_DIR/<name>/SKILL.md instead.\n${lines.join("\n")}`;
}

/** Every held message of the project, oldest first; one that can't go stops the rest, so they stay in order. */
export async function sendHeld(hub: Hub, r: ProjectRef): Promise<void> {
  let held: ChatMessage[];
  try {
    held = chat(hub).held(r);
  } catch (error) {
    return void console.warn("chat: held messages not read:", error);
  }
  for (const message of held) {
    // Held means the lead couldn't take it then: it goes in as any message, never as an interrupt later.
    const { waiting } = await go(hub, r, message, false);
    if (waiting !== undefined) {
      console.info(`chat: a held message of ${r.projectId} waits: ${waiting}`);
      break;
    }
  }
  try {
    state(hub, r);
  } catch (error) {
    console.warn("chat: state not told:", error);
  }
}

/**
 * A person's request (a secret to enter, a command to approve) as its inline item in the project's chat: added when it
 * opens, updated in place as it is answered, withdrawn or expires. The item carries no secret value.
 */
export async function showRequest(hub: Hub, id: string): Promise<void> {
  const request = approvals(hub).get(id);
  if (!request) return;
  const r = projectOf(request);
  try {
    await ensure(hub, r);
    const item = chatItem(request, people(hub).count() > 1);
    if (!chat(hub).updateItem(request.requestId, item)) chat(hub).item(r, item, requestFor(hub, request));
    state(hub, r);
  } catch (error) {
    console.warn(`chat: request ${id} not shown:`, error);
  }
}

/**
 * The start of the follower: takes the event cursor, then shows every open request and brings every chat item that
 * still reads open or approved in line with its request. Returns the cursor to follow from.
 */
export async function startup(hub: Hub): Promise<number> {
  const cursor = events(hub).head();
  for (const request of openRequests(hub, 500)) await showRequest(hub, request.requestId);
  for (const id of chat(hub).unsettledRequests()) await showRequest(hub, id);
  return cursor;
}

/** A message the offline queue gave up on is held again, to go when it can. */
export function expired(hub: Hub, data: unknown): void {
  const message = queuedMessage(hub, data);
  if (!message) return;
  try {
    chat(hub).hold(chat(hub).setWaitingOn(message, undefined));
  } catch (error) {
    console.warn("chat: expired message not held:", error);
  }
}

/**
 * A person's message the lead's machine may already have, past the offline queue's limit (`write.waiting`): it shows as
 * waiting for `machineId` to come back online, never a silent "queued". Its delivery (`write.delivered`, machineId
 * undefined) clears that.
 */
export function waitsForMachine(hub: Hub, data: unknown, machineId: MachineId | undefined): void {
  const message = queuedMessage(hub, data);
  if (!message) return;
  try {
    chat(hub).setWaitingOn(message, machineId);
  } catch (error) {
    console.warn("chat: a queued message's wait not shown:", error);
  }
}

/** The chat message a queued write's event is about (its client request id `chat:<messageId>`), if it is one. */
function queuedMessage(hub: Hub, data: unknown): ChatMessage | undefined {
  const crid = (data as { clientRequestId?: unknown } | undefined)?.clientRequestId;
  if (typeof crid !== "string" || !crid.startsWith("chat:")) return undefined;
  try {
    return chat(hub).byId(crid.slice("chat:".length));
  } catch (error) {
    console.warn("chat: a queued message not read:", error);
    return undefined;
  }
}

/** A stop speaks for the person, so only a person's device (a human key) may make one. */
function stopCaller(caller: Caller, tool: string, r: ProjectRef): void {
  requireHuman(caller, tool);
  requireRole(caller, "operate", r.machineId);
}

/**
 * The chat's Try again while the lead's computer starts: a start waiting between tries (a hosted lead's) tries again
 * now. False when none waited: the node has no start waiting for the lead's session (a self-hosted lead never does).
 */
export async function startNow(hub: Hub, r: ProjectRef): Promise<boolean> {
  const thread = leadThread(hub, r);
  if (!thread) return false;
  try {
    await executors(hub).call(thread.machineId, "start_now", { op: "start_now", sessionId: thread.threadId }, READ_TIMEOUT_MS);
    return true;
  } catch (error) {
    if (error instanceof ExecutorError && error.kind === "thread_not_found") return false;
    throw error instanceof ExecutorError ? fromExecutor(error) : error;
  }
}

function includeRetriedRuns(hub: Hub, lead: StoredLead, runs: Set<string>): void {
  const thread = threadOf(lead);
  const project = leadEventsRef(hub, lead);
  let before: number | undefined;
  for (;;) {
    const page = events(hub).threadEndsPage(project, thread.threadId, [...RUN_ENDS, "thread.usage_limited"], before, 16);
    for (const event of page.events) {
      if (event.type !== "thread.usage_limited") return;
      const data = event.data as { runId?: unknown; turnRunIds?: unknown } | undefined;
      const run = data?.runId;
      if (typeof run !== "string") return;
      if (!runs.has(run) && !runs.has(sendRunId(thread, usageContinueId(thread, event.at)))) return;
      runs.add(run);
      if (Array.isArray(data?.turnRunIds)) for (const id of data.turnRunIds) if (typeof id === "string") runs.add(id);
      before = event.seq;
    }
    if (!page.more) return;
  }
}

function stopping(hub: Hub, lead: StoredLead): ChatMessage[] {
  const r = lead.projectRef;
  const thread = threadOf(lead);
  const c = chat(hub);
  const node = executors(hub);
  const current = node.synchronizedThread(thread) ?? node.tracked(thread);
  const liveRun = current?.activeRunId ?? current?.runId;
  const stored = liveRun ? undefined : store(hub).threadGet(thread);
  const run = liveRun ?? stored?.lastRunId;
  if (!run) {
    const last = c.lastHuman(r);
    if (!last || last.delivery === "queued" || standing(hub, r, last.messageId) !== "unchecked") return [];
    if ((parseMs(last.createdAt) ?? 0) < (leadEnds(hub).of(r, thread) ?? 0)) return [];
    return openFor(hub, r).filter((m) => m.messageId === last.messageId);
  }
  const runs = new Set([run, ...(current?.turnRunIds ?? stored?.turnRunIds ?? [])]);
  includeRetriedRuns(hub, lead, runs);
  const open = openFor(hub, r, new Set(recoveryQuestions(hub, r, thread, runs)));
  open.push(...c.held(r).filter((m) => m.author === "human"));
  const bound = c.runsBound(r, open.map((m) => m.messageId));
  return open.filter((m) => runs.has(sendRunId(thread, `chat:${m.messageId}`)) || bound.get(m.messageId)?.some((id) => runs.has(id)));
}

export function bindUnlistedUsageInputs(hub: Hub, thread: ThreadRef, request: string): void {
  const stored = store(hub).threadGet(thread);
  if (stored?.thread.status !== "failed" || !stored.turnRunIds?.length) return;
  const limit = events(hub).latestOf("thread.usage_limited", thread);
  if (!limit || usageContinueId(thread, limit.at) !== request || (limit.data as { turnRunIds?: unknown })?.turnRunIds) return;
  const lead = leads(hub).records.leadsList().find(record => record.threadId === thread.threadId && threadMachineOf(record) === thread.machineId);
  if (!lead) return;
  const unanswered = stopping(hub, lead).map(message => message.messageId);
  if (unanswered.length) bindInput(hub, lead.projectRef, thread, sendRunId(thread, request), { kind: "unknown", unanswered });
}

/** Who pressed Stop, as the chat's line says it: a name, or "You" on a one-person hub. */
const stopperName = (hub: Hub, by: PersonRef | undefined) => (roster(hub.db).length === 0 ? "You" : by?.name ?? "Someone");

/** The line a Stop keeps in the chat, which it gives back, and its row in the audit log. */
function keepStop(hub: Hub, r: ProjectRef, by: Caller, lead: boolean | undefined, cancelled: number): string {
  const { person } = by;
  const text = stopKept(stopperName(hub, person), lead, cancelled);
  chat(hub).add(r, { author: "system", stop: true, text, ...(person ? { person } : {}) });
  const bot = botOf(hub, r);
  const failed = lead === undefined;
  auditLog(hub).record({
    kind: "bot.stopped",
    actor: actorOf(hub, by),
    bot,
    target: bot?.name ?? "a bot",
    outcome: failed ? "failed" : "ok",
    summary: failed ? `Tried to stop the bot "${bot?.name}", which went on working` : `Stopped the bot "${bot?.name}"`,
  });
  return text;
}

/** Stops no computer confirmed, by lead thread: what is left to do if the turn still ends stopped (`stopLanded`). */
const unconfirmed = (hub: Hub) => hub.area("chat_unconfirmed_stops", () => new Map<string, () => void>());
const threadKey = (t: ThreadRef) => `${t.machineId}/${t.threadId}`;

/** A lead's run ended: a Stop it was late to take is done now, one it never took is over. */
function stopLanded(hub: Hub, thread: ThreadRef, type: HubEventType): void {
  const finish = unconfirmed(hub).get(threadKey(thread));
  if (!finish) return;
  unconfirmed(hub).delete(threadKey(thread));
  if (type === "thread.interrupted") finish();
}

/**
 * Stops the lead's turn, including one held on a permission prompt or parked at a usage limit. What the presser (`by`)
 * asked in it is over; what others asked goes on by itself (`othersGoOn`). Throws when its computer didn't say it stopped.
 */
export async function stopLead(hub: Hub, r: ProjectRef, by?: Caller): Promise<boolean> {
  const lead = leads(hub).records.leadGet(r);
  if (!lead) return false;
  const thread = threadOf(lead);
  const attempts = new Map(stopping(hub, lead).map((m) => [m.messageId, resends(hub).get(m.messageId) ?? 0]));
  const seq = events(hub).head() + 1;
  const finish = () => {
    // Pressed on a device that is nobody's, whose request it was meant for can't be told: all of them stop.
    const all = roster(hub.db).length === 0 || !by?.person;
    const own = (m: ChatMessage) => all || m.person?.personId === by?.person?.personId;
    const cut = new Set<string>();
    const c = chat(hub);
    hub.db.transaction(() => {
      for (const m of [...c.open(r, RECENT_CHAT_ROWS), ...c.held(r)]) {
        if (attempts.get(m.messageId) !== (resends(hub).get(m.messageId) ?? 0)) continue;
        writeQueue(hub).retireChat(thread, m.messageId, own(m));
        c.release(m);
        if (!own(m)) {
          cut.add(m.messageId);
          continue;
        }
        delete m.waitingOn;
        delete m.payerWait;
        c.setTurnEnd(m, { turnStopped: true });
      }
      othersGoOn(hub, r, thread, seq, cut, own);
    });
  };
  if (midTurn(hub, thread)) {
    try {
      await interruptNow(hub, thread);
    } catch (error) {
      // Its answer was lost, not the stop.
      if ((events(hub).latestOf("thread.interrupted", thread)?.seq ?? 0) < seq) {
        unconfirmed(hub).set(threadKey(thread), () => {
          finish();
          const label = by ? keepStop(hub, r, by, true, 0) : stopLine(true, 0, 0, []).text;
          chat(hub).activity(r, { kind: "stop", label, endsWait: true });
        });
        throw error;
      }
    }
  } else if (!(await usage(hub).stopParked(thread, r.projectId))) return false;
  unconfirmed(hub).delete(threadKey(thread));
  finish();
  return true;
}

/** What one stop did: orders stopped, agents cancelled, whether the lead's turn or an agent stopped, and its line. */
type Stopped = { orders: number; agents: number; any: boolean; text: string; lead: boolean | undefined };

/**
 * The one stop behind the chat's Stop and `project_stop`: the lead's turn is interrupted, every open order of the
 * project stops (its PRs off the train, its agents cancelled, what waits on a person withdrawn), any other agent of the
 * project is cancelled, and the line says what stopped and what still runs.
 */
async function stopAll(hub: Hub, caller: Caller, r: ProjectRef, reason: string | undefined): Promise<Stopped> {
  // The lead first, so it starts no new agents while they stop. Undefined: it may still work.
  let lead: boolean | undefined;
  try {
    lead = await stopLead(hub, r, caller);
  } catch (error) {
    console.warn("stop: lead not interrupted:", error instanceof Error ? error.message : error);
  }
  const open = leads(hub).records.workstreamsList({ projectRef: r, state: "open", limit: 200 });
  let orders = 0;
  let cancelled = 0;
  const offTrain: number[] = [];
  for (const w of open) {
    try {
      const done = await stopOrder(hub, caller, w.workstreamId, reason);
      orders++;
      cancelled += done.cancelled;
      offTrain.push(...done.offTrain);
    } catch (error) {
      console.warn(`stop: order ${w.workstreamId} not stopped:`, error instanceof Error ? error.message : error);
    }
  }
  // Agents of orders that already ended.
  const tasks = leadWiring(hub).hooks.tasks;
  for (const t of tasks?.live?.(r) ?? []) {
    try {
      await tasks?.cancel(r, t.taskId, "Cancelled: the human stopped all work.");
      cancelled++;
    } catch (error) {
      console.warn(`stop: agent ${t.taskId} not stopped:`, error instanceof Error ? error.message : error);
    }
  }
  const left = tasks?.live?.(r)?.length ?? 0;
  return { orders, agents: cancelled, lead, ...stopLine(lead, cancelled, left, offTrain) };
}

/** The chat and Activity say what a stop did and who pressed it; one the lead went on after is the caller's error too. */
function tellStopped(hub: Hub, r: ProjectRef, by: Caller, done: Stopped): void {
  const kept = done.any || done.lead === undefined ? keepStop(hub, r, by, done.lead, done.agents) : undefined;
  // With nothing to say beyond the kept line, the status has its words, and the apps show them once (`keptStop`).
  const label = kept !== undefined && done.text === stopLine(done.lead, done.agents, 0, []).text ? kept : done.text;
  // An interrupted turn is never asked again, so it ends the wait on the person's message. One still working doesn't.
  chat(hub).activity(r, { kind: "stop", label, ...(done.lead === undefined ? { tone: "warning" } : { endsWait: true }) });
  state(hub, r);
  if (done.lead === undefined) throw new ToolError("failed", done.text, "Press Stop again. If it keeps working, check that its computer is online.");
}

/** Recent `chat_stop` results by source (`stop:<keyId>:<clientRequestId>`), so retries are idempotent without chat rows. */
const stopResults = (hub: Hub) => hub.area("chat_stops", () => new Map<string, { stopped: boolean; summary: string }>());

/** `chat_stop`: the chat's Stop, the same stop as `project_stop`. The same clientRequestId returns the summary and stops nothing again. */
export async function chatStop(hub: Hub, caller: Caller, input: ChatStopInput): Promise<ChatStopOutput> {
  const r = input.projectRef;
  stopCaller(caller, "chat_stop", r);
  const source = `stop:${caller.keyId}:${input.clientRequestId}`;
  const seen = stopResults(hub);
  const prior = seen.get(source);
  if (prior) return { stopped: prior.stopped, summary: prior.summary };
  const done = await stopAll(hub, caller, r, undefined);
  await ensure(hub, r);
  tellStopped(hub, r, caller, done);
  if (seen.size > 500) seen.clear();
  seen.set(source, { stopped: done.any, summary: done.text });
  return { stopped: done.any, summary: done.text };
}

/** `project_stop`: `stopAll`, with counts. The lead hears it; the lead and the chat stay. */
export async function projectStop(hub: Hub, caller: Caller, input: ProjectStopInput): Promise<ProjectStopOutput> {
  const r = input.projectRef;
  stopCaller(caller, "project_stop", r);
  const done = await stopAll(hub, caller, r, input.reason);
  await ensure(hub, r);
  tellStopped(hub, r, caller, done);
  return { cancelled: done.agents, summary: done.text, next: "Tell the lead in the chat what to do next.", stopped: done.orders };
}

/** Whether this bot has what a Connect ask waits for. GitHub's is about one repo, or, with none named, about any. */
function hasConnected(hub: Hub, r: ProjectRef, { connect, repo }: ConnectAsk): boolean {
  if (connect !== "github") return mcpServers(hub).connected(r, connect).length > 0;
  const apps = githubApps(hub);
  return repo === undefined ? (apps.get()?.installations ?? []).length > 0 : apps.reaches(repo) || holdsRepo(hub, r, repo);
}

const holdsRepo = (hub: Hub, r: ProjectRef, repo: string): boolean =>
  repos.of(hub.db.conn, r).some((had) => had.repoKey?.toLowerCase() === repoKeyOf(repo).toLowerCase());

/** The chat's asks for a service's Connect button go once this bot has it: now, or already as the ask landed. */
export function settleConnects(hub: Hub, { machineId, projectId }: ProjectRef): void {
  const r = { machineId, projectId };
  const got = chat(hub).settleConnects(r, (ask) => hasConnected(hub, r, ask));
  if (got.length === 0) return;
  for (const { connect, repo } of got) {
    // A repo the bot has already was added meanwhile, which the lead heard of then.
    if (repo !== undefined && holdsRepo(hub, r, repo)) continue;
    leads(hub).wakes.trigger(r, { kind: "line", line: "event", text: connect === "github" ? githubConnectedWake(repo) : connectedWake(CONNECTS[connect].label) });
  }
  state(hub, r);
}

export function settleEveryBot(hub: Hub): void {
  for (const r of store(hub).projectsList()) settleConnects(hub, r);
}

/** A lead's reply is final: a block in it that didn't show wakes the lead to fix it; one that showed otherwise than written, with its next wake. */
function unshown(hub: Hub, r: ProjectRef, { text, parts }: ChatMessage): void {
  if (parts?.some((p) => p.block?.kind === "ask" && p.block.connect !== undefined)) settleConnects(hub, r);
  const told = unshownBlocks(text);
  if (told !== undefined) leads(hub).wakes.trigger(r, { kind: "line", line: told.failed ? "event" : "quiet", text: told.line });
}

/** The thread's run ended: not running, and not paused on a request it resumes from. */
function runOver(hub: Hub, thread: ThreadRef): boolean {
  const t = store(hub).threadGet(thread);
  return t !== undefined && t.thread.status !== "running" && t.thread.status !== "waiting";
}

function repeatsReply(hub: Hub, raw: ChatMessage, posted: ChatMessage): boolean {
  const final = { ...raw };
  markAnswers(final, answerFinder(hub.db.conn, posted));
  if (final.text !== posted.text) return false;
  return final.parts?.every((part, index) => {
    const original = posted.parts?.find((other) => other.start === part.start && other.end === part.end);
    const marked = (posted.addressed?.length ?? 0) > 1 ? raw.parts?.[index] : undefined;
    if (marked && part.answers?.messageId !== original?.answers?.messageId) {
      const ids = answerMarker(raw.text.slice(marked.start, marked.end))?.messageIds;
      if (ids) {
        const jointOpening = index === 0 && posted.addressed?.every((id) => ids.includes(id));
        if (!jointOpening) return false;
        const later = answerIds({ ...raw, parts: raw.parts?.slice(1) });
        if (later.some((id) => id !== original?.answers?.messageId)) return false;
      }
    }
    if (!part.reply) return true;
    return (part.reply === "ask") === asksQuestion(posted.text, [original ?? { start: part.start, end: part.end }]);
  }) ?? true;
}

/**
 * Lands each ended lead turn's message (history's `leadMessages`: its last text, after its last tool call) as a chat
 * message, once; what a turn wrote before that never posts, and a turn still going posts nothing yet. Messages from
 * before the chat read in as history. A bubble a hub before W810 opened to stream a reply is finished whole, or with
 * the text it streamed once the run is over. True when it read the session's messages, so the chat holds every turn's
 * message.
 */
export async function mirror(
  hub: Hub,
  r: ProjectRef,
  thread: ThreadRef,
  retiring?: { active?: string },
  /** Filled with each run's own reply, by run id: the chat source of its last text, when that says something. */
  replies?: Map<string, string>,
): Promise<boolean> {
  try {
    await ensure(hub, r);
  } catch (error) {
    console.warn("chat: history not read:", error);
    return false;
  }
  const read = await turnsOf(hub, thread);
  // A read begun before the change can return after its replacement already owns the chat.
  const current = leadThread(hub, r);
  if (current?.threadId !== thread.threadId || current.machineId !== thread.machineId || (!retiring && leads(hub).records.handingOff(r))) return false;
  // Never publish the active turn being stopped, even if a late completion races the stop acknowledgment.
  const messages = retiring?.active ? read?.messages.filter((m) => m.runId !== retiring.active) : read?.messages;
  if (replies) for (const m of turnTexts(messages ?? [])) if (m.runId !== undefined && said(m.text)) replies.set(m.runId, leadSource(thread.threadId, m.id));
  const c = chat(hub);
  const since = c.historyMs(r) ?? 0;
  const texts = new Map((messages ?? []).map((m) => [leadSource(thread.threadId, m.id), m]));
  let landed = false;
  for (const m of leadMessages(thread.threadId, messages ?? [], read?.completed ?? new Set())) {
    try {
      const existing = c.bySource(r, m.source ?? "");
      if (existing) {
        if (existing.state === "streaming") unshown(hub, r, c.finish(existing, m.text ?? ""));
        continue;
      }
      // A turn's final text that only repeats the `reply` it posted last, to the same messages, with no message of the
      // person's since that the turn took in, says nothing new: the person has it already. After a newer message of
      // theirs the same words answer that one; one still queued behind the turn the final never saw. A final naming a
      // message the reply didn't answer is that one's answer, and a later turn's same words (a wake's news) are news.
      const runs = read?.runs ?? [];
      const runId = texts.get(m.source ?? "")?.runId;
      const reach = reachOf(thread, runs, texts.get(m.source ?? ""), (p) => standing(hub, r, p.messageId) !== "unchecked");
      // The final's time is the lead's machine's, the hub's messages the hub's: the turn's own newest reply, and any
      // person's message the turn took in after it, came before its final however far behind that machine's clock runs.
      // Found by the turn, not by what came since, so a later turn's reply leaves the decision as it was.
      const firsts = runId === undefined ? [] : [runId, ...runs.filter((x) => x.id !== runId && sameTurn(runs, x.id, runId)).map((x) => x.id)];
      const prefixes = firsts.map((id) => `${leadSource(thread.threadId, "reply:")}${id}:`);
      const own = c.newestWith(r, prefixes);
      const took = own === undefined ? [] : c.peopleAfter(r, own).filter((p) => reach(p.message) === "in").map((p) => p.createdMs);
      const cutoff = Math.max(m.createdMs ?? 0, own ?? 0, ...took);
      const before = c.lastSourceBefore(r, leadSource(thread.threadId, ""), cutoff, (p) => reach(p) === "waiting");
      // Every bubble's opening ids, as the chat records them, so one named past the first paragraph counts too.
      const text = m.text ?? "";
      const final = { text, parts: partsOf(text) } as ChatMessage;
      const ids = addressedIds(final) ?? [];
      const repeats = (source: string) => {
        const answered = replyIds(source, thread.threadId);
        const positions = ids.map((id) => answered.indexOf(id));
        if (positions.includes(-1)) return false;
        const reordered = positions.some((position, index) => index > 0 && position < positions[index - 1]!);
        if (reordered && !source.endsWith(`:${replyHash(text)}`)) return false;
        const posted = c.bySource(r, source);
        return posted !== undefined && repeatsReply(hub, final, posted);
      };
      if (before && isReplyOf(before, thread.threadId) && sameTurn(runs, replyTurn(before, thread.threadId), runId) && repeats(before)) continue;
      // A final naming only messages one of its turn's replies answered, in that reply's words, is the reply again even
      // after a person wrote or the turn replied since: it doesn't answer the newer message, which waits for its own answer.
      if (ids.length > 0 && c.sourcesWith(r, prefixes).some(repeats)) continue;
      const old = (m.createdMs ?? 0) < since;
      const { history: _, ...fresh } = m;
      const added = c.add(r, old ? { ...fresh, history: "lead_message" } : { ...fresh, reach });
      if (added.created && !old && added.message.author === "lead") {
        landed = true;
        unshown(hub, r, added.message);
      }
    } catch (error) {
      console.warn("chat: lead message not added:", error);
    }
  }
  // A reply that lands after its run's end (the machine back) still gets the "Done in…" stamp its run end couldn't give.
  if (landed) {
    try {
      stampLatest(hub, r, thread.threadId);
    } catch (error) {
      console.warn("chat: the closing reply not stamped:", error);
    }
  }
  // The lead is told of a turn it made up in any text its session holds, posted or not: its next turn reads them all.
  // As many as the chat has kept (none from before the chat).
  for (const m of messages ?? []) {
    const at = parseMs(m.createdAt);
    if (m.role === "assistant" && at !== undefined && at >= since) madeUp(hub, r, leadSource(thread.threadId, m.id), m.text, at);
  }
  // A nudge of a turn that posted nothing flags no later turn's message.
  if (read && !read.going) c.dropNudge(leadSource(thread.threadId, ""));
  if (runOver(hub, thread)) {
    for (const cut of c.streamingFrom(r, leadSource(thread.threadId, ""))) {
      try {
        c.finish(cut, leadText(cut.text));
      } catch (error) {
        console.warn("chat: cut-off reply not finished:", error);
      }
    }
  }
  try {
    state(hub, r);
  } catch (error) {
    console.warn("chat: state not told:", error);
  }
  if (read) reconcileAsks(hub, r, thread, (first) => turnIncludes(read.runs, first, (id) => read.completed.has(id)));
  return messages !== undefined;
}

/** The replies whose made-up turn a hub told their lead of, by `source`: each mirror reads them all again. */
const madeUpTold = new WeakMap<Hub, Set<string>>();

/**
 * A reply that landed went on with a turn it made up (`Human: …`): logged, and the lead told with its next wake that the
 * person never wrote it. Its session still holds the whole reply, so without this line its next turn reads that turn as
 * the person's message and acts on it. Once per reply: `createdMs` (a reply read off the session) at or before the
 * lead's last wake was told already, by a hub before a restart.
 */
function madeUp(hub: Hub, r: ProjectRef, source: string, reply: string, createdMs?: number): void {
  const line = madeUpLine(reply);
  if (line === undefined) return;
  const told = madeUpTold.get(hub) ?? new Set<string>();
  madeUpTold.set(hub, told);
  if (told.has(source)) return;
  told.add(source);
  const woken = parseMs(leads(hub).records.leadGet(r)?.lastWakeAt ?? "");
  if (createdMs !== undefined && woken !== undefined && createdMs <= woken) return;
  const turn = reply.slice(madeUpAt(reply)).trim();
  console.warn(`chat: lead reply ${source} cut before a turn it made up: ${[...turn].length} characters from "${/^[^:]*:/.exec(turn)?.[0] ?? ""}"`);
  leads(hub).wakes.trigger(r, { kind: "line", line: "made_up", text: line });
}

/** The project whose lead runs in `thread`. */
function leadProject(hub: Hub, thread: ThreadRef): ProjectRef | undefined {
  return leads(hub)
    .records.leadsList()
    .find((l) => !l.removed && l.threadId === thread.threadId && threadMachineOf(l) === thread.machineId)?.projectRef;
}

/**
 * Lands every reply of the leads (on `machine`, else everywhere) that isn't in their chat yet: one said while the hub
 * was down, or while it couldn't read the lead's machine. Idempotent by each reply's `source`.
 */
export async function landMissed(hub: Hub, machine: MachineId | undefined): Promise<void> {
  for (const lead of leads(hub).records.leadsList()) {
    const r = lead.projectRef;
    const thread = threadOf(lead);
    if ((machine !== undefined && machine !== thread.machineId) || !chat(hub).historyRead(r)) continue;
    const replies = new Map<string, string>();
    const through = events(hub).head();
    // Ends whose replies landed only now (the machine was away) are checked for research owed as well.
    if ((await mirror(hub, r, thread, undefined, replies)) && !leads(hub).records.handingOff(r)) owed(hub, r, thread, replies, through);
  }
}

/** For the snapshot and fleetd_status: the chat state of each project in the caller's list. */
export function states(hub: Hub, caller: Caller): ProjectChatState[] {
  let projects;
  try {
    projects = listedFor(hub, caller, store(hub).projectsShown()).items;
  } catch {
    return [];
  }
  const leadThreads = new Map<string, ThreadRef>();
  for (const lead of leads(hub).records.leadsList()) {
    leadThreads.set(`${lead.projectRef.machineId}/${lead.projectRef.projectId}`, threadOf(lead));
  }
  const threadPairs = [...new Map([...leadThreads.values()].map((t) => [`${t.machineId}\0${t.threadId}`, [t.machineId, t.threadId] as const])).values()];
  const threadStates = new Map<string, { status?: string; asleep?: boolean }>();
  if (threadPairs.length > 0) {
    for (const row of hub.db.conn
      .query<{ m: string; t: string; status: string | null; asleep: number | boolean | null }, [string]>(
        `SELECT machine_id AS m, thread_id AS t, json_extract(data, '$.status') AS status, json_extract(data, '$.asleep') AS asleep
         FROM threads WHERE (machine_id, thread_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
      )
      .all(JSON.stringify(threadPairs))) {
      threadStates.set(`${row.m}/${row.t}`, {
        ...(row.status !== null ? { status: row.status } : {}),
        ...(row.asleep === 1 || row.asleep === true ? { asleep: true } : {}),
      });
    }
  }
  const batch = chat(hub).stateBatch();
  return projects.flatMap((p) => {
    const r = { machineId: p.machineId, projectId: p.projectId };
    const thread = leadThreads.get(`${r.machineId}/${r.projectId}`) ?? null;
    const threadState = thread ? (threadStates.get(`${thread.machineId}/${thread.threadId}`) ?? null) : null;
    try {
      return [chatState(hub, r, { thread, threadState, batch })];
    } catch {
      return [];
    }
  });
}

/** Resolves after `ms`, or as the hub stops. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

const FOLLOWED: HubEventType[] = [
  "thread.started",
  "thread.completed",
  "thread.failed",
  "thread.interrupted",
  "thread.waiting",
  "lead.started",
  "machine.online",
  "ai_connections.changed",
  "write.expired",
  "write.waiting",
  "write.delivered",
  "request.opened",
  "request.updated",
  "mcp.oauth",
  "change.held",
  "change.state",
];

/** The events that end a lead's run. */
const RUN_ENDS: HubEventType[] = ["thread.completed", "thread.failed", "thread.interrupted"];

/** One followed event. */
async function onEvent(hub: Hub, event: HubEvent): Promise<void> {
  const signal = hub.shutdown.signal;
  switch (event.type) {
    case "request.opened":
    case "request.updated": {
      const id = (event.data as { requestId?: unknown } | undefined)?.requestId;
      if (typeof id === "string") await showRequest(hub, id);
      return;
    }
    case "change.held":
    case "change.state":
      // A change became a person's to merge, or no longer is.
      if (event.machineId !== undefined && event.projectId !== undefined) state(hub, { machineId: event.machineId, projectId: event.projectId });
      return;
    case "mcp.oauth": {
      if ((event.data as { status?: unknown } | undefined)?.status !== "connected") return;
      settleEveryBot(hub);
      return;
    }
    case "write.expired": {
      // A research ask in a send that never reached the lead may go again.
      const request = (event.data as { clientRequestId?: unknown } | undefined)?.clientRequestId;
      if (typeof request === "string") {
        askExpired(hub, request);
        recoveryExpired(hub, request);
        // Pending orders it carried wake the lead again: a dropped send never loses one.
        if (event.machineId !== undefined && event.threadId !== undefined) leads(hub).wakes.givenBack({ machineId: event.machineId, threadId: event.threadId }, request);
      }
      return expired(hub, event.data);
    }
    case "write.waiting":
      return waitsForMachine(hub, event.data, event.machineId);
    case "write.delivered":
      return waitsForMachine(hub, event.data, undefined);
    case "ai_connections.changed":
      // A model switched on may be the one a held message waits for.
      for (const r of chat(hub).heldProjects()) if (!leads(hub).noModel(r)) await sendHeld(hub, r);
      return;
    case "machine.online": {
      const machine = event.machineId;
      if (machine === undefined) return;
      // machine.online can be logged before the hub's subscription to the node is live.
      void (async () => {
        await within(executors(hub).awaitLive(machine, signal), LINK_WAIT_MS).catch(() => undefined);
        if (!signal.aborted) await landMissed(hub, machine);
      })();
      // Any waiting bot's held messages can now be placed on the newly online machine.
      for (const r of chat(hub).heldProjects()) await sendHeld(hub, r);
      return;
    }
  }
  if (event.type === "lead.started") {
    if (event.machineId !== undefined && event.projectId !== undefined) {
      await sendHeld(hub, { machineId: event.machineId, projectId: event.projectId });
    }
    return;
  }
  if (event.machineId === undefined || event.threadId === undefined) return;
  const thread = { machineId: event.machineId, threadId: event.threadId };
  const r = leadProject(hub, thread);
  if (!r) return;
  if (event.type === "thread.started") state(hub, r);
  else {
    try {
      await ended(hub, r, thread, event);
    } finally {
      // A Restart lead waiting on this turn's end starts the new session now.
      if (RUN_ENDS.includes(event.type)) leads(hub).runEnded(thread);
    }
  }
}

/** Research whose agents all finished, its answer not yet given by a run's own reply (`replies`, as the mirror that
 * read the session found them, for the runs that ended before the read began: `through`): settled, or the lead asked
 * once. Settling doesn't wait for the lead to be idle; asking waits for no turn still to come: one running, or a send to
 * the session not yet delivered. */
function owed(hub: Hub, r: ProjectRef, thread: ThreadRef, replies: ReadonlyMap<string, string>, through: number): void {
  try {
    const queued = hub.db.all<{ n: number }>("SELECT 1 AS n FROM queued_writes WHERE machine_id = ?1 AND thread_id = ?2 LIMIT 1", [thread.machineId, thread.threadId]).length > 0;
    checkOwed(hub, r, thread, replies, leadWorking(hub, r) || queued, through);
  } catch (error) {
    console.warn("chat: owed research not checked:", error);
  }
}

/** A lead run's end or other move: its message lands, an unanswered message is asked for, the reply that closed an order is stamped. */
async function ended(hub: Hub, r: ProjectRef, thread: ThreadRef, event: HubEvent): Promise<void> {
  if (RUN_ENDS.includes(event.type)) stopLanded(hub, thread, event.type);
  const replies = new Map<string, string>();
  // The runs ended before the read begins are the ones it has the replies of.
  const through = events(hub).head();
  const read = await mirror(hub, r, thread, undefined, replies);
  if (!leadProject(hub, thread) || leads(hub).records.handingOff(r)) return;
  // A person's message the turn left with no reply asks the lead once, with every reply it made landed first; while a
  // next turn already runs, which may still answer it, the ask waits for that turn's end.
  if (event.type === "thread.completed" && read) {
    try {
      if (leadWorking(hub, r)) unansweredLater(hub, r, thread, event.seq);
      else if (unanswered(hub, r, thread, event.seq)) state(hub, r);
    } catch (error) {
      console.warn("chat: an unanswered message not checked:", error);
    }
    try {
      // Only with the lead idle: a turn still running (the Send Now's own) may yet answer what it pushed aside, and is
      // checked at its own end.
      if (!leadWorking(hub, r)) interruptedLeft(hub, r);
    } catch (error) {
      console.warn("chat: a message Send Now pushed aside not checked:", error);
    }
  }
  if (event.type === "thread.completed" && read) owed(hub, r, thread, replies, through);
  if (RUN_ENDS.includes(event.type)) {
    // The reply that closed an order keeps its "Done in…" stamp, whoever reads the chat later.
    try {
      if (stampClosed(hub, r, thread.threadId, event.seq)) state(hub, r);
    } catch (error) {
      console.warn("chat: the closing reply not stamped:", error);
    }
  }
}

/**
 * Follows the leads until the hub stops: their turns starting and ending (the chat's working state, each turn's message
 * landing as it ends), and a lead starting (messages held for it go in). A turn's text never streams: a text can't be
 * known as the turn's last until the turn ends (W810). The lead's working state, "writing" among it, shows meanwhile.
 */
export async function run(hub: Hub): Promise<void> {
  const signal = hub.shutdown.signal;
  leadWiring(hub).hooks.unansweredAsk = (r) => dueAskOf(hub, r, leadWorking(hub, r));
  leadWiring(hub).hooks.leadWorking = (r) => leadWorking(hub, r);
  // The machine stays running across back-to-back turns: there may be no thread.completed until the queue
  // drains. The follow has each run's own end, after its texts (or together in a snapshot after a relink).
  // Mirror the same stored replies, never manufacture a thread end: the lead still has work to do.
  const ex = executors(hub);
  ex.sinks.thread = (machineId, { sessionId: threadId, event }) => {
    if (signal.aborted || (event.type !== "run" && event.type !== "snapshot")) return;
    if (event.type === "run" ? event.status !== "completed" : !event.runs.some((r) => r.status === "completed")) return;
    const thread = { machineId, threadId };
    if (!ex.views.busy(thread)) return;
    const r = leadProject(hub, thread);
    if (r) void mirror(hub, r, thread).catch((error) => console.warn("chat: busy lead replies not read:", error));
  };
  // The cursor first: a request that moves while the start shows the open ones is an event after it, followed below.
  // Showing is safe to repeat.
  let cursor = await startup(hub);
  await landMissed(hub, undefined);
  // Wakes to a lead still on their way died with the last hub: research still owed asks its lead again, once the
  // replies it missed landed and were checked.
  try {
    resumeOwed(hub);
    recoveryExpired(hub);
  } catch (error) {
    console.warn("chat: owed research not resumed:", error);
  }
  // Held messages from before a restart, and every minute after, go when they can.
  void (async () => {
    while (!signal.aborted) {
      try {
        for (const r of chat(hub).heldProjects()) await sendHeld(hub, r);
      } catch (error) {
        if (signal.aborted) return;
        console.warn("chat: held messages not sent:", error);
      }
      await pause(HELD_RETRY_MS, signal);
    }
  })();
  const log = events(hub);
  while (!signal.aborted) {
    try {
      const page = await log.wait({ cursor, types: FOLLOWED, timeoutSec: 3600 }, signal);
      cursor = page.cursor;
      for (const event of page.events) {
        if (signal.aborted) return;
        try {
          await onEvent(hub, event);
        } catch (error) {
          console.warn(`chat: ${event.type} not followed:`, error);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      console.warn("chat: event log read failed:", error);
      await pause(1000, signal);
    }
  }
}

