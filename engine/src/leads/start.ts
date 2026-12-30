// A project's lead starting (the hub's hub/leads/index.ts `start`, `restart`, `autoStart` and `launch`, and
// tools.ts `lead_start`): a thread on the project's machine, started with the lead prompt plus
// the digest. A project with no repo's lead does its own work, from `assistant.start` in the assistant role.
//
// What the hub keeps in memory, and where it is here:
// - One promise chain that serializes start and restart, so two calls for one project launch one thread. Here it is
//   the lease `lead:<machine>/<project>`, held across the launch, which waits on the machine with no transaction
//   open: the second caller waits for the lease, then finds the lead the first started.
// - The launch through the executor (the tasks area's sessions), the profiles, memory and people the start reads:
//   ./ports.ts `starts`.
//
// A fresh session (the lead is cold, its MCP servers changed, or its profile switch is due) and the switch itself are
// ./fresh.ts, through `relaunch` here.
//
// A new bot's lead starts as the bot is made (`startAhead`, the hub's `startAhead`), on a machine that takes a launch
// with no turn (CAP_LAUNCH_AHEAD): its computer comes up and claude waits, and the start text goes in with the first
// message, which finds the lead there and goes in as a send. Its `lead.started` says what that start hung on
// (`shapeOf`): a bot whose repos came in before its first turn (the app's New bot adds them after making it) keeps
// that session, its first message saying the repos (`aheadNote`); one that would start in another role now starts
// fresh at its first message or wake (`aheadStale`, through ./fresh.ts), and `lead_start` starts one that hasn't run a
// turn for real. An early start that can't go says nothing in the chat; the first message starts the lead as it
// would have.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChatMessage, Lead, LeadStartInput, LeadStartOutput, ProjectRef, ProjectSummary, Workstream } from "fleetd/contracts";
import { renderLeadStart, reposBlock, startPrompt, whole } from "fleetd/hub/leads/prompt";
import { uuidFrom } from "fleetd/hub/executor/ids";
import { resultMoved, type ResultLines, resultSent } from "./owed.ts";
import { ownAgain, ownFollows, runsNow } from "./own_turn.ts";
import { bindRun, bindSend, type Origin, ownRequestId } from "./requester.ts";
import { directTurnPerson, leadGroup, linkedAccepted, NO_ASKER, payer, wireGroup } from "./dispatch.ts";
import { moveWrites, retireStartRetries } from "./move_writes.ts";
import * as stranded from "../train/stranded.ts";
import { isoMs } from "fleetd/hub/store/time";
import type { StoredLead } from "./lead_wakes.ts";
import { companyOf } from "fleetd/shared/ai_models";
import { isConnectionModel } from "fleetd/shared/connections";
import { CAP_ASSISTANT, CAP_CODEX, CAP_EXACT_LEAD, CAP_LAUNCH_AHEAD, CAP_ONE_LEAD_MODE, CAP_OPENCODE, CAP_ROUTINE_JOINS, CAP_XAI_KEY } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { ToolError } from "fleetd/shared/errors";
import { acquireLease, append, byBot, eventsFirst, failure, keepingLease, outside, requireRole, type Service, together, type Tx, viewing } from "../area.ts";
import { machine, machineLink } from "../link/area.ts";
import { requireHome } from "../machines/own.ts";
import { computerBoxes, heldAt, providedOn } from "../plugs.ts";
import { computersKept, moveOpen, opensWith } from "../plugs/leads.ts";
import { advice, lacking } from "../machines/node_requires.ts";
import { type Offer, offerTo } from "../machines/node_update.ts";
import { connectionRefusal, endpointKey } from "../projects/connections.ts";
import { offClaude, providerOfModel } from "../tasks/model_provider.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { chatRequestId, machineBack, retireStoppedWakes } from "../tasks/queue/index.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { checkReceipts } from "./receipts.ts";
import { adoptDrafts, legacyDrafts, releaseLaunch, settleParked, stoppedDraft } from "./legacy_drafts.ts";
import { tracked } from "../tasks/executor/store.ts";
import { stopThread } from "../tasks/follow.ts";
import { recordActivity } from "../chat/activity.ts";
import type { CapacitySwitch } from "../projects/capacity.ts";
import { agentsPin, assistantModels } from "../projects/picks.ts";
import { runsOnLabel } from "../projects/profiles.ts";
import { usageTagsEnabled } from "../projects/settings.ts";
import { modelAccountKey } from "fleetd/hub/claude_accounts/setup";
import { waitingOnLimit } from "../tasks/usage/usage.ts";
import { forLead, isRefusal } from "../vault/claude_accounts.ts";
import { forLead as modelForLead } from "../vault/model_accounts.ts";
import { reconcileSoon } from "../vault/deliver.ts";
import { leadAsks, leadSet } from "../mcp_servers/store.ts";
import { afterFirstLaunch, cutOffSeq, digestToSend, idleSent, leadGet, lockWakes, needsDraftLead, ordersForTurn, threadOf, triggerLines } from "./lead_wakes.ts";
import { resumeSwitchedMessages } from "./chat.ts";
import { leftOut, uncopiedLine } from "./failover.ts";
import { launchProfile, recentChat, startedAgainText, switchModel } from "./fresh.ts";
import { stoppedOn } from "../vault/account_stop.ts";
import { followEarlyEnd } from "./follow.ts";
import { replayLater, waitingForReply } from "./recovery.ts";
import { leadOf } from "./leads.ts";
import { folderHeads, folderPaths } from "./folder_copies.ts";
import { earlierFolders, ensureOnOwnMachine } from "./folders.ts";
import { connectModel, hostedNoModel, noModelOn, switchOnModel } from "./no_model.ts";
import { HomeWait, pickForNewLead, stickyTarget } from "./place.ts";
import { type LeadProfile, ports } from "./ports.ts";
import { servedModels } from "../projects/models.ts";
import { giveRulesAtStart } from "../projects/setups.ts";
import { prompts } from "./prompts.ts";
import { reposOn } from "./runs_on.ts";

/** How long a start holds the project's lease: a launch is shorter than this, or a second start may begin. */
const LOCK_SECONDS = 120;
/** How often a start waiting for the lease looks again. */
const LOCK_POLL_MS = 200;
/** How long a start waits for another start of the same lead to end before it gives up: tests shorten it. */
export const lockWait = { ms: LOCK_SECONDS * 1000 };
/**
 * The reason a start gave up waiting on another start of the same lead that is still under way: nothing was refused,
 * so its caller says no "couldn't start" line and tries again shortly (./chat.ts), as that start may yet succeed.
 */
export const START_BUSY = "lead_start_busy";
/** The refusal a start of a lead with a capacity move under way gets: tried again shortly (`startBusy`). */
export const moveBusy = (r: ProjectRef) =>
  new ToolError("failed", `The lead of ${r.projectId} is moving to another computer.`, "Try again shortly.", START_BUSY);
/** Whether `error` is a start that gave up waiting on another start of the same lead (`START_BUSY`). */
export const startBusy = (error: unknown): boolean => error instanceof ToolError && error.reason === START_BUSY;

/** What an order for a project without a lead did about the lead: it had one, this call started it, or it waits. */
export type AutoStart = { kind: "running"; lead: Lead } | { kind: "started"; lead: Lead } | { kind: "held"; error: ToolError; message: string };

const heldBy = (error: ToolError): AutoStart => ({ kind: "held", error, message: error.message });
const key = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;
const launching = new AsyncLocalStorage<{ holder: string; dispatched: boolean }>();

/**
 * Runs `work` holding the project's lease, waiting for whoever holds it now. `check`, when given, reads in the
 * transaction that takes the lease (one transaction, not two), and `work` gets what it read; one that throws takes no
 * lease. `renew`: the lease is renewed while `work` runs, for work that may outlast LOCK_SECONDS (a lead's move).
 */
export async function locked<T, C = undefined>(
  service: Service,
  team: string,
  r: ProjectRef,
  work: (checked: C) => Promise<T>,
  check?: (tx: Tx) => Promise<C>,
  { renew = false }: { renew?: boolean } = {},
): Promise<T> {
  const name = `lead:${key(r)}`;
  const holder = `${service.instance.id}:${crypto.randomUUID()}`;
  const deadline = Date.now() + lockWait.ms;
  let checked = undefined as C;
  const take = (tx: Tx) =>
    acquireLease(tx, name, holder, LOCK_SECONDS).then(async (held) => {
      if (held && check) checked = await check(tx);
      return held;
    });
  while (!(await service.db.transaction(team, take))) {
    if (Date.now() > deadline) throw new ToolError("failed", `Another start of the lead of ${r.projectId} on ${r.machineId} is still under way.`, "Try again shortly.", START_BUSY);
    await Bun.sleep(LOCK_POLL_MS);
  }
  const attempt = { holder, dispatched: false };
  const run = () => launching.run(attempt, work, checked);
  try {
    return renew ? await keepingLease(service, team, name, holder, LOCK_SECONDS, run) : await run();
  } finally {
    await service.db.transaction(team, (tx) => releaseLaunch(tx, r, attempt)).catch((error: unknown) => {
      console.warn(`lead start of ${key(r)}: lease not released, it runs out: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/** What a start read of the project already, in its transaction: not read again. */
type Known = { project: ProjectSummary | undefined; launchModel?: string; alternative?: boolean };

/** Why the project's lead doesn't start; undefined when it may. Throws for a project that is gone. */
async function refusal(tx: Tx, service: Service, r: ProjectRef, known?: Known): Promise<ToolError | undefined> {
  const { sources } = ports(service);
  const [note, project] = await together(sources.archived(tx, r), known ? Promise.resolve(known.project) : sources.project(tx, r));
  if (note) return new ToolError("invalid", note.message, note.fix);
  if (!project) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, `Call project_get with machineId ${r.machineId} and no projectId.`);
  if (project.archivedAt !== undefined) {
    return new ToolError("invalid", `${project.title} is archived: its lead doesn't start.`, "Bring it back with project_archive (archived false) or in the app; a message waits until then.");
  }
  return undefined;
}

/**
 * Why a launch of the project's lead is refused now: `refusal`, or its login out of usage (the hub's `Leads.refusal`).
 * A restart asks first, so a refused one never stops the turn under way.
 */
export async function launchRefusal(tx: Tx, service: Service, r: ProjectRef, what = "started", known?: Known, target?: string, origin?: Origin): Promise<ToolError | undefined> {
  const refused = await refusal(tx, service, r, known);
  if (refused) return refused;
  let on = target;
  if (on === undefined) {
    const existing = await leadGet(tx, r);
    try {
      on = existing ? await stickyTarget(tx, service.clock.now(), existing) : await pickForNewLead(tx, service.clock.now(), r);
    } catch (error) {
      if (error instanceof HomeWait) return error;
      on = existing ? threadOf(existing).machineId : r.machineId;
    }
  }
  const model = known?.launchModel ?? (await launchProfile(tx, service, r, undefined, true)).model;
  const person = await payer(tx, r, origin);
  if (person === null) return new ToolError("invalid", NO_ASKER);
  const account = await checkedAccount(tx, service, r, what, on, model, person, known?.alternative);
  return account instanceof ToolError ? account : undefined;
}

export class AccountWait extends ToolError {}

async function checkedAccount(tx: Tx, service: Service, r: ProjectRef, what: string, on: string, model: string | undefined, person?: string, alternative = false) {
  // On an added endpoint there is no account: its key, and whether that endpoint is at its limit.
  const endpoint = endpointKey(model);
  const refused = await connectionRefusal(tx, model, on);
  if (refused) return new AccountWait("invalid", refused.message, refused.fix);
  const provider = providerOfModel(model ?? "");
  const account = endpoint ? undefined : provider ? await modelForLead(tx, provider, on, person ? { person } : undefined) : await forLead(tx, r, on, person);
  if (!account && !endpoint && (await noModelOn(tx, r, model))) return switchOnModel();
  if (!account && !endpoint && on === RUNNER_ID && (await hostedNoModel(tx, r, model))) return connectModel();
  // Its machine's link went since it was picked: the start waits for the machine, as for one that was never there.
  if (isRefusal(account)) return (await machineLink(tx, on))?.linked ? new AccountWait("invalid", account.message, account.fix) : new ToolError("machine_offline", account.message, account.fix);
  if (alternative && !account && !endpoint && !(await machineLink(tx, on))?.ready) return new ToolError("invalid", "The computer's login is unavailable.");
  if (alternative && account && (await stoppedOn(tx, modelAccountKey(provider ?? "claude", account)))) return new ToolError("invalid", "That provider refuses the account too.");
  const paused = await ports(service).sources.usageGate(tx, r, service.clock.now(), { machineId: on, provider, account, endpoint, alternative: alternative ? model : undefined });
  if (paused === undefined) return account;
  if (account?.kind === "person") return new AccountWait("invalid", await waitingOnLimit(tx, modelAccountKey(provider ?? "claude", account), paused));
  return new AccountWait(
    "invalid",
    `The lead was not ${what}: ${paused}.`,
    "It goes on by itself at the reset. Once the login has capacity, the human can press Resume at the end of the \"Blocked: …\" line above the message box in the paused bot's chat.",
  );
}

async function startOrders(tx: Tx, service: Service, r: ProjectRef) {
  const open = await ports(service).sources.orders(tx, { projectRef: r, state: "open", limit: 100, prompt: "start" });
  if (!legacyDrafts(service).enabled) return open;
  await adoptDrafts(tx, service, r, "launch");
  const ids = open.filter((order) => !order.brief).map((order) => order.workstreamId);
  if (!ids.length) return open;
  const marked = await tx<{ id: string }[]>`select 'W' || n as id from workstreams where 'W' || n = any(${tx.array(ids, "text")}) and draft_event is not null`;
  return open.filter((order) => !marked.some(({ id }) => id === order.workstreamId));
}

/** The orders waiting for this lead whose request says more than its title, oldest first, as a wake says a new order. */
function waitingOrders(open: Workstream[]) {
  const triggers = open
    .reverse()
    .filter((w) => w.brief === undefined && (w.startedBy || w.source.text.trim() !== w.title.trim()))
    .map((w) => ({ kind: "intent" as const, workstreamId: w.workstreamId, text: w.source.text }));
  return {
    text: triggers.length === 0 ? undefined : `Orders waiting for you:\n${triggerLines(triggers).join("\n")}`,
    included: triggers.map((trigger) => trigger.workstreamId),
    drafts: open.filter((w) => w.brief === undefined).map((w) => w.workstreamId),
  };
}

/** What a session launched as `launched` (`launchedOf`) runs: its model and the endpoint it is on, effort and fast mode, without the profile's name. */
export function sessionSettings(launched: string): string {
  try {
    const { model, effort, fast, ultrafast, endpoint } = JSON.parse(launched) as { model?: string | null; effort?: string; fast?: boolean; ultrafast?: boolean; endpoint?: string };
    return JSON.stringify({ model: model ?? null, effort, fast, ...(ultrafast === true ? { ultrafast } : {}), endpoint });
  } catch {
    return launched;
  }
}

/** What a session started on `p` is launched with, as the lead's row keeps it (`profile_launched`). */
// `ultrafast` only when set, so a lead launched before speeds reads as launched on what it runs.
export const launchedOf = (p: { name: string; model?: string; effort?: string; fast?: boolean; ultrafast?: boolean; endpoint?: string }) =>
  JSON.stringify({ profile: p.name, model: p.model ?? null, effort: p.effort, fast: p.fast, ...(p.ultrafast === true ? { ultrafast: true } : {}), endpoint: p.endpoint });

/** Whether the project's lead does its own work (a bot with no repo, on a one-lead machine), and the machine's link. */
async function roleOf(tx: Tx, r: ProjectRef, project: ProjectSummary, on = r.machineId) {
  const link = await machineLink(tx, on);
  // On fleetd's computers a lead asks as on a person's own machine (the one lead mode), by its bot's "Ask me before it
  // acts". Its role stays a lead's.
  if (on === RUNNER_ID) return { link, manual: true, ownWork: false };
  const manual = link?.capabilities.includes(CAP_ONE_LEAD_MODE) === true;
  return { link, manual, ownWork: manual && (project.repos ?? []).length === 0 };
}

/** The bot's repos as its lead on `on` is told them, with the folders there that another took the place of. */
async function reposTold(tx: Tx, r: ProjectRef, project: ProjectSummary, on: string): Promise<string | undefined> {
  const list = await reposOn(tx, r, project.repos ?? [], on);
  const block = reposBlock(r, list);
  if (block === undefined) return undefined;
  const earlier: string[] = [];
  for (const repo of list) {
    if (repo.repoKey !== undefined || repo.checkout.projectId === r.projectId) continue;
    for (const path of await earlierFolders(tx, repo.checkout.projectId, on)) {
      earlier.push(`\`${repo.name}\` has an earlier folder at ${path}, left as it was when newer work came from another computer. What was changed or committed only there isn't in its folder above: look there before you call work of this repo lost.`);
    }
  }
  return [block, ...earlier].join("\n\n");
}

/** What a lead's start hangs on besides the digest: its role, its bot's repos, usage tags and the
 * model its agents are pinned to (`agentsPin`). */
const shapeOf = (r: ProjectRef, project: ProjectSummary, ownWork: boolean, usageTags: boolean, pin: { agents?: string }) =>
  JSON.stringify({ ownWork, repos: reposBlock(r, project.repos ?? []) ?? null, ...(usageTags ? { usageTags } : {}), ...pin });

/**
 * What the lead's session was started on, while it was started ahead (`startAhead`) and hasn't run a turn: no run of
 * its thread began or ended in the event log. Undefined for any other session.
 */
export async function aheadUnrun(tx: Tx, lead: StoredLead): Promise<string | undefined> {
  // Its start is its bot's event; its runs are its thread's, on the machine it runs on.
  const [started] = await tx<{ shape: string | null }[]>`select data #>> '{data,shape}' as shape from events
    where type = 'lead.started' and machine_id = ${lead.projectRef.machineId} and thread_id = ${lead.threadId} order by seq desc limit 1`;
  if (started?.shape == null) return undefined;
  const [ran] = await tx`select 1 from events where machine_id = ${threadOf(lead).machineId} and thread_id = ${lead.threadId}
    and type in ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted') limit 1`;
  return ran ? undefined : started.shape;
}

/**
 * How a lead started ahead that hasn't run a turn differs from its bot now: undefined when it doesn't (or it is no
 * such lead); `restart` when its role, usage tags or its agents' model changed, else
 * `repos`, the bot's repos block as it is now (null for none).
 */
async function aheadChange(tx: Tx, service: Service, lead: StoredLead): Promise<{ restart: "role" | "usage tags" | "agents' model" } | { repos: string | null } | undefined> {
  const shape = await aheadUnrun(tx, lead);
  if (shape === undefined) return undefined;
  const project = await ports(service).sources.project(tx, lead.projectRef);
  if (!project) return undefined;
  const ownWork = (await roleOf(tx, lead.projectRef, project, threadOf(lead).machineId)).ownWork;
  const usageTags = await usageTagsEnabled(tx, lead.projectRef);
  const pin = await agentsPin(tx, lead.projectRef);
  const now = shapeOf(lead.projectRef, project, ownWork, usageTags, pin);
  if (shape === now) return undefined;
  let was: { ownWork?: unknown; usageTags?: boolean; agents?: string } = {};
  try {
    was = JSON.parse(shape);
  } catch {
    // A shape this code doesn't read: taken as another role, so the lead starts as it is now.
  }
  if ((was.usageTags === true) !== usageTags) return { restart: "usage tags" };
  if (was.agents !== pin.agents) return { restart: "agents' model" };
  return was.ownWork !== ownWork ? { restart: "role" } : { repos: (await reposTold(tx, lead.projectRef, project, threadOf(lead).machineId)) ?? null };
}

/**
 * A lead started ahead that hasn't run a turn, whose role, usage tags or agents' model changed since
 * that start: its next turn starts a fresh session (./fresh.ts). One whose bot only got (or
 * lost) repos since, as a new bot's dialog adds them after making it, keeps its session: its next message says the
 * repos (`aheadNote`), and its machine puts their checkouts in, never a second session.
 */
export async function aheadStale(tx: Tx, service: Service, lead: StoredLead): Promise<string | undefined> {
  const change = await aheadChange(tx, service, lead);
  return change && "restart" in change ? change.restart : undefined;
}

/**
 * What goes ahead of the next message to a lead started ahead that hasn't run a turn, whose bot's repos changed since
 * that start was built: the repos as they are now, in place of what the start above it says. False forbids a send
 * when the session's usage tags or agents' model no longer match. Undefined for any other.
 */
export async function aheadNote(tx: Tx, service: Service, lead: StoredLead): Promise<string | false | undefined> {
  const change = await aheadChange(tx, service, lead);
  if (change && "restart" in change && change.restart !== "role") return false;
  if (!change || !("repos" in change)) return undefined;
  const now = change.repos ?? "## Repos\nThis bot holds no repo besides its own directory.";
  return `The bot's repos changed since the start above was written; as they are now:\n\n${now}`;
}

/**
 * A lead's session that a fresh one replaced: nothing is sent to it any more, so on fleetd's computers it ends now,
 * once nothing is under way in it, rather than at its idle end, its computer paid for beside the new one's until then.
 * With no transaction open; never throws. One still at something, or not reached, is left to that idle end.
 */
export async function endReplaced(service: Service, team: string, was: Pick<StoredLead, "projectRef" | "threadId" | "runsOn">): Promise<void> {
  const thread = threadOf(was);
  if (thread.machineId !== RUNNER_ID) return;
  await stopThread(service, team, thread, false, "ifIdle", true)
    .catch((error: unknown) => console.info(`leads: the replaced session ${thread.threadId} of ${key(was.projectRef)} wasn't stopped; its idle end ends it: ${failure(error)}`));
}

/**
 * A lead's session started ahead that a fresh one replaced before it ran a turn: stopped, so its computer (kept
 * alive while it lives) and its waiting claude end now. With no transaction open; never throws. A failure
 * is logged, and the machine's own idle end ends it after its idle time.
 */
export async function endAhead(service: Service, team: string, was: Pick<StoredLead, "projectRef" | "threadId" | "runsOn">): Promise<void> {
  const { machineId } = threadOf(was);
  await executors(service)
    .call(team, machineId, "stop", { op: "stop", sessionId: was.threadId, removeWorktree: false }, READ_TIMEOUT_MS)
    .catch((error: unknown) => console.info(`leads: the session started ahead of ${was.projectRef.machineId}/${was.projectRef.projectId} on ${machineId} wasn't stopped; its idle end ends it: ${failure(error)}`));
}

/**
 * Launches the project's lead at `sessionGeneration`; `first`, the message that starts it, ends its first message.
 * `ahead`: with no turn, the machine keeping the start text for the session's first send (`startAhead`).
 */
/**
 * A launch of a lead moving (./failover.ts, ./back.ts): on `on` (fleetd's computers, for a lead moved off its machine;
 * its bot's machine again, for one moving back), under `clientRequestId`, which names the session (the same move
 * launched again is the same session). `restore`: claude resumes the copy of the session staged on the node for it.
 */
/** `profile`: the profile to launch on, as `launchedOf` writes it, in place of the one chosen now. */
export type Elsewhere = { on: string; clientRequestId: string; restore?: true; profile?: string; removed?: boolean };

/** Checked before fencing the current lead, and again if the machine changes during launch: a
 * computer that can't confirm the model keeps its current session, which goes on serving the chat. */
export function switchBlocker(on: string, caps: readonly string[] | undefined, model: string | undefined, offer?: Offer): string | undefined {
  if (!model) return "The provider refused this lead model. Choose another model in Settings › AI & models.";
  // Native Codex confirms its provider and model before start/resume. Older Google ACP drivers do not.
  const provider = companyOf(model);
  if (on === RUNNER_ID && provider === "google" && !caps?.includes(CAP_EXACT_LEAD)) {
    return "Hosted computers can't confirm this model yet. Choose another model or retry after the update.";
  }
  const exact = on !== RUNNER_ID && caps && lacking(CAP_EXACT_LEAD, { capabilities: caps });
  if (exact) {
    const said = offer && advice(exact, offer.nodeVersion, offer.target, offer.tried);
    if (said?.update === true) return `${on} needs a fleetd update to switch lead models. Choose another computer or retry after the update.`;
    if (said?.update === false) return `${on}: ${said.why} Choose another computer or keep the current model.`;
    return `${on} needs fleetd ${exact.since} or later to switch lead models. Check for an update or choose another computer.`;
  }
  const required = provider === "openai" ? CAP_CODEX : provider === "xai" ? CAP_XAI_KEY : isConnectionModel(model) ? CAP_OPENCODE : undefined;
  const missing = required && lacking(required, { capabilities: caps ?? [] });
  if (missing) {
    // "Retry after the update" only while an update offered to `on` brings it (`offer`, ./node_update.ts `offerTo`).
    // Unread or not given, neither is claimed.
    const said = offer ? advice(missing, offer.nodeVersion, offer.target, offer.tried) : undefined;
    if (said?.update === true) return `${on} needs a fleetd update to run ${missing.for}. Choose another model or retry after the update.`;
    if (said?.update === false) return `${said.why} Choose another model.`;
    return `${on} needs fleetd ${missing.since} or later to run ${missing.for}, and whether an update offered to it brings that couldn't be read. Choose another model, or update fleetd on ${on} if an update is offered.`;
  }
  if (caps && !caps.includes(CAP_LAUNCH_AHEAD)) {
    return `${on} can't confirm this model yet. Choose another computer or retry after a compatible fleetd update.`;
  }
  return undefined;
}

type Change = {
  id: string; target: string; resume: boolean; carried: string[]; later?: ChatMessage[][]; old: StoredLead;
  recovery?: string;
  confirm?: (threadId: string) => Promise<{ text: string; carried: string[]; later: ChatMessage[][]; resume: boolean } | undefined>;
};
class Superseded extends Error {}

export async function stagedFolderChanged(tx: Tx, r: ProjectRef, change: Pick<Change, "id" | "old">, threadId: string, beforeRetirement = false) {
  const paths = await folderPaths(tx, r);
  // Before retirement only discard the candidate. A later edit during retirement still needs a fresh handoff.
  // An older holder stored no generations. Use the worker's snapshot from before launch in that case.
  const [changed] = await tx`update leads set switch_id = case when switch_id is not null then gen_random_uuid() end,
      switch_candidate = null, switch_candidate_ms = null
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and switch_candidate_ms is not null
    and ${beforeRetirement ? tx`switch_id is null and switch_candidate = ${change.id}` : tx`switch_id = ${change.id}`}
    and (coalesce((select folder_heads from ${computerBoxes(tx)} b where session_id = ${threadId}), switch_folder_heads) is distinct from ${folderHeads(tx, paths)}
      or exists (select 1 from ${computersKept(tx)} k where session_id = ${change.old.threadId})) returning 1`;
  return !!changed;
}

/** A staged session takes no turn until the publication transaction commits. A late one never receives work. */
export async function switchLaunch(service: Service, team: string, old: StoredLead, first: string | undefined, change: Omit<Change, "old">): Promise<Lead | undefined> {
  try {
    return await launch(service, team, old.projectRef, old.sessionGeneration + 1, first, true, undefined, undefined, { ...change, old });
  } catch (error) {
    if (!(error instanceof Superseded)) throw error;
    await service.db.transaction(team, (tx) => switchModel(tx, service, old.projectRef));
    return undefined;
  }
}

/** Every start of a bot's lead, as that bot: its first message says what the bot sees, whoever set the start off. */
const launch = (...start: Parameters<typeof launchNow>): Promise<Lead> => viewing(byBot(start[2]), () => launchNow(...start));

async function launchNow(service: Service, team: string, r: ProjectRef, sessionGeneration: number, first?: string, ahead = false, elsewhere?: Elsewhere, origin?: Origin, change?: Change, asked?: readonly string[], wakeClaim?: string, moved?: readonly string[], results?: ResultLines): Promise<Lead> {
  const { clock, db } = service;
  const { starts, sources } = ports(service);
  const served = await servedModels(service, team);
  await giveRulesAtStart(service, team, r);
  // Everything the start reads, read before the launch: a change that lands meanwhile reaches its next turn.
  const prepared = await db.transaction(team, async (tx) => {
    // The project is read once here, for the refusal, the digest and the start (three reads of it before).
    const [read, existing] = await together(sources.project(tx, r), leadGet(tx, r));
    const baseRefused = await refusal(tx, service, r, { project: read });
    if (baseRefused) throw baseRefused;
    // A capacity move under way launches the lead itself: no other start of it runs meanwhile.
    if (!elsewhere && (await moveOpen(tx, r))) throw moveBusy(r);
    const project = read as ProjectSummary;
    // Where this lead runs: explicit move target, else sticky on its current machine, else placement rule for a new lead.
    const on = elsewhere?.on ?? (existing ? await stickyTarget(tx, clock.now(), existing) : await pickForNewLead(tx, clock.now(), r));
    await requireHome(tx, r, on);
    // Check usage pause against the actual target machine `on` (never an old/offline machine we are moving off).
    // A second, unsupported choice during retirement cannot resurrect the old thread. Finish only the
    // exact previously approved launch, not a provider default. The executor checks it against its profile.
    const staged = change ? JSON.parse(change.target) as LeadProfile & { profile: string } : undefined;
    const pinned = elsewhere?.profile === undefined ? undefined : (JSON.parse(elsewhere.profile) as LeadProfile & { profile: string });
    const desired = await launchProfile(tx, service, r, served, !change);
    const person = await payer(tx, r, change?.carried.length ? { kind: "unknown", asked: change.carried } : origin);
    if (person === null) throw new ToolError("invalid", NO_ASKER);
    const model = (pinned ?? staged ?? desired).model;
    const account = await checkedAccount(tx, service, r, "started", on, model, person);
    if (account instanceof ToolError) throw account;
    // The machine its thread runs on when that isn't its bot's (`thread_machine`).
    const away = on !== r.machineId ? on : undefined;
    const at = isoMs(clock.now());
    const open = ordersForTurn(await startOrders(tx, service, r), person);
    const personalComputerOwner = change?.carried.length ? undefined : await directTurnPerson(tx, r, origin);
    // Every start is a new session: its digest is as of no wake, its idle line unshown, whatever the last one saw. The
    // row's cutoff is cleared only once the launch succeeded (below): one that fails leaves the old session's alone.
    const { text: state, idleSince } = await digestToSend(tx, clock, sources, r, undefined, true, { project, open, personalComputerOwner, wakeFollows: elsewhere?.removed });
    const waiting = waitingOrders(open);
    // Before the text that names it (`starts.models`): a pick saved in between makes the next turn fresh once more.
    const pin = await agentsPin(tx, r);
    const [set, role, memory, people, models, [checkout]] = await together(
      prompts(tx).current(r),
      roleOf(tx, r, project, on),
      starts.memory(tx, r),
      starts.people(tx),
      starts.models(tx, r, served),
      on !== r.machineId && on !== RUNNER_ID
        ? tx<{ workspace_root: string }[]>`
            select workspace_root from project_checkouts
            where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId} and run_machine_id = ${on} and repo_name = ''`
        : Promise.resolve([]),
    );
    const { link, manual, ownWork } = role;
    if (change?.recovery && launchedOf(desired) !== change.recovery) throw new Superseded();
    const leadProfile = pinned ? { ...pinned, name: pinned.profile } : staged && (change?.recovery || switchBlocker(on, link?.capabilities, desired.model)) ? { ...staged, name: staged.profile } : desired;
    if (change && (existing?.threadId !== change.old.threadId || existing.sessionGeneration !== change.old.sessionGeneration || launchedOf(leadProfile) !== change.target)) throw new Superseded();
    if (change) {
      const blocked = switchBlocker(on, link?.capabilities, leadProfile.model, await offerTo(tx, on, service));
      if (blocked) throw new ToolError("invalid", blocked);
    } else if (ahead && link?.capabilities.includes(CAP_LAUNCH_AHEAD) !== true) throw new ToolError("invalid", `${on}'s node doesn't start a lead ahead of its first message.`);
    // An older node can't decode the assistant role and would drop its link on the launch.
    if (ownWork && link !== undefined && !link.capabilities.includes(CAP_ASSISTANT)) {
      throw new ToolError("invalid", `${on}'s node is too old to run a bot.`, `Run fleetd update on ${on}; the bot's message waits until then.`);
    }
    const root = checkout?.workspace_root ?? project.workspaceRoot;
    const start = renderLeadStart(set, r, project.title, ownWork ? await assistantModels(tx, r) : models, state, memory.text, people, ownWork ? root : undefined);
    let prompt = start.first;
    const repos = await reposTold(tx, r, project, on);
    if (repos !== undefined) prompt = `${prompt.trimEnd()}\n\n${repos}`;
    if (waiting.text !== undefined) prompt = `${prompt.trimEnd()}\n\n${waiting.text}`;
    // A first turn can carry several pending intents. Neither a person nor an automation speaks for them all.
    let input = origin;
    if (waiting.drafts.length && (origin?.kind !== "order" || waiting.drafts.some((id) => id !== origin.workstreamId))) {
      if (origin?.kind === "order") input = { kind: "background", continuations: [origin.workstreamId], funding: [] };
      else if (origin && origin.kind !== "background") input = { kind: "unknown", ...(origin.kind === "unknown" && origin.continuations ? { continuations: origin.continuations } : {}) };
    }
    // With other work in it, a new bot's hello isn't one a person's message can take the place of.
    if (input?.kind === "background" && input.hello && waiting.text !== undefined) input = { kind: "background" };
    if (first !== undefined) prompt = `${prompt.trimEnd()}\n\n${first.trimEnd()}`;
    // The MCP servers the session starts with, kept with its row (`lead_mcp`): a connection changed after this reaches
    // its next turn (./fresh.ts `mcpChanged`). Read at its next turn instead, they'd be read after such a change and
    // seen as unchanged.
    // `asking`: its connections when its bot asks, read once for both: what its launch names, so its claude asks for
    // each one's tools whatever a settings file in its folder allows, is what its row says it started with.
    const asking = await leadAsks(tx, r);
    // Placement can choose a different machine from the one checked when the integration was saved.
    if (!manual && asking.some((s) => s.integration)) {
      throw new ToolError("invalid", `${on}'s node is too old for its lead to ask before a send.`, `Run fleetd update on ${on}, then start the lead again.`);
    }
    const mcp = { ...(await leadSet(tx, r, asking)), ...pin };
    // The checkout of an own-machine bot started on fleetd's computers is written first, so `seams.beforeLaunch` finds
    // the bot there when it brings its settings up to date.
    if (on === RUNNER_ID && r.machineId !== RUNNER_ID) {
      await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
        values (${r.machineId}, ${r.projectId}, ${RUNNER_ID}, '', ${r.projectId}, ${project.workspaceRoot}, ${clock.now()})
        on conflict (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name)
        do update set node_project_id = excluded.node_project_id, workspace_root = excluded.workspace_root, updated_ms = excluded.updated_ms`;
    }
    const group = ahead ? undefined : await (on === RUNNER_ID || link?.capabilities.includes(CAP_ROUTINE_JOINS) ? wireGroup : leadGroup)(tx, r, input, !moved?.length);
    const intents = new Set(waiting.included);
    for (const line of results ?? []) if (line.kind === "intent" && line.workstreamId) intents.add(line.workstreamId);
    const usageTags = ahead && await usageTagsEnabled(tx, r);
    return { input, group, intents: [...intents], drafts: waiting.drafts, project, existing, on, away, at, set, idleSince, manual, ownWork, leadProfile, person, account: offClaude(model) ? undefined : account, start: { ...start, first: prompt }, repos, personal: memory.personal, usageTags, pin, mcp, asking };
  });
  const { project, existing, on, away, at, set, idleSince, manual, ownWork, leadProfile, person, account, start, personal, usageTags, mcp, asking } = prepared;
  const launched = launchedOf(leadProfile);
  // Ensure the bot's workspace and node project registration exist on an own machine before launching: on its original
  // one only what was kept while it worked elsewhere.
  if (on !== RUNNER_ID && elsewhere === undefined) {
    await ensureOnOwnMachine(service, team, r, on);
    // Only now is it known where its repos are there.
    const { repos } = prepared;
    const told = repos && (await db.transaction(team, async (tx) => reposTold(tx, r, (await sources.project(tx, r)) ?? project, on)));
    if (repos !== undefined && told !== undefined) start.first = start.first.replace(repos, () => told);
  }
  // No transaction is open while the machine starts the session.
  const clientRequestId = change ? `fleetd-switch:${team}:${change.id}` : elsewhere?.clientRequestId ?? `fleetd-lead:${team}:${key(r)}:${sessionGeneration}:${clock.now()}`;
  let claim = wakeClaim;
  if (!ahead && !change && !elsewhere && prepared.input?.kind === "chat") {
    const input = prepared.input;
    const recovery = await db.transaction(team, async (tx) => {
      const source = await stranded.inputSource(tx, r, input);
      const notices = await stranded.pending(tx, r, clock.now(), source);
      if (!notices.length) return;
      const [lease] = await tx<{ holder: string }[]>`select holder from leases where name = ${`lead:${key(r)}`} and expires_at > now()`;
      if (!lease) return;
      const receipt = `start:${lease.holder}`;
      await stranded.offered(tx, notices, receipt);
      return { receipt, lines: notices.map((notice) => notice.text) };
    });
    if (recovery) {
      claim = recovery.receipt;
      start.first = [start.first, ...recovery.lines].join("\n");
    }
  }
  const cut = results?.map(cutOffSeq).find((seq) => seq !== undefined);
  const beforeDispatch = cut === undefined ? undefined : () => db.transaction(team, async (tx) => {
    await eventsFirst(tx);
    const [current] = await tx`select 1 from lead_carried where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and cut_seq = ${cut} and wake_seq is null`;
    if (!current || await waitingForReply(tx, r)) throw new Superseded();
  });
  let threadId: string;
  const attempt = launching.getStore();
  try {
    await beforeDispatch?.();
    threadId = await starts.launch(
      service,
      team,
      on,
      {
        projectId: r.projectId,
        prompt: start.first,
        ...(prepared.group ? { leadGroup: prepared.group } : {}),
        systemPrompt: start.system,
        profile: leadProfile.name,
        runtimeMode: manual || ownWork ? "approval-required" : "full-access",
        title: [...`fleetd lead: ${project.title}`].slice(0, 80).join(""),
        // The node's launch is idempotent on the id, so the id names this launch. The session's id derives from it and
        // the machine's, which another team may name the same: the team keeps two teams' leads apart.
        clientRequestId,
        ...(ahead ? { ahead: true, usageTags } : {}),
        ...(change ? { switchProfile: leadProfile } : {}),
        ...(elsewhere?.restore ? { restore: true } : {}),
        ...(account === undefined ? {} : { claudeAccount: account }),
        ...(person ? { payer: person } : {}),
        ...(asking.length ? { asking } : {}),
      },
      ownWork ? "assistant" : "lead",
      r,
      attempt ? async () => {
        await beforeDispatch?.();
        const drafts = [...prepared.drafts, ...prepared.intents];
        if (drafts.length) await db.transaction(team, async (tx) => {
          await eventsFirst(tx);
          const [stopped] = await tx`select 1 from workstreams where 'W' || n = any(${tx.array(drafts, "text")})
            and (state = 'stopped' or draft_owner like 'stop:%' or ${stoppedDraft(tx)}) limit 1`;
          if (stopped) throw new ToolError("failed", "An order in the lead's first message was stopped before launch.");
        });
        attempt.dispatched = true;
      } : beforeDispatch,
    );
  } catch (error) {
    if (claim) await db.transaction(team, (tx) => stranded.undelivered(tx, claim));
    if (on === RUNNER_ID && r.machineId !== RUNNER_ID) {
      await db
        .transaction(team, (tx) =>
          tx`delete from project_checkouts where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId}
            and run_machine_id = ${RUNNER_ID} and repo_name = ''
            and not exists (select 1 from leads where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_machine = ${RUNNER_ID})`,
        )
        .catch(() => {});
    }
    throw error;
  }
  if (change?.confirm) {
    const recap = await change.confirm(threadId);
    if (!recap) throw new Superseded();
    change.carried = recap.carried;
    change.later = recap.later;
    change.resume = recap.resume || recap.carried.length > 0;
    start.first = `${start.first.trimEnd()}\n\n${recap.text.trimEnd()}`;
  }
  const hostedGoogle = change && on === RUNNER_ID && leadProfile.model && companyOf(leadProfile.model) === "google";
  if (change && hostedGoogle && await db.transaction(team, (tx) => stagedFolderChanged(tx, r, change, threadId))) {
    await endAhead(service, team, { ...change.old, threadId, runsOn: on });
    throw new Superseded();
  }
  let ownTurnMoved = false;
  const lead = await db.transaction(team, async (tx) => {
    // A pick and a publication both take the event counter. Re-read the desired profile after any concurrent
    // save committed, then fence a worker returning after its lease expired, including a retry of the same request.
    // A concurrent wake also takes lead_wakes before locking the lead.
    if (cut !== undefined) await tx`select cursor from lead_follow for update`;
    if (!existing) await afterFirstLaunch(tx, r);
    if (change && !change.recovery) await lockWakes(tx, r);
    await idleSent(tx, r, idleSince);
    await eventsFirst(tx);
    const current = await leadGet(tx, r, "update");
    if (current?.threadId !== existing?.threadId || current?.sessionGeneration !== existing?.sessionGeneration) throw new Superseded();
    const selected = await launchProfile(tx, service, r, served, !change);
    const wanted = launchedOf(selected);
    if (change) {
      const [ours] = await tx`select 1 from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and switch_id = ${change.id} and switch_target = ${launched}`;
      if (!ours || (change.recovery ? wanted !== change.recovery : wanted !== launched && !switchBlocker(on, (await machineLink(tx, on))?.capabilities, selected.model))) throw new Superseded();
      if (hostedGoogle) {
        await opensWith(tx, threadId, start.first);
      }
    }
    // The session's rows sent together, in this order on the connection: the last session's profile read before its
    // row is replaced (a new model is said in the chat in one quiet line, a fresh session on the same one is not). Its
    // line and its event after them, as every writer of a row and an event takes them (src/events.ts `eventsFirst`).
    const [textSha, [was]] = await together(
      prompts(tx).pin(set, "lead", r, threadId, at, whole(start), personal && {
        personId: personal.personId, section: personal.section, offset: start.system.length - personal.trailing - personal.section.length,
      }),
      tx<{ profile_launched: string | null; switch_due: string; capacity_switch: CapacitySwitch | null }[]>`select profile_launched, switch_due, capacity_switch from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`.execute(),
      // A new session's row clears what the last one kept of its profile and its switch.
      tx`
        insert into leads (machine_id, project_id, thread_id, started_at, last_wake_at, session_generation, profile, profile_launched, switch_due, thread_machine)
        values (${r.machineId}, ${r.projectId}, ${threadId}, ${at}, null, ${sessionGeneration}, ${leadProfile.name}, ${launched}, 0, ${away ?? null})
        on conflict (team_id, machine_id, project_id) do update set thread_id = excluded.thread_id, started_at = excluded.started_at,
          last_wake_at = null, linked_dispatch = null, session_generation = excluded.session_generation, profile = excluded.profile,
          profile_launched = excluded.profile_launched, switch_due = 0, switch_id = null, switch_candidate = null, switch_candidate_ms = null, switch_folder_heads = null, switch_recovery = null,
          capacity_switch = case when leads.capacity_switch #>> '{profile,name}' = excluded.profile then leads.capacity_switch end,
          switch_target = ${change?.recovery ?? null}, switch_error = ${change?.recovery ? `Google didn't confirm the selection. Restored ${leadProfile.model}. Check the account and select the model again.` : null}, switch_resume = false,
          model_handoff = ${change ? leadProfile.model! : null}, model_rejected = false, thread_machine = excluded.thread_machine`.execute(),
      tx`
        insert into lead_mcp (machine_id, project_id, thread_id, data) values (${r.machineId}, ${r.projectId}, ${threadId}, ${mcp}::jsonb)
        on conflict (team_id, machine_id, project_id) do update set thread_id = excluded.thread_id, data = excluded.data`.execute(),
    );
    // The messages the first prompt carries entered the launch's run, whoever it speaks for (order drafts with them
    // make it no one person's): ./mirror.ts counts them in its turn. An ask it carries names its message the same way.
    const entered = origin?.kind === "chat" ? origin.messageIds.filter((id) => !origin.carried?.includes(id)) : undefined;
    if (!ahead) {
      const run = uuidFrom(`run\n${on}\n${clientRequestId}`);
      const thread = { machineId: on, threadId };
      await bindRun(tx, r, thread, run, prepared.input ?? { kind: "background" }, entered, asked ?? (origin?.kind === "unknown" ? origin.asked : undefined), cut, elsewhere ? undefined : prepared.intents);
      if (attempt && current && !elsewhere) await settleParked(tx, r, attempt.holder, threadOf(current), {
        target: thread, run, drafts: prepared.drafts, intents: prepared.intents,
      });
      await linkedAccepted(tx, thread, run);
      if (entered?.length && !elsewhere) await tx`update chat_messages set held = 0
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 1
          and data ->> 'messageId' = any(${tx.array(entered, "text")})`;
      if (cut !== undefined) {
        const [published] = await tx`update lead_carried set wake_seq = (select value from counters where name = 'events')
          where machine_id = ${r.machineId} and project_id = ${r.projectId} and cut_seq = ${cut} and wake_seq is null returning 1`;
        if (!published) throw new Superseded();
      }
      if (results) await resultSent(tx, r, thread, run, results);
      if (moved?.length) await tx`update chat_messages set delivery_run_id = ${run}
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and delivery_run_id = any(${tx.array([...moved], "text")})`;
      for (const from of moved ?? []) await resultMoved(tx, r, from, run);
      if (claim) await stranded.transfer(tx, claim, run);
    }
    if (change) {
      // Init can win the race with publication. Reconcile its persisted receipt here too, before releasing work.
      const actual = (await tracked(tx, { machineId: on, threadId }))?.leadModel;
      if (actual && actual !== leadProfile.model) await checkReceipts(tx, clock, on, new Map([[threadId, actual]]));
    }
    const displaced = current && threadOf(current);
    if (!change && displaced && displaced.machineId !== RUNNER_ID && displaced.machineId !== on) {
      await moveWrites(tx, clock, r, displaced, { machineId: on, threadId }, elsewhere?.removed);
    }
    const retiring = change?.old ?? (!elsewhere && Number(was?.switch_due) === 2 ? current : undefined);
    if (retiring) {
      const old = threadOf(retiring);
      await retireStartRetries(tx, clock, old);
      if (change) await retireStoppedWakes(tx, service, old);
      // Chat and wake writers take FOR SHARE on the lead. Every write is either here or already on the new thread.
      const moved = await tx<{ client_request_id: string }[]>`with moved as (
          update queued_writes set machine_id = ${on}, thread_id = ${threadId}, sending_ms = null, sent_ms = null, expires_ms = greatest(expires_ms, ${clock.now() + 60_000})
          where machine_id = ${old.machineId} and thread_id = ${old.threadId} and (sent_ms is null or (${!!change} and draft_id is null)) returning write_id, client_request_id
        ) select client_request_id from moved order by write_id`;
      const next = { machineId: on, threadId };
      // A Claude source has no per-run receipt. On Codex every moved human input must wait for its own
      // Seen or completion, not the first RunStarted on the new thread.
      const codex = companyOf(leadProfile.model ?? "") === "openai";
      // A person's own turn (./own_turn.ts) stays theirs alone: the start text and what is carried go in before it.
      const own = moved[0]?.client_request_id.startsWith(ownRequestId("")) === true;
      let separate = !moved.length || own;
      // A moved chat's receipt belongs to its new run. Carried messages instead go in with the first
      // actual send: a launch ahead has no run, so binding them to launch.runId would strand their receipts.
      for (const { client_request_id: request } of moved) {
        const previousRun = sendRunId(old, request);
        const [bound] = await tx<{ origin: Origin }[]>`select input::jsonb as origin from lead_run_inputs
          where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_machine = ${old.machineId}
            and thread_id = ${old.threadId} and run_id = ${previousRun}`;
        // Rebind the verified sender, not the chat label. Never lend that authority to replayed requests
        // or order drafts that share the first actual send of this ahead session.
        const first = change && request === moved[0]?.client_request_id;
        if (first && !own && change.carried.length) {
          const carried = await payer(tx, r, { kind: "unknown", asked: change.carried });
          separate = bound?.origin.kind !== "chat" || !carried || carried !== await payer(tx, r, bound.origin);
        }
        const mixed = first && !separate && (change.carried.length > 0 || prepared.input !== undefined);
        const input: Origin = !mixed && bound ? bound.origin : { kind: "unknown", ...(bound?.origin.kind === "chat" ? { sent: bound.origin.messageIds } : {}) };
        await bindSend(tx, r, next, request, input, mixed ? change.carried : input.kind === "unknown" ? input.asked : undefined);
        await resultMoved(tx, r, previousRun, sendRunId(next, request));
        if (!request.startsWith(chatRequestId(""))) continue;
        await tx`update chat_messages set delivery_run_id = ${sendRunId(next, request)}
          where machine_id = ${r.machineId} and project_id = ${r.projectId}
            and (delivery_run_id = ${previousRun} or (${codex} and delivery_run_id is null and held = 0
              and data ->> 'author' = 'human' and data ->> 'delivery' = 'queued'
              and data ->> 'messageId' = ${request.slice(chatRequestId("").length)}))`;
      }
      if (change?.carried.length) {
        const firstRun = sendRunId(next, separate ? `fleetd-switch:${change.id}` : moved[0]!.client_request_id);
        await tx`update chat_messages set delivery_run_id = ${firstRun} where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and held = 0 and (delivery_run_id is not null or (${codex} and data ->> 'author' = 'human')) and data ->> 'delivery' = 'queued'
          and data ->> 'messageId' in (select jsonb_array_elements_text(${change.carried}::jsonb))`;
        // The new session's first turn answers a carried message: the old lead's reminder for it, still queued, waits
        // for that turn's end (./unanswered.ts `stillUnanswered` drops it), which asks once if it's still quiet.
        await tx`update lead_unanswered set seq = -abs(seq) where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and message_id in (select jsonb_array_elements_text(${change.carried}::jsonb))`;
      }
      if (moved.length) await machineBack(tx, on);
      if (change && separate && (change.resume || own)) {
        const continuation = `fleetd-switch:${change.id}`;
        await ports(service).turns.send({ tx, team, service }, next, "Continue the interrupted turn from the state above.", continuation);
        await bindSend(tx, r, next, continuation, { kind: "unknown" }, change.carried);
      }
    }
    // A lead replaced any other way (a quiet fresh session, a restart) leaves its queue; a person's own turn follows it.
    // One the old session had taken and not finished (`runsNow`) follows too, and stops there (below).
    if (displaced && !retiring && !elsewhere) ownTurnMoved = await ownAgain(tx, clock, r, displaced, await runsNow(tx, displaced));
    if (displaced) await ownFollows(tx, clock, r, displaced, { machineId: on, threadId });
    await replayLater({ tx, team, service }, r, { machineId: on, threadId }, change?.later ?? (origin && "later" in origin ? origin.later : undefined));
    if (change && !change.recovery && wanted === launched) await resumeSwitchedMessages({ tx, team, service, clock }, r);
    // Even the very first launch can race a pick saved before there was a leads row to mark.
    if (wanted !== launched && !change?.recovery) await switchModel(tx, service, r, served);
    // Queue vault/MCP reconciliation for a lead running away from its bot's home machine so any concurrent pass that
    // skipped `beforeLaunch` catches up right after `leads.thread_machine` commits.
    if (away !== undefined) await reconcileSoon(tx, [on]);
    if (on !== RUNNER_ID && r.machineId !== RUNNER_ID) {
      const removed = await tx`delete from project_checkouts where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId}
        and run_machine_id = ${RUNNER_ID} and repo_name = '' returning 1`;
      if (removed.length > 0) await reconcileSoon(tx, [RUNNER_ID]);
    }
    // When a fresh restart moved an existing lead off an offline/removed own machine, record the displaced thread as an
    // orphan (stopped on reconnect) and log the move in Activity.
    if (elsewhere === undefined && existing !== undefined && threadOf(existing).machineId !== on) {
      const prev = threadOf(existing).machineId;
      if (prev !== RUNNER_ID && (await machine(tx, prev)) !== undefined) {
        await tx`insert into lead_orphans (machine_id, thread_id, bot_machine_id, bot_project_id, created_ms)
          values (${prev}, ${existing.threadId}, ${r.machineId}, ${r.projectId}, ${clock.now()})
          on conflict (team_id, machine_id, thread_id) do nothing`;
      }
      await recordActivity(tx, clock, r, { kind: "lead", label: "Lead moved to another computer" });
    }
    if (change && was?.capacity_switch?.thread === change.old.threadId && launchedOf(was.capacity_switch.profile) === launched) {
      await recordActivity(tx, clock, r, { kind: "lead", label: was.capacity_switch.line });
    } else if (!change && was?.profile_launched != null && sessionSettings(was.profile_launched) !== sessionSettings(launched)) {
      const said = runsOnLabel({ model: leadProfile.model, effort: leadProfile.effort, fast: leadProfile.fast, ultrafast: leadProfile.ultrafast });
      await recordActivity(tx, clock, r, { kind: "lead", label: `Lead restarted on ${said}`, text: `The lead restarted on ${said}.` });
    }
    await append(tx, clock, {
      at,
      type: "lead.started",
      machineId: r.machineId,
      projectId: r.projectId,
      threadId,
      summary: `Lead of ${project.title} started (session ${sessionGeneration}${ahead ? ", ahead of its first message" : ""})`,
      // An ahead start's shape: its bot's first message starts it fresh if that changes before its first turn.
      data: { sessionGeneration, profile: leadProfile.name, promptRef: set.get(startPrompt(ownWork)).ref, textSha, ...(ahead ? { ahead: true, shape: shapeOf(r, project, ownWork, usageTags, prepared.pin) } : {}) },
    });
    if (cut !== undefined) await followEarlyEnd({ tx, team, service, clock }, on, threadId, cut);
    return (await leadOf(tx, service, r)) as Lead;
  }).catch(async (error: unknown) => {
    if (error instanceof Superseded && cut !== undefined) {
      const live = await db.transaction(team, (tx) => leadGet(tx, r));
      if (live?.threadId !== threadId) await starts.interrupt(service, team, { machineId: on, threadId });
    }
    if (error instanceof Superseded && change) {
      const live = await db.transaction(team, (tx) => leadGet(tx, r));
      if (live?.threadId !== threadId) await endAhead(service, team, { ...change.old, threadId, runsOn: on });
    }
    throw error;
  });
  if (ownTurnMoved && existing) {
    void starts.interrupt(service, team, threadOf(existing)).catch((error: unknown) => console.info(`leads: the replaced session of ${key(r)} was not stopped: ${failure(error)}`));
  }
  return lead;
}

/**
 * How the start of a lead with no row opens, before `first`. One that spoke in the chat before, or has a turn on record
 * (kept with its row, in one transaction), lost its row with its computer, removed with no copy of its conversation and
 * nothing waiting (../machines/remove.ts): it is told so and reads the recent chat, as one moved without a copy does
 * (./failover.ts). `origin`'s messages stay in `first` alone.
 * One that last ran on fleetd's computers didn't lose its row to a removal.
 */
async function startsAgain(tx: Tx, r: ProjectRef, first?: string, origin?: Origin): Promise<{ first?: string; origin?: Origin }> {
  const [removed] = await tx`select 1 from (select 1) one
    left join (select thread_machine from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId} order by recorded_at desc limit 1) last on true
    where last.thread_machine is distinct from ${RUNNER_ID}
      and (exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'lead')
        or last.thread_machine is not null)`;
  if (!removed) return { first, origin };
  const chat = await recentChat(tx, r, new Set([...(origin?.kind === "chat" ? origin.messageIds : []), ...(await leftOut(tx, r))]), origin);
  return { first: [await uncopiedLine(tx, r), chat.tail, first?.trim()].filter(Boolean).join("\n\n"), origin: chat.origin };
}

/** The project's lead launched `elsewhere` (fleetd's computers, or its machine again) as a new session, `first` ending
 * its first message: for a caller holding the lease (./failover.ts, ./back.ts). */
export async function launchElsewhere(service: Service, team: string, r: ProjectRef, sessionGeneration: number, first: string, elsewhere: Elsewhere, origin?: Origin, moved?: readonly string[]): Promise<Lead> {
  return await launch(service, team, r, sessionGeneration, first, false, elsewhere, origin, undefined, undefined, undefined, moved);
}

/** A fresh session of the project's lead, with `first` ending its first message: for a caller holding the lease. */
export async function relaunch(service: Service, team: string, r: ProjectRef, sessionGeneration: number, first: string | undefined, origin?: Origin, asked?: readonly string[], claim?: string, results?: ResultLines): Promise<Lead> {
  return await launch(service, team, r, sessionGeneration, first, false, undefined, origin, undefined, asked, claim, undefined, results);
}

/** Launches the project's lead, or returns the one it already has; with `launched`, whether this call started it. */
async function startWith(service: Service, team: string, r: ProjectRef, first?: string, origin?: Origin): Promise<{ lead: Lead; launched: boolean }> {
  return await locked<{ lead: Lead; launched: boolean }, [ToolError | undefined, Lead | undefined]>(
    service,
    team,
    r,
    async ([refused, existing]) => {
      if (refused) throw refused;
      if (existing) return { lead: existing, launched: false };
      const again = await service.db.transaction(team, (tx) => startsAgain(tx, r, first, origin));
      return { lead: await launch(service, team, r, 0, again.first, false, undefined, again.origin), launched: true };
    },
    // Read as the lease is taken.
    (tx) => together(refusal(tx, service, r), leadOf(tx, service, r)),
  );
}

/**
 * Launches the project's lead, or returns the one it already has. One started ahead that hasn't run a turn starts for
 * real, as a lead launched now does: its first turn reads its start.
 */
export async function start(service: Service, team: string, r: ProjectRef): Promise<Lead> {
  const { lead, launched } = await startWith(service, team, r);
  if (launched) return lead;
  return await locked(service, team, r, async () => {
    const now = await service.db.transaction(team, async (tx) => {
      const stored = await leadGet(tx, r);
      return { stored, ahead: stored !== undefined && (await aheadUnrun(tx, stored)) !== undefined, lead: await leadOf(tx, service, r) };
    });
    if (!now.ahead || !now.stored) return now.lead ?? lead;
    console.info(`leads: ${team}: the lead of ${key(r)} started ahead starts again for lead_start, before its first turn`);
    const started = await launch(service, team, r, now.stored.sessionGeneration + 1);
    void endAhead(service, team, now.stored);
    return started;
  });
}

/**
 * Starts a new bot's lead with no turn, so its first message finds it ready: its computer comes up and claude waits,
 * and the start text this launch builds goes in with that message (the machine keeps it). Only on a machine that takes
 * it (CAP_LAUNCH_AHEAD), for a bot that may start and has no lead, on a team whose fleetd computers aren't held.
 * Never throws and says nothing in the chat: one that can't start is logged, and the first
 * message starts the lead as it would have. What the bot's creation calls once its transaction committed.
 */
export async function startAhead(service: Service, team: string, r: ProjectRef, forDraft = false): Promise<void> {
  try {
    await locked(service, team, r, async () => {
      const go = await service.db.transaction(team, async (tx) => {
        if ((await refusal(tx, service, r)) !== undefined || (await leadGet(tx, r)) !== undefined) return false;
        if (forDraft && (!(await needsDraftLead(tx, r)) || (await tx`select 1 from chat_messages
          where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 1 limit 1`).length)) return false;
        const on = await pickForNewLead(tx, service.clock.now(), r);
        // Never add extra ahead starts on fleetd's computers for bots keyed elsewhere.
        if (!forDraft && on === RUNNER_ID && r.machineId !== RUNNER_ID) return false;
        if ((await machineLink(tx, on))?.capabilities.includes(CAP_LAUNCH_AHEAD) !== true) return false;
        return !((await providedOn(tx)) && (await heldAt(tx, service.clock.now())) !== undefined);
      });
      if (!go) return;
      const { first } = await service.db.transaction(team, (tx) => startsAgain(tx, r));
      await launch(service, team, r, 0, first, true);
    });
  } catch (error) {
    console.info(`leads: the lead of ${key(r)} was not started ahead; its first message starts it: ${failure(error)}`);
  }
}

/**
 * A fresh lead thread from the current digest; bumps `sessionGeneration`. The old thread stays on the node. Its first
 * turn reads the chat it carries on and the started-again line (./fresh.ts `startedAgainText`), as the hub's does: a
 * start with the state alone leaves a lead with nothing to answer, risking a fabricated message from the person.
 */
export async function restart(service: Service, team: string, r: ProjectRef): Promise<Lead> {
  return await locked(service, team, r, async () => {
    const plan = await service.db.transaction(team, async (tx) => {
      const existing = await leadGet(tx, r);
      if (existing) await adoptDrafts(tx, service, r, "launch");
      return existing && { existing, first: await startedAgainText(tx, r) };
    });
    if (!plan) throw new ToolError("not_found", `Bot ${r.projectId} on ${r.machineId} has no lead to restart.`, "Call lead_start first.");
    const lead = await launch(service, team, r, plan.existing.sessionGeneration + 1, plan.first.text, false, undefined, plan.first.origin);
    void endReplaced(service, team, plan.existing);
    return lead;
  });
}

/**
 * Starts the project's lead for its waiting orders; `first`, the chat message that starts it, ends its first message.
 * Never throws: every refusal is `held`, with its message. What orders, chat and automations call, with no
 * transaction of theirs open (a launch waits on the machine).
 */
export async function autoStart(service: Service, team: string, r: ProjectRef, first?: string, noLeadRead = false, origin?: Origin): Promise<AutoStart> {
  try {
    // A lead that runs is answered before the lease, as the hub answers before its lock; `noLeadRead`: the caller read
    // the project's lead a moment ago and it had none, so the look is the one under the lease alone.
    const running = noLeadRead ? undefined : await service.db.transaction(team, async (tx) => {
      const [refused, lead] = await together(refusal(tx, service, r), leadOf(tx, service, r));
      if (refused) throw refused;
      return lead;
    });
    if (running) return { kind: "running", lead: running };
    const out = await startWith(service, team, r, first, origin);
    return out.launched ? { kind: "started", lead: out.lead } : { kind: "running", lead: out.lead };
  } catch (error) {
    return heldBy(error instanceof ToolError ? error : new ToolError("failed", error instanceof Error ? error.message : String(error)));
  }
}

/** `lead_start`: waits on the machine, so it holds no transaction. */
export const leadStart = outside<"lead_start">(async ({ caller, team, service }, input: LeadStartInput): Promise<LeadStartOutput> => {
  const restarting = input.fresh === true;
  requireRole(caller, "operate", input.machineId);
  const r = { machineId: input.machineId, projectId: input.projectId };
  const lead = restarting ? await restart(service, team, r) : await start(service, team, r);
  const next = restarting
    ? `Fresh lead thread ${lead.threadId} (session ${lead.sessionGeneration}) started from the current digest; the old thread stays on the node as history.`
    : `Lead thread ${lead.threadId} is ${lead.state}. Write to it with chat_send; watch it with project_get or events_wait (lead.woken, request.opened).`;
  return { ...lead, next };
});

