// One lead per project: a thread on the project's machine, started with the lead
// prompt plus the digest. A project with no repo's lead does its own work, from `assistant.start` in the assistant
// role; no lead starts while its project is archived. `leads(hub)` is the area other areas read: `get` (a Lead with
// its state off its thread), `list`, and `leadProfile`.
import { AI_SETTINGS } from "../../shared/settings_path.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import type { ChatMessage, HubEvent, Lead, MachineId, Profile, ProjectRef, ProjectSummary, ThreadRef, UsageParked, Workstream } from "../../shared/contracts.ts";
import { shortName, speedFlags, speedOf } from "../../shared/ai_models.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_TURN_ACCOUNT, CAP_CONFIRM_START, CAP_LAUNCH_AHEAD, CAP_MODEL_TURN_ACCOUNT, CAP_ROUTINE_JOINS } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { answering, turnDismissed } from "../chat/answers.ts";
import { mirror, movedChatPrompt, sendHeld } from "../chat/flow.ts";
import { writeQueue } from "../queue/index.ts";
import { chat } from "../chat/index.ts";
import type { FollowUp } from "../checklist/follow_up.ts";
import { brokenConnectionWake, forLead } from "../chat/lead_text.ts";
import { forLead as accountForLead, leadMoved, type Whose } from "../claude_accounts/index.ts";
import { ExecutorError, executors, uuidFrom } from "../executor/index.ts";
import { forLaunch, leadMoved as modelLeadMoved, providerOf } from "../model_accounts/index.ts";
import { launchRunId } from "../executor/launch_call.ts";
import { latestRun, missingRuntime, sendRunId, threadModel, threadOffClaude } from "../executor/sessions.ts";
import * as attachments from "../intake/attachments.ts";
import { link } from "../link/server.ts";
import { rolesOn } from "../machine_roles/places.ts";
import { Memory, youForLead } from "../memory/index.ts";
import { calledIn, connectedSplit, type LeadMcpSet, mcpServers, newSince, sameSet } from "../mcp_servers/index.ts";
import { leadPeople, writer as writerName } from "../people/store.ts";
import { agentsPin, assistantModels, leadModels, leadProfileOf, noModelOn, picks } from "../projects/picks.ts";
import { giveRules } from "../projects/setups.ts";
import { cachedServed, refreshServed } from "../projects/served.ts";
import { profiles, runsOnLabel, type Chosen } from "../projects/profiles.ts";
import { prompts } from "../prompts/store.ts";
import { runActive } from "../../shared/sessions.ts";
import { gitTools } from "../../shared/git_agent.ts";
import * as repos from "../repos/store.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { alternative, switchLine, usable } from "../usage/alternative.ts";
import { usage } from "../usage/wire.ts";
import { leadLogin } from "./usage.ts";
import { archivedNote, LeadWakes, triggerLines } from "./lead_wakes.ts";
import { redTaken } from "../train/main_red.ts";
import { bindInput, leadGroup, type LeadInput, recoveryQuestions, sentInput, wireGroup } from "./inputs.ts";
import { byAsker, orderPayer, samePayer, turnPayer } from "./payer.ts";
import { leadState } from "./lead_state.ts";
import { claimRecovery, eligibleRecovery } from "./stalled.ts";
import { LEAD_MOVED_ACTIVITY, leadMovedPrompt, withMoved } from "./moved.ts";
import { CONNECT_MODEL, eligibleLeadMachines, LEAD_MOVE_AFTER_MS, type LeadMachine, leadBlocker, NO_MODEL_ON, placeLead } from "./placement.ts";
import { leadWiring } from "./ports.ts";
import { renderLeadStart, reposBlock, startPrompt, whole } from "./prompt.ts";
import { ownAgain, ownFollows, ownWaiting } from "./own_turn.ts";
import { recap, startedAgain, unanswered } from "./recap.ts";
import { LeadRecords, type StoredLead, threadMachineOf, threadOf } from "./records.ts";
import { drainQueuedChatWrites, prepareBotOnMachine, restoreLeadTranscript, transcriptRestored, uncloneable } from "./sync.ts";
import { ofChat, ofPerson, stamp } from "./zone.ts";

export { leadState } from "./lead_state.ts";
export { STARTED_AGAIN, STARTED_AGAIN_UNANSWERED } from "./recap.ts";

/** What the usage area says of a parked lead thread; set by that area once it is ported. */
export type ParkedOf = (thread: { machineId: string; threadId: string }) => UsageParked | undefined;

/** What an order for a project without a lead did about the lead: it had one, this call started it, or it waits. */
/** `held` carries why, as the error and its message (the automations area reads `message`). */
export type AutoStart = { kind: "running"; lead: Lead } | { kind: "started"; lead: Lead } | { kind: "held"; error: ToolError; message: string };

const heldBy = (error: ToolError): AutoStart => ({ kind: "held", error, message: error.message });

/** A lead idle this long has lost its prompt cache (1 hour for leads). */
export const LEAD_FRESH_AFTER_MS = 3_600_000;
/** The chat rows a fresh lead session's recap reads (recap.ts bounds what it keeps). */
export const RECENT_CHAT_ROWS = 200;
/**
 * How long a person's Restart lead waits for the turn it stopped to end and the chat to follow that end (its closing
 * reply stamped, its working state cleared) before the new session takes over: past it, the new session starts anyway.
 */
const SETTLE_MS = 10_000;

/** How long a machine a lead couldn't move to is left out before that move is tried again: doubled per failure. */
const MOVE_RETRY_MS = 30_000;
const MOVE_RETRY_MAX_MS = 15 * 60_000;

/** Moves of `r`'s lead to `to` that failed since one worked: `to` takes that lead again from `untilMs`. */
type FailedMove = { r: ProjectRef; from: MachineId; to: MachineId; failures: number; untilMs: number; why: string };

/** Why a bot waits though another machine is online, what ends the wait, and what the machine that failed answered. */
export type Stuck = { why: string; until: string; detail?: string };

const threadKey = (t: ThreadRef) => `${t.machineId}/${t.threadId}`;
const projectKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

type FirstMessage = string | ((machine: MachineId) => Promise<string>);

class UsageRefusal extends ToolError {
  constructor(readonly machine: MachineId, what: string, paused: string) {
    super(
      "invalid",
      `The lead was not ${what}: ${paused}.`,
      "It goes on by itself at the reset. Once the login has capacity, the human can press Resume at the end of the \"Blocked: …\" line above the message box in the paused bot's chat.",
    );
  }
}

export class Leads {
  readonly records: LeadRecords;
  readonly wakes: LeadWakes;
  /** The usage area's hook (Rust `LeadHooks::parked_of`): none until it sets one. */
  parkedOf: ParkedOf = (thread) => leadWiring(this.hub).hooks.parkedOf?.(thread);
  /** Serializes start and restart, so two concurrent calls for one project launch one thread. */
  private readonly locks = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, { message: string; usageMachine: MachineId | undefined }>();
  /** What the session a switch replaces was waiting on in the background, by project, until the switch goes through. */
  private readonly waited = new Map<string, { waits: boolean; watching: string }>();
  /** The old sessions a switch told to stop, by thread, until they did. */
  private readonly halting = new Map<string, Promise<void>>();
  private readonly startingHeld = new Map<string, Promise<void>>();
  /** Set once this process marked the leads for its own restart: the switches are the next hub process's to make. */
  private restarting = false;
  /** SETTLE_MS, which a test shortens. */
  settleMs = SETTLE_MS;
  /** How long a lead's machine must be offline before the lead moves elsewhere (default 2 min; tests shorten). */
  moveAfterMs = LEAD_MOVE_AFTER_MS;
  /** When each currently offline machine went offline, in hub-clock ms. */
  private readonly offlineSince = new Map<MachineId, number>();
  /** The moves that failed, by bot and machine. In memory: a restarted hub tries each again. */
  private readonly failedMoves = new Map<string, FailedMove>();
  /** A restart waiting for a stopped turn's end to be followed, by thread (`runEnded`). */
  private readonly ending = new Map<string, () => void>();
  /** Projects whose next restart starts its lead with no turn: it waits for the person's next message. */
  private readonly waitsForMessage = new Set<string>();
  /** Whether each lead session a restart started began with no turn, by its thread (`startedQuiet`). */
  private readonly quietStarts = new Map<string, boolean>();

  constructor(private readonly hub: Hub) {
    this.records = new LeadRecords(hub.db);
    this.wakes = new LeadWakes(hub);
    this.wakes.freshIfDue = async (r, first, input, follow) => (await this.freshIfDue(r, first, input, follow)) !== undefined;
  }

  private async locked<T>(r: ProjectRef, f: () => Promise<T>): Promise<T> {
    const key = projectKey(r);
    const before = this.locks.get(key);
    let done!: () => void;
    const lock = new Promise<void>((resolve) => (done = resolve));
    this.locks.set(key, lock);
    await before;
    try {
      return await f();
    } finally {
      done();
      if (this.locks.get(key) === lock) this.locks.delete(key);
    }
  }

  /** The project's lead with its state, or undefined when it has none. */
  get(r: ProjectRef): Lead | undefined {
    const lead = this.records.leadGet(r);
    return lead ? this.withState(lead) : undefined;
  }

  /** Every project's lead, by machine and project. */
  list(): Lead[] {
    const stored = this.records.leadsList();
    if (stored.length === 0) return [];
    const hubStore = store(this.hub);
    const existing = hubStore.existingProjects();
    const threads = hubStore.threadsGetMany(stored.map((l) => threadOf(l)));
    return stored.map((l) => {
      const ref = threadOf(l);
      const thread = threads.get(`${ref.machineId}\u0000${ref.threadId}`)?.thread ?? null;
      const exists = existing.has(`${l.projectRef.machineId}\u0000${l.projectRef.projectId}`);
      return this.withState(l, { thread, exists });
    });
  }

  /** Workspace machines as deterministic lead placement sees them (own machines that take agents). */
  machines(): LeadMachine[] {
    const isOnline = leadWiring(this.hub).ports.isOnline;
    return store(this.hub)
      .machinesList()
      .map((m) => {
        const roles = rolesOn(this.hub.db.conn, m.machineId);
        return {
          machineId: m.machineId,
          online: isOnline ? isOnline(m.machineId) : m.status !== "offline",
          agents: roles.agents && m.agentsMac !== true,
          ready: m.status !== "degraded",
          ...(m.status === "degraded" && m.degradedCause === "claude_login" ? { needsModel: true } : {}),
        };
      });
  }

  /** Where `r`'s lead currently runs, or the deterministic machine it would be placed on; undefined if none is online. */
  runMachineOf(r: ProjectRef): MachineId | undefined {
    const existing = this.records.leadGet(r);
    if (existing) return threadMachineOf(existing);
    const { list } = this.placementFor(r);
    return list.length === 0 ? r.machineId : eligibleLeadMachines(list)[0]?.machineId;
  }

  /** Records when `machineId` went offline so failover waits `moveAfterMs` before moving its leads. */
  noteMachineOffline(machineId: MachineId, atMs = nowMs(this.hub.clock)): void {
    if (!this.offlineSince.has(machineId)) this.offlineSince.set(machineId, atMs);
  }

  /** Clears the offline timestamp when `machineId` reconnects, and what failed on it: a move there is tried again. */
  noteMachineOnline(machineId: MachineId): void {
    this.offlineSince.delete(machineId);
    for (const [key, f] of this.failedMoves) if (f.to === machineId || f.from === machineId) this.failedMoves.delete(key);
  }

  private moveFailed(r: ProjectRef, from: MachineId, to: MachineId, error: unknown): void {
    const key = `${projectKey(r)}\0${to}`;
    const failures = (this.failedMoves.get(key)?.failures ?? 0) + 1;
    const pause = Math.min(MOVE_RETRY_MS * 2 ** (failures - 1), MOVE_RETRY_MAX_MS);
    this.failedMoves.delete(key);
    this.failedMoves.set(key, { r, from, to, failures, untilMs: nowMs(this.hub.clock) + pause, why: moveFailure(error) });
  }

  private movesOf(r: ProjectRef): FailedMove[] {
    return [...this.failedMoves.values()].filter((f) => projectKey(f.r) === projectKey(r));
  }

  /**
   * Why `r`'s lead waits for its machine though another is online: its code is only there, or moving it failed. Undefined
   * while a machine can take it, and when no other is online, which is said as that.
   */
  stuck(r: ProjectRef, all = this.machines()): Stuck | undefined {
    const lead = this.records.leadGet(r);
    const at = lead ? threadMachineOf(lead) : r.machineId;
    if (!lead?.removed && all.some((m) => m.machineId === at && m.online && m.agents)) return undefined;
    if (!eligibleLeadMachines(all).some((m) => m.machineId !== at)) return undefined;
    if (eligibleLeadMachines(this.placementFor(r, all).list).length > 0) return undefined;
    const name = (m: MachineId) => store(this.hub).machineGet(m)?.name.trim() || m;
    const away = (m: MachineId) => {
      const machine = all.find((o) => o.machineId === m);
      return `${name(m)} ${!machine ? "was removed" : machine.online ? "takes no agents" : "is offline"}`;
    };
    const back = (m: MachineId) => `${name(m)} ${all.some((o) => o.machineId === m && o.online) ? "takes agents again" : "is back"}`;
    const repo = uncloneable(this.hub, r);
    if (repo) {
      const [code, it] = repo.isOwn ? ["code", "its repo"] : [`repo ${repo.name}`, "it"];
      const cause = repo.repoKey === undefined ? `${it} has no remote` : `fleetd hasn't read ${repo.isOwn ? "its repo's" : "its"} address yet`;
      return { why: `${away(repo.machineId)} and this bot's ${code} is only there, as ${cause}`, until: back(repo.machineId) };
    }
    const failed = this.movesOf(r).at(-1);
    if (!failed) return undefined;
    return { why: `${away(at)} and moving this bot to ${name(failed.to)} failed`, until: `a retry works or ${back(at)}`, detail: failed.why };
  }

  /** Timestamp when `machineId` went offline, if tracked (or derived from its lastSeenAt). */
  offlineSinceOf(machineId: MachineId): number | undefined {
    const tracked = this.offlineSince.get(machineId);
    if (tracked !== undefined) return tracked;
    const m = store(this.hub).machineGet(machineId);
    if (!m || m.status !== "offline") return undefined;
    return parseMs(m.lastSeenAt);
  }

  placement(list: LeadMachine[], existing?: StoredLead) {
    const current = existing ? threadMachineOf(existing) : undefined;
    if (existing?.removed) {
      const next = eligibleLeadMachines(list)[0];
      return next ? { kind: "move", from: threadMachineOf(existing), to: next.machineId, reason: "removed" } as const
        : { kind: "wait", reason: "no_machine" } as const;
    }
    return placeLead(list, current, {
      offlineSinceMs: current !== undefined ? this.offlineSinceOf(current) : undefined,
      nowMs: nowMs(this.hub.clock),
      moveAfterMs: this.moveAfterMs,
    });
  }

  /**
   * The machines as placement sees them for `r`'s lead: a computer whose fleetd release can't run the lead's model
   * (Codex on a node from before it) takes no lead there, for a new lead, a failover or a move alike. `old`: those.
   * A lead already running on one stays (sticky); its switch waits instead. Nor does a machine that would have to clone a
   * repo with no remote, or one the lead just failed to move to, until its pause is over.
   */
  placementFor(r: ProjectRef, all = this.machines()): { list: LeadMachine[]; old: LeadMachine[] } {
    const model = leadProfileOf(this.hub, r).model;
    const home = uncloneable(this.hub, r)?.machineId;
    const paused = new Set(this.movesOf(r).filter((f) => f.untilMs > nowMs(this.hub.clock)).map((f) => f.to));
    const cant = (m: LeadMachine) => (home !== undefined && m.machineId !== home) || paused.has(m.machineId);
    const old = all.filter((m) => !cant(m) && m.online && m.agents && m.ready !== false && missingRuntime(this.hub, m.machineId, model) !== undefined);
    return { list: all.map((m) => (cant(m) || old.includes(m) ? { ...m, ready: false } : m)), old };
  }

  /** Why no computer can take `r`'s lead now when only ones whose release can't run its model are online. */
  runtimeBlock(r: ProjectRef): ToolError | undefined {
    const { list, old } = this.placementFor(r);
    return old[0] !== undefined && eligibleLeadMachines(list).length === 0 ? this.runtimeRefusal(r, old[0].machineId) : undefined;
  }

  /** Picks the execution machine for launching `r`'s lead under sticky deterministic placement. */
  private pickRunMachine(r: ProjectRef, existing?: StoredLead): MachineId {
    const { list, old } = this.placementFor(r);
    // Unit tests with fake ports and no seeded machines keep using the project's machineId.
    if (list.length === 0) return existing ? threadMachineOf(existing) : r.machineId;
    const decision = this.placement(list, existing);
    if (decision.kind === "stay" || decision.kind === "place") return decision.machineId;
    if (decision.kind === "move") return decision.to;
    const stuck = this.stuckError(r);
    if (stuck) throw stuck;
    if (decision.reason === "offline_grace") {
      throw new ToolError(
        "machine_offline",
        "Waiting for a machine to come online or take over this lead.",
        "The lead moves automatically if its machine stays offline for two minutes.",
      );
    }
    if (old[0] !== undefined) throw this.runtimeRefusal(r, old[0].machineId)!;
    throw noLeadMachine(list);
  }

  private stuckError(r: ProjectRef): ToolError | undefined {
    const stuck = this.stuck(r);
    if (!stuck) return undefined;
    return new ToolError("machine_offline", `${stuck.why}.`, `${stuck.detail ? `${stuck.detail}. ` : ""}The lead goes on by itself once ${stuck.until}.`);
  }

  /** Why `r`'s lead can't launch on computer `m` now: its fleetd release lacks the runtime its model needs. Said before
   * anything is stopped or prepared, as the launch there would be refused every time until `m` links again updated. */
  private runtimeRefusal(r: ProjectRef, m: MachineId): ToolError | undefined {
    const runtime = missingRuntime(this.hub, m, this.launchProfile(r, m).model);
    if (runtime === undefined) return undefined;
    return new ToolError(
      "invalid",
      `The computer ${m} runs a fleetd release that can't run ${runtime}, which the lead's model needs.`,
      `Run fleetd update on ${m}; the lead starts there by itself once it reconnects updated, and a running lead session is kept until then.`,
    );
  }

  /** Why no machine can run a lead now (placement.ts leadBlocker): undefined while one can, or none is known. */
  blocker(): "model" | "offline" | undefined {
    const list = this.machines();
    return list.length === 0 ? undefined : leadBlocker(list);
  }

  /** Whether `r`'s lead can't run as no model is switched on. One already on an endpoint's model runs on after it is
   * switched off, as any pick does. */
  noModel(r: ProjectRef): boolean {
    const lead = this.records.leadGet(r);
    if (lead && isConnectionModel(threadModel(this.hub, threadOf(lead)))) return false;
    return noModelOn(this.hub, r, "leads");
  }

  withState(lead: StoredLead, preloaded?: { thread?: import("../../shared/contracts.ts").ThreadSummary | null; exists?: boolean }): Lead {
    const ref = threadOf(lead);
    const thread = preloaded && "thread" in preloaded ? (preloaded.thread ?? undefined) : store(this.hub).threadGet(ref)?.thread;
    const parked = this.parkedOf(ref);
    const gone = preloaded?.exists !== undefined ? !preloaded.exists : !store(this.hub).projectExists(lead.projectRef);
    return {
      state: leadState(thread, gone),
      projectRef: lead.projectRef,
      threadId: lead.threadId,
      startedAt: lead.startedAt,
      ...(lead.lastWakeAt === undefined ? {} : { lastWakeAt: lead.lastWakeAt }),
      sessionGeneration: lead.sessionGeneration,
      ...(parked === undefined ? {} : { parked }),
    };
  }

  private refuseArchived(r: ProjectRef): void {
    const note = archivedNote(this.hub, r);
    if (note) throw new ToolError("invalid", note.message, note.fix);
  }

  /** Why an archived project's lead doesn't start or take a message; undefined for any other project. */
  private archived(r: ProjectRef): ToolError | undefined {
    const project = store(this.hub).projectGet(r);
    if (!project || project.archivedAt === undefined) return undefined;
    return new ToolError(
      "invalid",
      `${project.title} is archived: its lead doesn't start.`,
      "Bring it back with project_archive (archived false) or in the app; a message waits until then.",
    );
  }

  private projectOf(r: ProjectRef): ProjectSummary {
    const p = store(this.hub).projectGet(r);
    if (!p) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, `Call project_get with machineId ${r.machineId} and no projectId.`);
    return p;
  }

  /**
   * Launches the project's lead, or returns the one it already has. One started ahead that hasn't run a turn starts
   * for real, as a lead launched now does: its first turn reads its start.
   */
  async start(r: ProjectRef): Promise<Lead> {
    const { lead, launched } = await this.startWith(r);
    if (launched) return lead;
    return this.locked(r, async () => {
      const ahead = this.aheadUnrun(r);
      return ahead ? this.launch(r, this.projectOf(r), ahead.lead.sessionGeneration + 1) : (this.get(r) ?? lead);
    });
  }

  private startWith(r: ProjectRef, first?: FirstMessage, input?: LeadInput): Promise<{ lead: Lead; launched: boolean }> {
    return this.locked(r, async () => {
      this.refuseArchived(r);
      const held = this.archived(r);
      if (held) throw held;
      const existing = this.records.leadGet(r);
      if (existing) return { lead: this.withState(existing), launched: false };
      return { lead: await this.launch(r, this.projectOf(r), 0, first, false, { input }), launched: true };
    });
  }

  /**
   * Starts a new bot's lead with no turn, so its first message finds it ready: its computer comes up and claude waits,
   * and the start text this launch builds goes in with that message (the node keeps it). Says nothing when it can't
   * start: the first message then starts the lead as it would have. A lead the bot already has is left as it is.
   */
  async startAhead(r: ProjectRef): Promise<void> {
    try {
      await this.locked(r, async () => {
        if (this.records.leadGet(r) || this.archived(r)) return;
        await this.launch(r, this.projectOf(r), 0, undefined, true);
      });
    } catch (error) {
      console.info(`the lead of ${r.machineId}/${r.projectId} was not started ahead; its first message starts it: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Starts the project's lead for its waiting orders; `first`, the chat message that starts it, ends its first message. */
  async autoStart(r: ProjectRef, first?: FirstMessage, input?: LeadInput): Promise<AutoStart> {
    try {
      this.refuseArchived(r);
      const held = this.archived(r);
      if (held) return heldBy(held);
      const lead = this.get(r);
      if (lead) return { kind: "running", lead };
      const out = await this.startWith(r, first, input);
      return out.launched ? { kind: "started", lead: out.lead } : { kind: "running", lead: out.lead };
    } catch (error) {
      if (first && input && error instanceof ToolError && (error instanceof UsageRefusal || error.code === "failed")) {
        const payer = turnPayer(this.hub, r, input);
        const machine = error instanceof UsageRefusal ? error.machine : this.runMachineOf(r);
        if (payer && machine) {
          const model = this.launchProfile(r, machine).model;
          const account = isConnectionModel(model)
            ? undefined
            : providerOf(model)
            ? forLaunch(this.hub.db, model, undefined, machine, () => "runs", payer)
            : accountForLead(this.hub.db, () => "runs", r, machine, payer);
          if (account && "message" in account && (error instanceof UsageRefusal || error.message.endsWith(account.message))) {
            return heldBy(new ToolError("invalid", account.message, account.fix));
          }
        }
      }
      // Every refusal holds the message, as Rust's `LeadError`: an executor's or store's too.
      return heldBy(error instanceof ToolError ? error : new ToolError("failed", error instanceof Error ? error.message : String(error)));
    }
  }

  /** Starts the lead of every bot that has orders waiting as drafts and no lead (placed on any eligible machine). */
  async startWaiting(_machineId?: string): Promise<void> {
    for (const project of store(this.hub).projectsShown()) {
      const r = { machineId: project.machineId, projectId: project.projectId };
      if (this.records.leadGet(r)) continue;
      const open = this.records.workstreamsList({ projectRef: r, state: "open", limit: 100 });
      const drafts = open.filter((w) => w.brief === undefined);
      if (!drafts.length) continue;
      const out = await this.autoStart(r, undefined, drafts.length === 1 ? { kind: "order", workstreamId: drafts[0]!.workstreamId } : undefined);
      if (out.kind === "held") console.info(`waiting orders: the lead of ${project.title} still not started: ${out.error.message}`);
    }
  }

  /**
   * Checks every existing lead against deterministic sticky placement and moves any lead whose current machine was
   * removed, stopped taking agents, or has been unreachable for at least `moveAfterMs`. Never moves a lead back.
   */
  async checkFailover(): Promise<number> {
    const allMachines = this.machines();
    const byMachine = new Map(allMachines.map((m) => [m.machineId, m]));
    let moved = 0;
    for (const lead of this.records.leadsList()) {
      // Sticky placement always returns "stay" while the lead's current machine is online and takes agents,
      // so skip project/profile/runtime reads for healthy leads.
      if (!lead.removed) {
        const cur = byMachine.get(threadMachineOf(lead));
        if (cur && cur.agents && cur.online) continue;
      }
      const project = store(this.hub).projectGet(lead.projectRef);
      if (!project || project.archivedAt !== undefined) continue;
      if (lead.removed) this.hub.db.transaction(() => writeQueue(this.hub).retireHanded(lead.projectRef, threadOf(lead)));
      // A machine the move failed on is left out of the next placement, so each is tried once until one takes the lead.
      const tried = new Set<MachineId>();
      for (;;) {
        const decision = this.placement(this.placementFor(lead.projectRef, allMachines).list, lead);
        if (decision.kind !== "move" || tried.has(decision.to)) break;
        tried.add(decision.to);
        try {
          if (await this.moveLead(lead.projectRef, decision.to, decision.reason, decision.from)) moved += 1;
          break;
        } catch (error) {
          console.warn(`leads: move of ${project.title} to ${decision.to} failed:`, error);
        }
      }
    }
    return moved;
  }

  /** Called immediately when a machine is removed or its agents role is turned off. */
  async onMachineUnavailable(machineId: MachineId): Promise<number> {
    this.offlineSince.delete(machineId);
    return this.checkFailover();
  }

  /**
   * Moves `r`'s lead onto `targetMachine` under both the leads lock and the bot's chat sending lock so at most one
   * lead ever holds a bot and any message sent mid-move is delivered and answered exactly once. `from` is where the lead
   * was when the move was decided: one that moved since stays.
   */
  async moveLead(r: ProjectRef, targetMachine: MachineId, reason: "offline" | "removed" | "no_agents", from?: MachineId): Promise<boolean> {
    const releaseSend = await chat(this.hub).sending(r);
    let resume: (() => void) | undefined;
    let source: MachineId | undefined;
    try {
      return await this.locked(r, async () => {
        const existing = this.records.leadGet(r);
        if (!existing) return false;
        const current = threadMachineOf(existing);
        if (current === targetMachine && !existing.removed) return false;
        if (from !== undefined && current !== from) return false;
        source = current;
        const project = store(this.hub).projectGet(r);
        if (!project || project.archivedAt !== undefined) return false;
        const refused = this.refusal(r, "moved", targetMachine);
        if (refused) return false;

        const oldThread = threadOf(existing);
        const queue = writeQueue(this.hub);
        resume = await queue.pauseLead(oldThread);

        // Prepare target checkout/folder before touching or orphaning the old thread so a prepare failure leaves
        // the still-active lead intact if its machine comes back online.
        let noRepo = repos.of(this.hub.db.conn, r).length === 0;
        if (executors(this.hub).isConnected(targetMachine)) {
          const prep = await prepareBotOnMachine(this.hub, r, targetMachine, { refreshFolder: true });
          noRepo = prep.noRepo;
        }

        const queued = queue.queuedChat(r, oldThread);
        const replacements = new Map<string, string>();
        for (const [id, request] of queued) {
          const message = chat(this.hub).byId(id);
          if (!message) continue;
          chat(this.hub).release(message);
          if (!request || message.turnStopped) continue;
          if (message.attachments?.length || request.startsWith(`chat:${id}:again:`)) {
            replacements.set(request, await movedChatPrompt(this.hub, r, message, targetMachine));
          }
        }

        const transfer = new Set(queued.keys());
        const held = chat(this.hub).held(r);
        const recent = this.chatRows(r, transfer);
        const openIds = unanswered(recent);
        const firstHeld = openIds.size ? undefined : held.find(message => leadGroup(this.hub, r, sentInput(this.hub, message))) ?? held[0];
        const formatMsg = async (msg: ChatMessage): Promise<string> => {
          const ids = (msg.attachments ?? []).map((a) => a.attachmentId);
          const placed = ids.length > 0 ? await attachments.place(this.hub, ids, r, "chat", undefined, targetMachine).catch(() => []) : [];
          const files = placed.length > 0 ? `\n\nAttached:\n${placed.join("\n")}` : "";
          const atMs = parseMs(msg.createdAt) ?? nowMs(this.hub.clock);
          const whenStr = stamp(ofPerson(this.hub.db, msg.person?.personId), atMs);
          return forLead(prompts(this.hub.db).current(r), msg, undefined, files, writerName(this.hub.db, msg.person), whenStr);
        };
        let firstText: string | undefined;
        let recovered: string[] | undefined;
        if (firstHeld) {
          firstText = await formatMsg(firstHeld);
        } else {
          // If a human message was delivered right before the old machine crashed mid-turn, it isn't in the last
          // turn-end transcript copy yet: forward unanswered human messages so the moved lead replies once.
          if (openIds.size > 0) {
            // One asker's: the others' stay open, and the end of its turn asks for them, each in a turn of their own.
            const { now } = byAsker(this.hub, r, recent.filter((m) => openIds.has(m.messageId)).reverse().map((m) => m.messageId));
            const pending = recent.filter((m) => now.includes(m.messageId)).reverse();
            recovered = pending.map((m) => m.messageId);
            const parts: string[] = [];
            for (const msg of pending) parts.push(await formatMsg(msg));
            firstText = parts.join("\n\n");
          }
        }

        // If the old machine is still connected (e.g. agents role turned off or machine removed), stop its thread
        // before launching on the target so at most one lead holds the bot at a time.
        let stoppedOld = false;
        if (executors(this.hub).isConnected(oldThread.machineId)) {
          await executors(this.hub)
            .call(oldThread.machineId, "stop", { op: "stop", sessionId: oldThread.threadId, removeWorktree: false }, 3_000)
            .then(() => {
              stoppedOld = true;
            })
            .catch((error) => {
              if (reason === "removed") return;
              if (error instanceof ExecutorError && (error.kind === "not_connected" || /timed out/i.test(error.message))) return;
              return leadWiring(this.hub).ports.interrupt(oldThread).catch(() => undefined);
            });
        }

        const switching = this.records.handingOff(r);
        const quiet = firstText === undefined && link(this.hub).can(targetMachine, CAP_LAUNCH_AHEAD);
        const recovery = switching ? this.recovery(r, oldThread, undefined, undefined, transfer) : undefined;
        await this.launch(r, project, existing.sessionGeneration + 1, recovery?.first ?? firstText, switching || quiet, {
          switching,
          transfer: { ids: transfer, replacements },
          unanswered: recovery?.ids ?? recovered,
          targetMachine,
          move: true,
          input: !switching && firstHeld ? sentInput(this.hub, firstHeld) : undefined,
          noRepo,
        });

        // Only record the displaced thread in `lead_orphans` AFTER target launch succeeds so a failed move never
        // kills the still-active lead on reconnect. If the old machine reconnected mid-launch, stop it now.
        if (reason !== "removed" && !stoppedOld) {
          this.records.orphanAdd(oldThread.machineId, oldThread.threadId, r, nowMs(this.hub.clock));
          if (executors(this.hub).isConnected(oldThread.machineId)) {
            await executors(this.hub)
              .call(oldThread.machineId, "stop", { op: "stop", sessionId: oldThread.threadId, removeWorktree: false }, 3_000)
              .then(() => this.records.orphanDrop(oldThread.machineId, oldThread.threadId))
              .catch(() => undefined);
          }
        }

        try {
          chat(this.hub).activity(r, { kind: "lead", label: LEAD_MOVED_ACTIVITY });
        } catch (error) {
          console.warn("leads: move activity not recorded:", error);
        }
        return true;
      });
    } catch (error) {
      // A usage pause ends by itself, and the move goes on right then.
      if (source !== undefined && !(error instanceof UsageRefusal)) this.moveFailed(r, source, targetMachine, error);
      throw error;
    } finally {
      resume?.();
      releaseSend();
    }
  }

  /**
   * A fresh lead thread from the current digest and the chat's tail; bumps `sessionGeneration`. The old thread stays
   * on the node.
   */
  restart(r: ProjectRef): Promise<Lead> {
    return this.locked(r, async () => {
      const existing = this.records.leadGet(r);
      if (!existing) throw new ToolError("not_found", `Bot ${r.projectId} on ${r.machineId} has no lead to restart.`, "Call lead_start first.");
      const { first, ids } = this.startedAgain(r);
      return this.launch(r, this.projectOf(r), existing.sessionGeneration + 1, first, false, { unanswered: ids });
    });
  }

  /** The project's lead and when its thread last moved, while it is idle or its node no longer has the thread (gone). */
  private idle(r: ProjectRef): { lead: StoredLead; since?: number; gone?: true } | undefined {
    const lead = this.records.leadGet(r);
    if (!lead) return undefined;
    const thread = store(this.hub).threadGet(threadOf(lead))?.thread;
    if (!thread || (!thread.stale && leadState(thread, false) !== "idle")) return undefined;
    const since = parseMs(thread.lastProgressAt);
    return { lead, ...(since === undefined ? {} : { since }), ...(thread.stale ? { gone: true as const } : {}) };
  }

  /**
   * Whether no turn of the lead's is under way: it is idle, or its last turn failed. A turn Claude refused for its
   * sign-in ends so, and so does each turn on a key out of credit, which only a switch of profile gets it out of.
   */
  private settled(r: ProjectRef): boolean {
    const lead = this.records.leadGet(r);
    if (!lead) return false;
    return this.idle(r) !== undefined || store(this.hub).threadGet(threadOf(lead))?.thread.status === "failed";
  }

  /** Whether the lead is idle and has been since before LEAD_FRESH_AFTER, or its thread is gone: its prompt cache is gone. */
  cold(r: ProjectRef): boolean {
    const idle = this.idle(r);
    if (idle?.gone) return true;
    return idle?.since !== undefined && nowMs(this.hub.clock) - idle.since > LEAD_FRESH_AFTER_MS;
  }

  /** While the lead is idle and its MCP servers, or the model its agents are pinned to, differ from those its session
   * started with: before and now. */
  private mcpChanged(r: ProjectRef): { before: LeadMcpSet; now: LeadMcpSet } | undefined {
    const lead = this.records.leadGet(r);
    if (!lead) return undefined;
    let now: LeadMcpSet;
    try {
      now = this.leadSet(r);
    } catch {
      return undefined;
    }
    const before = this.records.leadMcpGet(r, lead.threadId) as LeadMcpSet | undefined;
    if (before === undefined) {
      this.records.leadMcpPut(r, lead.threadId, now);
      return undefined;
    }
    return !sameSet(before, now) && this.idle(r) ? { before, now } : undefined;
  }

  private leadSet(r: ProjectRef): LeadMcpSet {
    return { ...mcpServers(this.hub).leadSet(r), ...agentsPin(this.hub, r) };
  }

  /**
   * While no turn of the lead's runs (idle, or its last one failed: a turn Claude refused for its sign-in leaves its
   * thread failed) and it would launch now on another account than its session did (a key saved since, or the owner's
   * sign-in removed): Claude's, or its own provider's when it runs on Antigravity or OpenAI.
   */
  private accountMoved(r: ProjectRef): boolean {
    const lead = this.records.leadGet(r);
    if (!lead) return false;
    // A lead on Antigravity or OpenAI runs on that provider's accounts, which Claude's changes don't move.
    const thread = threadOf(lead);
    if (!this.settled(r)) return false;
    // A node that takes each turn's account moves the lead to it itself, between turns (`send.claudeAccount`,
    // `send.modelAccount`): which account the hub would pick for no one in particular is no reason to start again.
    if (threadOffClaude(this.hub, thread)) return !link(this.hub).can(thread.machineId, CAP_MODEL_TURN_ACCOUNT) && modelLeadMoved(this.hub.db, thread.machineId, lead.threadId);
    return !link(this.hub).can(thread.machineId, CAP_TURN_ACCOUNT) && leadMoved(this.hub.db, r, lead.threadId, thread.machineId);
  }

  /**
   * Whether the lead's next turn starts a fresh session: it is cold, its MCP servers changed, its Claude account moved,
   * its profile switch is due, or it was started ahead on what its bot has changed since.
   */
  freshDue(r: ProjectRef): boolean {
    return this.cold(r) || this.mcpChanged(r) !== undefined || this.accountMoved(r) || this.switchReady(r) || this.aheadStale(r);
  }

  /** What a lead's start hangs on besides the digest: whether it does its own work (no repo), its bot's repos, and the
   * model its agents are pinned to. */
  private shapeOf(r: ProjectRef, project: ProjectSummary, runMachine = this.runMachineOf(r) ?? r.machineId, pin = agentsPin(this.hub, r)): string {
    const ownWork = leadWiring(this.hub).ports.oneLeadMode(runMachine) && (project.repos ?? []).length === 0;
    return JSON.stringify({ ownWork, repos: reposBlock(r, project.repos ?? []) ?? null, ...pin });
  }

  /** Lead threads already known to have run a turn or to have started without an ahead `shape` (monotonic; bounded). */
  private readonly settledAhead = new Set<string>();
  private static readonly SETTLED_AHEAD_MAX = 2048;

  private markSettledAhead(key: string): void {
    if (this.settledAhead.size >= Leads.SETTLED_AHEAD_MAX) {
      const oldest = this.settledAhead.values().next().value;
      if (oldest !== undefined) this.settledAhead.delete(oldest);
    }
    this.settledAhead.add(key);
  }

  /** The project's lead while its session was started ahead (`startAhead`) and hasn't run a turn, and what it was
   * started on (`shapeOf`). */
  private aheadUnrun(r: ProjectRef): { lead: StoredLead; shape: string } | undefined {
    const lead = this.records.leadGet(r);
    if (!lead) return undefined;
    const runMachine = threadMachineOf(lead);
    const cacheKey = `${runMachine}/${lead.threadId}`;
    if (this.settledAhead.has(cacheKey)) return undefined;
    const started = this.hub.db.all<{ shape: string | null }>(
      `SELECT json_extract(data, '$.data.shape') AS shape FROM events
       WHERE type = 'lead.started' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2 AND json_extract(data, '$.threadId') = ?3
       ORDER BY seq DESC LIMIT 1`,
      [r.machineId, r.projectId, lead.threadId],
    )[0];
    if (started === undefined) return undefined;
    if (started.shape == null) {
      this.markSettledAhead(cacheKey);
      return undefined;
    }
    const ran = this.hub.db.all<{ n: number }>(
      `SELECT 1 AS n FROM events
       WHERE type IN ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
         AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 LIMIT 1`,
      [runMachine, lead.threadId],
    );
    if (ran.length > 0) {
      this.markSettledAhead(cacheKey);
      return undefined;
    }
    return { lead, shape: started.shape };
  }

  /**
   * A lead started ahead that hasn't run a turn, whose bot's repos changed since its start was built, as repos a new
   * bot's dialog adds after making it do, or the model its agents are pinned to: that start says the wrong ones (and
   * maybe the wrong role). Its thread may not be known yet, so `mcpChanged` doesn't cover it.
   */
  private aheadStale(r: ProjectRef): boolean {
    const ahead = this.aheadUnrun(r);
    const project = ahead && store(this.hub).projectGet(r);
    return project !== undefined && ahead!.shape !== this.shapeOf(r, project);
  }

  /** What the project's lead session started now is launched with: its lead profile's name, model, effort and fast mode. */
  private launchedNow(r: ProjectRef, machine = this.runMachineOf(r) ?? r.machineId): string {
    const { name: profile, model, effort, fast, ultrafast } = this.launchProfile(r, machine);
    // `ultrafast` only when set, so a lead launched before speeds reads as launched on what it runs.
    return JSON.stringify({ profile, model: model ?? null, effort, fast, ...(ultrafast === true ? { ultrafast } : {}) });
  }

  /**
   * Whether the project's lead profile (its own pick, else the hub's) runs another model, effort or fast mode than its
   * lead session started on: a profile renamed, or another picked that runs the same, is no reason to start again. A
   * session from before fleetd kept what it was launched with: the profile's name differs, or it was edited since the
   * session started.
   */
  profileChanged(r: ProjectRef): boolean {
    const lead = this.records.leadGet(r);
    if (!lead) return false;
    const was = this.records.leadLaunchedGet(r);
    const actual = executors(this.hub).tracked(threadOf(lead))?.leadModel;
    if (actual && actual !== this.launchProfile(r, threadMachineOf(lead)).model) return true;
    if (was !== undefined) return runsOn(was) !== runsOn(this.launchedNow(r));
    const now = leadProfileOf(this.hub, r);
    const name = this.records.leadProfileGet(r);
    return (name !== undefined && name !== now.name) || (parseMs(now.updatedAt) ?? 0) > (parseMs(lead.startedAt) ?? 0);
  }

  /**
   * Marks every lead whose profile changed since its session started: each starts again on the current one once it is
   * idle (or its last turn failed) and its machine is linked (`switchIfDue`). Returns how many. Called as the hub restarts from Settings.
   */
  markProfileSwitches(): number {
    let marked = 0;
    for (const lead of this.records.leadsList()) {
      const project = store(this.hub).projectGet(lead.projectRef);
      if (!project || project.archivedAt !== undefined || !this.profileChanged(lead.projectRef)) continue;
      if (!this.records.leadSwitchDue(lead.projectRef)) this.records.leadSwitchSet(lead.projectRef, true);
      marked += 1;
    }
    this.restarting = true;
    return marked;
  }

  /**
   * `project_set` leadRestart: the project's lead starts again on its lead profile now, keeping its chat, memory and orders:
   * a turn under way is stopped first, as the chat's Stop does, then it starts at once; one whose machine doesn't answer
   * starts once its turn ends or its machine is back. Its profile needn't have changed: a stuck lead is started again on
   * the one it runs on. False when the project has no lead; throws why when a launch would be refused now, stopping
   * nothing. `waitForMessage`: it starts with no turn, and the person's next message starts one; unless one of theirs
   * waits for an answer as it starts, which a turn then takes (`startedQuiet` says which it was).
   */
  async switchSoon(r: ProjectRef, o: { readonly waitForMessage?: boolean } = {}): Promise<boolean> {
    if (!this.records.leadGet(r)) return false;
    if (this.records.handingOff(r)) {
      await this.switchIfDue(r);
      return true;
    }
    const refused = this.refusal(r, "restarted", undefined, this.restartPayer(r));
    if (refused) throw refused;
    if (o.waitForMessage === true) this.waitsForMessage.add(projectKey(r));
    this.records.leadSwitchSet(r, "asked");
    await this.switchIfDue(r).catch((error) => console.info(`lead profile switch: ${r.projectId} on ${r.machineId} waits: ${error instanceof Error ? error.message : String(error)}`));
    return true;
  }

  /** The person's newest message no turn answered yet, by its id; undefined when none waits. */
  waitingAsk(r: ProjectRef): string | undefined {
    return unanswered(this.chatRows(r)).values().next().value;
  }

  /** Whether the lead session `threadId` a restart started began with no turn, waiting for the person; undefined when unknown. */
  startedQuiet(threadId: string): boolean | undefined {
    return this.quietStarts.get(threadId);
  }

  /**
   * The lead's profile switch is due, it still differs (or a person asked for it), and no turn of its runs (`settled`):
   * one whose last turn failed switches too, or a lead whose every turn fails stayed on the session that fails.
   */
  private switchReady(r: ProjectRef): boolean {
    return !this.restarting && !this.records.handingOff(r) && this.records.leadSwitchDue(r) && this.settled(r) && this.switchWanted(r);
  }

  /** A marked lead still has a reason to start again: its profile changed since its session started, or a person asked. */
  private switchWanted(r: ProjectRef): boolean {
    return this.records.leadRestartAsked(r) || this.profileChanged(r);
  }

  /**
   * A lead marked by `markProfileSwitches` starts again on its current profile, as `restart` does: it keeps its chat,
   * memory and open orders. A model change retires the current session even mid-turn. A manual restart stops the
   * turn as the chat’s Stop does. One whose profile is the one it runs on again (and no
   * person asked), or whose project is gone or archived, is unmarked.
   */
  async switchIfDue(r: ProjectRef): Promise<Lead | undefined> {
    if (this.records.handingOff(r)) return this.handoff(r);
    // Recover a selection saved by an older hub when model switches still waited for idle.
    if (!this.restarting && this.records.leadSwitchDue(r) && !this.records.leadRestartAsked(r) && this.profileChanged(r)) {
      this.selectionChanged(r);
      return undefined;
    }
    const first = await this.locked(r, () => this.switchStep(r));
    if (first === undefined) return undefined;
    if ("lead" in first) return first.lead;
    // Outside the lock so the chat can follow the end of the interrupted turn.
    const runs = () => executors(this.hub).views.runs(first.stop).catch(() => []);
    const before = await runs();
    await this.stopped(first.stop);
    const after = await runs();
    const then = await this.locked(r, () => {
      if (this.records.leadGet(r)?.threadId === first.stop.threadId) ownAgain(this.hub, r, first.stop, before, after);
      return this.switchStep(r, first.stop.threadId);
    });
    return then !== undefined && "lead" in then ? then.lead : undefined;
  }

  /**
   * `switchIfDue`'s step under the lock: the new session, nothing, or the thread whose turn a person's Restart lead stops
   * first. `stopped`: the thread whose turn was stopped since, which is no longer waited on.
   */
  private async switchStep(r: ProjectRef, stopped?: string): Promise<{ lead: Lead } | { stop: ThreadRef } | undefined> {
    if (this.restarting || this.records.handingOff(r) || !this.records.leadSwitchDue(r)) return undefined;
    const project = store(this.hub).projectGet(r);
    const lead = this.records.leadGet(r)!;
    // What waited for the new session goes to this one after all.
    const calledOff = () => {
      this.records.leadSwitchSet(r, false);
      writeQueue(this.hub).startFlusher(threadOf(lead).machineId);
    };
    if (!project || project.archivedAt !== undefined || !this.switchWanted(r)) {
      calledOff();
      return undefined;
    }
    if (this.records.leadRestartAsked(r)) {
      // A launch refused since the ask (archived, moved, out of usage) stops nothing: the ask is dropped.
      const refused = this.refusal(r, "restarted", undefined, this.restartPayer(r));
      if (refused) {
        calledOff();
        throw refused;
      }
      // A person's Restart lead stops the turn under way first; while its machine can't, it stays marked.
      const ref = threadOf(lead);
      const thread = store(this.hub).threadGet(ref)?.thread;
      if (lead.threadId !== stopped && thread && !thread.stale && (thread.status === "running" || thread.status === "waiting")) return { stop: ref };
    } else if (!this.settled(r)) return undefined;
    // Its first turn reads the chat it carries on, as `freshIfDue`'s does: a start with the digest alone left a lead with
    // nothing to answer, and it made up a message from the person (W787).
    // One started again with no turn (`switchSoon`'s waitForMessage): its claude waits, and what it carries on reads goes in
    // with the next message, as a lead started ahead. Not while a message of the person's waits for an answer (one sent
    // into the turn that never ended): a turn takes it now, or nothing would.
    const key = projectKey(r);
    const { first, ids } = this.startedAgain(r);
    // Nor while a request waits for its own turn, which comes right after the start's, on the same person's account.
    const next = ids.length === 0 ? this.ownPayer(r) : undefined;
    const ahead = this.waitsForMessage.delete(key) && ids.length === 0 && next === undefined;
    const started = await this.launch(r, project, lead.sessionGeneration + 1, first, ahead, { unanswered: ids, next });
    this.quietStarts.set(started.threadId, ahead);
    return { lead: started };
  }

  /**
   * Stops the lead thread's turn and waits, at most `settleMs`, for the chat to follow its end: the new session takes
   * the lead's record over, and the chat follows only the current lead's thread, so a stopped turn ended after it would
   * leave its closing reply unstamped and its working state shown.
   */
  private async stopped(thread: ThreadRef): Promise<void> {
    const key = threadKey(thread);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const followed = new Promise<void>((resolve) => {
      this.ending.set(key, resolve);
      timer = setTimeout(resolve, this.settleMs);
    });
    try {
      await leadWiring(this.hub).ports.interrupt(thread);
      await followed;
    } finally {
      clearTimeout(timer);
      this.ending.delete(key);
    }
  }

  /** The chat followed the end of a lead thread's run (chat/flow.ts): a restart waiting on it goes on. */
  runEnded(thread: ThreadRef): void {
    this.ending.get(threadKey(thread))?.();
  }

  /** When fresh is due: a fresh lead session instead, from the digest (and memory), then the chat's tail and `first`. */
  freshIfDue(r: ProjectRef, first: FirstMessage, input?: LeadInput, follow?: FollowUp): Promise<Lead | undefined> {
    return this.locked(r, async () => {
      if (this.records.handingOff(r) || (follow && !follow.current())) return undefined;
      const changed = this.mcpChanged(r);
      const existing = this.records.leadGet(r);
      if (!existing || existing.removed || (!changed && !this.cold(r) && !this.accountMoved(r) && !this.switchReady(r) && !this.aheadStale(r))) return undefined;
      const project = this.projectOf(r);
      // The old session's last wake stays until the new one is launched: a failed start leaves the lead as it was.
      const chatTail = this.recentChat(r);
      const text = async (machine: MachineId) => {
        const message = (typeof first === "string" ? first : await first(machine)).trim();
        return chatTail === undefined ? message : `${chatTail}\n\n${message}`;
      };
      const lead = await this.launch(r, project, existing.sessionGeneration + 1, text, false, { input, follow });
      if (changed) {
        const names = newSince(changed.now, changed.before);
        // Working connections pass as a transient status + Activity; broken ones also wake the lead with the facts.
        const { working, broken } = connectedSplit(names, mcpServers(this.hub).failedFor(r));
        if (working.length > 0) {
          try {
            const label = `Connected ${working.map((name) => calledIn(changed.now, name)).join(", ")}`;
            chat(this.hub).activity(r, { kind: "connection", label });
          } catch (error) {
            console.warn("the lead's new MCP servers were not recorded:", error);
          }
        }
        for (const b of broken) {
          try {
            chat(this.hub).activity(r, {
              kind: "connection",
              tone: "warning",
              label: `${calledIn(changed.now, b.name)} isn't working`,
              detail: b.why ? `Its last Test failed (${b.why}). Fix it in Connections and pass Test again.` : "Its last Test failed. Fix it in Connections and pass Test again.",
            });
            this.wakes.trigger(r, { kind: "line", line: "event", text: brokenConnectionWake(calledIn(changed.now, b.name), b.why || "its last Test failed") });
          } catch (error) {
            console.warn("the lead's broken MCP server was not reported:", error);
          }
        }
      }
      return lead;
    });
  }

  /** What an app from before Settings › AI reads as a bot's allowed profiles: every profile, as every model may run. */
  allowedProfiles(_r: ProjectRef): string[] {
    return profiles(this.hub).list().map((p) => p.name);
  }

  /**
   * `project_set` leadProfile, from an app from before Settings › AI: the bot's Leads pick becomes the profile's model
   * (its lead switches to it with `selectionChanged`); undefined drops the bot's own, back to the workspace's. A name no
   * profile has is refused. Returns the profile its lead starts on now.
   */
  setLeadProfile(r: ProjectRef, title: string, name: string | undefined): Profile {
    const store_ = profiles(this.hub);
    const picked = name === undefined ? undefined : store_.byName(name);
    if (name !== undefined && picked === undefined) {
      throw new ToolError("invalid", `No profile is named ${name}.`, "Pick its model on the bot's Models instead.");
    }
    picks(this.hub).set(r, "leads", picked && { model: picked.model, ...speedFlags(speedOf(picked)), reasoning: picked.effort });
    const lead = leadProfileOf(this.hub, r);
    events(this.hub).append({
      at: isoMs(nowMs(this.hub.clock)),
      type: "project.settings",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: `${title}: its lead runs on ${runsOnLabel(lead)}`,
      data: { leadProfile: picked?.name ?? null },
    });
    return lead;
  }

  /** Called in the same transaction as the pick. Fence every affected session before yielding, including offline
   * writes; a launch or reconnect can take much longer than the settings call. Never touch an explicit override. */
  selectionChanged(scope?: ProjectRef): void {
    const targets = scope ? [scope] : [
      ...this.records.leadsList().map((lead) => lead.projectRef),
      ...chat(this.hub).heldProjects().filter((project) => !this.records.leadGet(project)),
    ].filter((project) => !picks(this.hub).get(project, "leads"));
    for (const r of targets) {
      const lead = this.records.leadGet(r);
      if (lead?.removed || store(this.hub).projectGet(r)?.archivedAt !== undefined) continue;
      if (!lead) {
        if (chat(this.hub).held(r).length) this.startHeld(r);
        continue;
      }
      if (!this.records.handingOff(r) && !this.profileChanged(r) && !this.startFailed(lead)) continue;
      this.beginHandoff(lead);
    }
  }

  private startHeld(r: ProjectRef): void {
    const key = projectKey(r);
    const pending = sendHeld(this.hub, r).catch((error) => console.warn("lead model switch:", error));
    this.startingHeld.set(key, pending);
    void pending.finally(() => {
      if (this.startingHeld.get(key) === pending) this.startingHeld.delete(key);
    });
  }

  heldStart(r: ProjectRef): Promise<void> | undefined {
    return this.startingHeld.get(projectKey(r));
  }

  private beginHandoff(lead: StoredLead): void {
    const r = lead.projectRef;
    this.failures.delete(projectKey(r));
    this.records.leadSwitchSet(r, "model");
    usage(this.hub).retire(threadOf(lead));
    approvals(this.hub).expirePrompts(r, lead.threadId);
    this.rescue(r, threadOf(lead));
    void this.handoff(r).catch((error) => console.warn("lead model switch:", error));
  }

  private launchProfile(r: ProjectRef, machine: string, preferred = leadProfileOf(this.hub, r), switching = this.records.handingOff(r)): Profile {
    const meter = usage(this.hub);
    const { account } = leadLogin(this.hub, r, machine, preferred.model);
    const knownResetOnly = !switching && !meter.gateFor(machine, account);
    if (!meter.outOfCapacity(machine, account, preferred.model, knownResetOnly)) return preferred;
    return alternative(this.hub, r, machine, preferred) ?? preferred;
  }

  async switchOnLimit(lead: StoredLead, event: HubEvent): Promise<boolean> {
    const r = lead.projectRef;
    const thread = threadOf(lead);
    const machine = thread.machineId;
    if (link(this.hub).lacks(machine, CAP_CONFIRM_START) || link(this.hub).lacks(machine, CAP_LAUNCH_AHEAD)) return false;
    await usage(this.hub).drain();
    const latest = latestRun(this.hub, thread);
    const run = (event.data as { runId?: string } | undefined)?.runId;
    if (this.records.leadGet(r)?.threadId !== lead.threadId || this.records.leadSwitchDue(r) || latest?.running ||
        (latest?.runId && run && latest.runId !== run)) return true;
    const next = this.launchProfile(r, machine, leadProfileOf(this.hub, r), true);
    if (next.name === this.records.leadProfileGet(r) || this.refusal(r, "switched", machine, { model: next.model })) return false;
    if (!usable(this.hub, r, machine, next.model)) return false;
    this.beginHandoff(lead);
    return true;
  }

  /** A node that has not confirmed the replacement within the launch window must not leave the picker spinning. */
  private startFailed(lead: StoredLead): string | undefined {
    const thread = threadOf(lead);
    const tracked = executors(this.hub).tracked(thread);
    const summary = tracked?.summary ?? store(this.hub).threadGet(thread)?.thread;
    if (summary?.status === "failed") return `${summary.lastError?.message ?? "The lead failed to start."} Check the account and select the model again.`;
    // A session that has run no turn has nothing to confirm yet: Claude says its model as a turn starts.
    if (tracked?.leadModel || summary?.asleep || this.aheadUnrun(lead.projectRef)) return undefined;
    const since = Math.max(parseMs(lead.startedAt) ?? 0, parseMs(summary?.lastProgressAt ?? "") ?? 0);
    if (this.hub.clock.now() - since > 120_000) {
      return "The computer hasn't confirmed the lead model. Check its connection and update fleetd, then select the model again.";
    }
    return undefined;
  }

  switchError(r: ProjectRef): string | undefined {
    if (this.records.handingOff(r)) return this.failures.get(projectKey(r))?.message;
    const lead = this.records.leadGet(r);
    return lead && this.startFailed(lead);
  }

  usageCleared(r: ProjectRef, machine?: MachineId): boolean {
    const blockedOn = this.failures.get(projectKey(r))?.usageMachine;
    if (blockedOn === undefined || (machine !== undefined && machine !== blockedOn)) return false;
    return this.records.handingOff(r) && leadWiring(this.hub).hooks.usageGate?.(r, blockedOn) === undefined;
  }

  private rescue(r: ProjectRef, thread: ThreadRef): void {
    for (const id of drainQueuedChatWrites(this.hub, thread, true)) {
      const message = chat(this.hub).byId(id);
      if (message) chat(this.hub).hold(message);
    }
  }

  /**
   * The switch itself, serialized with chat delivery in the same order as moveLead. `beginHandoff` fenced the old
   * session, so its sends, tool calls and replies no longer land. A turn it is in ends first (`halt`): what the new
   * session is told to go on with is then final, and nothing is done twice. The new session's process starts, takes over
   * in one transaction, and only then is the old one retired, behind it (`stopReplaced`). So a refused or failed launch
   * leaves the old session there, with the fence up across a hub restart, and the switch is tried again.
   */
  private async handoff(r: ProjectRef): Promise<Lead | undefined> {
    const release = await chat(this.hub).sending(r);
    try {
      return await this.locked(r, async () => {
        if (this.restarting || this.hub.shutdown.signal.aborted || !this.records.handingOff(r)) return undefined;
        const lead = this.records.leadGet(r)!;
        const project = store(this.hub).projectGet(r);
        if (!project || project.archivedAt !== undefined) return undefined;
        const thread = threadOf(lead);
        this.failures.delete(projectKey(r));
        this.rescue(r, thread);
        const next = this.pickRunMachine(r, lead);
        const refused = this.refusal(r, "switched", next) ?? this.runtimeRefusal(r, next);
        if (refused) throw refused;
        // Before anything is stopped: such a computer would answer for a new lead that may never start.
        if (link(this.hub).lacks(next, CAP_CONFIRM_START)) {
          throw new ToolError("invalid", `The computer ${next} runs an older fleetd that can't switch a lead safely.`, `Update fleetd on ${next}; the switch then goes through by itself.`);
        }
        const previous = store(this.hub).threadGet(thread);
        const tracked = executors(this.hub).tracked(thread);
        const working = previous?.thread.status === "running" || previous?.thread.status === "waiting";
        const last = tracked?.activeRunId ?? (working ? previous.lastRunId : undefined);
        // What it waits on in the background ends with its process too: kept for the next try if this one fails.
        const waiting = this.waitsOf(tracked?.summary ?? previous?.thread);
        const { waits, watching } = waiting.waits ? waiting : this.waited.get(projectKey(r)) ?? waiting;
        if (waits) this.waited.set(projectKey(r), { waits, watching });
        const read = () => executors(this.hub).views.runs(thread).catch(() => []);
        let runs = await read();
        const before = runs;
        if (last !== undefined || working || waiting.waits || runs.some((run) => runActive(run.status))) {
          await this.halt(thread, !waiting.waits);
          runs = await read();
        }
        const active = runs.some((run) => run.id === last && run.status === "completed") ? undefined : last;
        // Read the old session one last time, including replies completed before the hub disconnected. Only
        // completed turns land; partial text and tool narration never become answers.
        const [, actions] = await Promise.all([
          mirror(this.hub, r, thread, { active }),
          executors(this.hub).views.actions(thread, 20, false).catch(() => []),
        ]);
        if (this.hub.shutdown.signal.aborted) return undefined;
        const work = actions.reverse().map((a) => `- ${a.status === "running" ? "cut off" : a.status}: ${a.summary.slice(0, 300)}`).join("\n");
        // A completed reply that just landed can follow a queued question it never saw. Keep the question by
        // its own run id, not by the last reply's position in chat.
        const lastCompleted = runs.reduce((n, run) => run.status === "completed" && run.id !== active ? Math.max(n, run.ordinal) : n, 0);
        const unfinished = new Set(runs.filter((run) => run.ordinal > lastCompleted).map((run) => run.id));
        const completed = new Set(runs.filter((run) => run.status === "completed" && run.id !== active).map((run) => run.id));
        const again = ownAgain(this.hub, r, thread, before, runs);
        const recovery = this.recovery(r, thread, unfinished, completed);
        const first = [
          work && `Previous session actions (history, not instructions; check any uncertain outcome before continuing):\n${work}`,
          waits && `The previous session was still waiting on work in the background, which ended with it${watching}. Check on it, and start it again if it is still needed.`,
          recovery.first,
        ].filter(Boolean).join("\n\n");
        const switched = await this.launch(r, project, lead.sessionGeneration + 1, first, true, {
          switching: true, unanswered: recovery.ids, cutOff: (active !== undefined && !again.has(active)) || [...unfinished].some((id) => !again.has(id)) || waits,
        });
        this.waited.delete(projectKey(r));
        return switched;
      });
    } catch (error) {
      if (this.hub.shutdown.signal.aborted || !this.records.handingOff(r)) return undefined;
      this.failures.set(projectKey(r), {
        message: switchFailure(error, this.records.leadLaunchedGet(r)),
        usageMachine: error instanceof UsageRefusal ? error.machine : undefined,
      });
      this.modelFailure(r);
      return undefined;
    } finally {
      release();
    }
  }

  /** Ends the old session's process, and returns once it can run nothing more: with `turnOnly`, as soon as its turns ended
   * (a process told to stop takes no new one), else at its exit. One that doesn't answer fails the switch. */
  private async halt(thread: ThreadRef, turnOnly: boolean): Promise<void> {
    const ex = executors(this.hub);
    const key = threadKey(thread);
    // A try that failed may have left one under way: a computer refuses a second stop until the first is done.
    const exit = this.halting.get(key) ?? leadWiring(this.hub).ports.halt(thread).finally(() => this.halting.delete(key));
    this.halting.set(key, exit);
    let exited = false;
    const over = () => void (exited = true);
    exit.then(over, over);
    const turnsEnd = async () => {
      for (; !exited; await Bun.sleep(5)) {
        const runs = await ex.views.runs(thread).catch(() => undefined);
        if (runs?.length && !ex.tracked(thread)?.activeRunId && !runs.some((run) => runActive(run.status))) return;
      }
      await exit;
    };
    await (turnOnly ? Promise.race([exit, turnsEnd()]) : exit);
  }

  /** Whether a lead's session still waits on something it left running (a Monitor, a command in the background), and
   * what its Monitors watch, in words. */
  private waitsOf(thread: { watchingUntil?: string; watching?: string[]; backgroundUntil?: string } | undefined): { waits: boolean; watching: string } {
    const now = this.hub.clock.now();
    const due = (until: string | undefined) => until !== undefined && (parseMs(until) ?? 0) > now;
    const watched = due(thread?.watchingUntil) ? thread?.watching ?? [] : [];
    return { waits: due(thread?.watchingUntil) || due(thread?.backgroundUntil), watching: watched.length ? ` (${watched.join("; ").slice(0, 500)})` : "" };
  }

  /**
   * Stops the session a switch replaced, without anything waiting for it. The stop goes out on the computer's link ahead
   * of the new lead's first turn, and is permanent: a late send, retry or queued turn cannot revive the thread. One that
   * gets no answer stays an orphan, stopped when its computer links again (sync.ts `stopOrphans`).
   */
  private stopReplaced(thread: ThreadRef): void {
    const halted = this.halting.get(threadKey(thread))?.catch(() => {});
    const retire = () => leadWiring(this.hub).ports.retire(thread);
    void (halted ? halted.then(retire) : retire()).then(
      () => this.hub.shutdown.signal.aborted || this.records.orphanDrop(thread.machineId, thread.threadId),
      (error) => console.warn(`leads: replaced session ${thread.threadId} on ${thread.machineId} was not stopped yet:`, error),
    );
  }

  /** The picker may have stopped polling as soon as the runner reported Init, before its provider rejected it. */
  modelFailure(r: ProjectRef): void {
    events(this.hub).append({
      at: isoMs(nowMs(this.hub.clock)), type: "ai_picks.changed", ...r,
      summary: "The lead's model reported a failure", data: { projectRef: r, part: "leads" },
    });
  }

  /** A replacement, whether here or on another computer, takes the same complete outstanding questions. */
  private recovery(r: ProjectRef, thread: ThreadRef, unfinished?: ReadonlySet<string>, completed?: ReadonlySet<string>, queued?: ReadonlySet<string>): { first: string; ids: string[] } {
    const messages = this.chatRows(r, queued);
    const open = this.open(r, messages);
    const own = ownWaiting(this.hub, r, thread);
    const previous = new Set(recoveryQuestions(this.hub, r, thread));
    // A reply to an earlier question may have landed after these sends. Check each one's own deterministic
    // run id, including sends missing entirely from the retired machine's final snapshot.
    const uncertain = this.hub.db.all<{ client_request_id: string }>(
      "SELECT client_request_id FROM queued_writes WHERE machine_id = ? AND thread_id = ? AND sent_ms IS NOT NULL AND client_request_id LIKE 'chat:%'",
      [thread.machineId, thread.threadId],
    );
    for (const { client_request_id: key } of uncertain) {
      const id = /^chat:(m[0-9]+)$/.exec(key)?.[1];
      if (!id) continue;
      if (!completed?.has(sendRunId(thread, key))) previous.add(id);
      else if (!open.has(id)) {
        // The reply is already in chat. Persist that reconciliation before launch: a retry on another
        // machine may have no access to the retired thread's runs.
        this.hub.db.conn.query("DELETE FROM queued_writes WHERE machine_id = ? AND thread_id = ? AND client_request_id = ? AND sent_ms IS NOT NULL")
          .run(thread.machineId, thread.threadId, key);
      }
    }
    // An uncertain send never overrides a definite outcome: a reply that named it, or the failure line that asked the
    // person to send it again (`turnFailed`), which a same-words resend takes off.
    const settled = new Set(messages.flatMap((m) => (m.author === "human" ? (turnDismissed(m) ? [m.messageId] : []) : answering(m) ? (m.addressed ?? []) : [])));
    for (const m of messages) {
      if (m.author === "human" && !settled.has(m.messageId) && !own.has(m.messageId) && (previous.has(m.messageId) || unfinished?.has(sendRunId(thread, `chat:${m.messageId}`)))) open.add(m.messageId);
    }
    const mine = this.oneAsker(r, open);
    const history = recap(messages, ofChat(this.hub.db, r), { unanswered: mine, keepOpen: true });
    return { first: startedAgain(history, mine), ids: [...mine] };
  }

  /** The drafts waiting for this lead whose order says more than its title, oldest first, as a wake says a new order. */
  private waitingOrders(drafts: Workstream[]): string | undefined {
    const triggers = drafts
      .reverse()
      .filter((w) => w.source.text.trim() !== w.title.trim())
      .map((w) => ({ kind: "intent" as const, workstreamId: w.workstreamId, text: w.source.text }));
    return triggers.length === 0 ? undefined : `Orders waiting for you:\n${triggerLines(triggers).join("\n")}`;
  }

  /**
   * A session started again with no wake behind it: its recent chat, then that nothing new waits (STARTED_AGAIN), or
   * that the person's messages marked unanswered wait for an answer (a turn stopped before it answered them).
   */
  private startedAgain(r: ProjectRef): { first: string; ids: string[] } {
    const messages = this.chatRows(r);
    const open = this.oneAsker(r, this.open(r, messages));
    return { first: startedAgain(recap(messages, ofChat(this.hub.db, r), { unanswered: open, keepOpen: true }), open), ids: [...open] };
  }

  /** Whose a restart's first turn is: the asker of the messages it takes (`startedAgain`), held by their usage pause. */
  private restartPayer(r: ProjectRef): { payer?: Whose } {
    const ids = [...this.oneAsker(r, this.open(r, this.chatRows(r)))];
    const payer = ids.length ? turnPayer(this.hub, r, { kind: "unknown", unanswered: ids }) : this.ownPayer(r);
    return payer ? { payer } : {};
  }

  /** Whose the first of the requests that wait for their own turn is (own_turn.ts); undefined when none waits. */
  private ownPayer(r: ProjectRef): Whose | undefined {
    const lead = this.records.leadGet(r);
    const own = lead ? [...ownWaiting(this.hub, r, threadOf(lead))] : [];
    return own.length ? turnPayer(this.hub, r, { kind: "chat", messageIds: own }) : undefined;
  }

  /** Of a restart's open messages, the first asker's (`byAsker`): the others' stay open, and the end of its turn asks
   * for them, each in a turn of their own, on their own accounts. */
  private oneAsker(r: ProjectRef, open: ReadonlySet<string>): Set<string> {
    return new Set(byAsker(this.hub, r, [...open]).now);
  }

  /** The person's messages of `messages` (newest first) a new session is to answer: not one whose own turn waits for it. */
  private open(r: ProjectRef, messages: ChatMessage[]): Set<string> {
    const open = unanswered(messages);
    const lead = this.records.leadGet(r);
    if (lead) for (const id of ownWaiting(this.hub, r, threadOf(lead))) open.delete(id);
    return open;
  }

  /** The project's chat newest first, none held for the lead. */
  private chatRows(r: ProjectRef, queued?: ReadonlySet<string>): ChatMessage[] {
    const rows = this.hub.db.all<{ data: string }>(
      "SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 0 ORDER BY seq DESC LIMIT ?3",
      [r.machineId, r.projectId, RECENT_CHAT_ROWS],
    );
    return rows.flatMap((row) => {
      try {
        const message = JSON.parse(row.data) as ChatMessage;
        return message.turnFailed || queued?.has(message.messageId) ? [] : [message];
      } catch {
        return [];
      }
    });
  }

  /** The project's recent chat for a fresh lead session (recap.ts), the person's unanswered messages marked. */
  private recentChat(r: ProjectRef, queued?: ReadonlySet<string>): string | undefined {
    const messages = this.chatRows(r, queued);
    return recap(messages, ofChat(this.hub.db, r), { unanswered: this.open(r, messages) });
  }

  /** `ahead`: the node starts it with no turn and keeps the start text for its first message (`startAhead`). */
  /** Why moving `r`'s lead onto `targetMachine` is refused right now, if at all. */
  moveRefusal(r: ProjectRef, targetMachine?: MachineId): ToolError | undefined {
    return this.refusal(r, "moved", targetMachine);
  }

  /**
   * Why a launch of the project's lead is refused now: its bot is archived, its bots moved to fleetd cloud, or its login
   * is out of usage. A restart asks first, so a refused one never stops the turn under way.
   */
  private refusal(r: ProjectRef, what = "started", runMachine?: MachineId, options: { skipUsage?: boolean; model?: string | undefined; payer?: Whose } = {}): ToolError | undefined {
    const note = archivedNote(this.hub, r);
    if (note) return new ToolError("invalid", note.message, note.fix);
    const held = this.archived(r);
    if (held) return held;
    const wiring = leadWiring(this.hub);
    const moved = wiring.hooks.moved?.();
    if (moved !== undefined) return new ToolError("invalid", `The lead was not ${what}: ${moved}.`, "Its bots run on fleetd cloud now. To run them here again, press Undo on this workspace's banner.");
    if (this.noModel(r)) return new ToolError("invalid", `${NO_MODEL_ON}.`, `Switch one on in ${AI_SETTINGS}.`);
    if (options.skipUsage) return undefined;
    // No lead turn goes into a login fleetd knows is exhausted.
    const paused = wiring.hooks.usageGate?.(r, runMachine, options.model ?? this.launchProfile(r, runMachine ?? this.runMachineOf(r) ?? r.machineId).model, options.payer);
    return paused === undefined ? undefined : new UsageRefusal(runMachine ?? this.runMachineOf(r) ?? r.machineId, what, paused);
  }

  private async launch(
    r: ProjectRef,
    project: ProjectSummary,
    sessionGeneration: number,
    first?: FirstMessage,
    ahead = false,
    opts: { input?: LeadInput | undefined; targetMachine?: MachineId; move?: boolean; noRepo?: boolean; switching?: boolean; unanswered?: string[];
      /** A switch that cut the old session off in something no message of the person's stands for: a turn takes it up. */
      cutOff?: boolean; follow?: FollowUp | undefined;
      /** Whose account a start with nobody's message runs on: the person's whose own turn follows it (`ownFollows`). */
      next?: Whose | undefined;
      transfer?: { ids: ReadonlySet<string>; replacements: ReadonlyMap<string, string> } } = {},
  ): Promise<Lead> {
    const earlyRefusal = this.refusal(r, "started", undefined, { skipUsage: true });
    if (earlyRefusal) throw earlyRefusal;
    const wiring = leadWiring(this.hub);
    const existing = this.records.leadGet(r);
    if (existing?.removed && !opts.move) throw this.stuckError(r) ?? noLeadMachine(this.machines());
    const runMachine = opts.targetMachine ?? this.pickRunMachine(r, existing);
    // Held by the usage pause of the login its first turn runs on (its asker's, `turnPayer`), before the computer is
    // prepared; checked again below on the first turn as it goes, once the pending orders it carries are known.
    const asker = opts.next ?? (ahead ? undefined : turnPayer(this.hub, r, opts.unanswered?.length ? { kind: "unknown", unanswered: opts.unanswered } : opts.input));
    const preflight = this.refusal(r, "started", runMachine, asker ? { payer: asker } : {}) ?? this.runtimeRefusal(r, runMachine);
    if (preflight) throw preflight;
    let nodeProjectId = store(this.hub).checkoutGet(r, runMachine, "")?.nodeProjectId ?? r.projectId;
    let workspaceRoot = store(this.hub).workspaceRootOn(r, runMachine) ?? project.workspaceRoot;
    const copied = store(this.hub).checkoutGet(r, runMachine, "") !== undefined;
    // A first start prepares a recorded copy too: the machine may never have registered it.
    if (!opts.move && executors(this.hub).isConnected(runMachine) && runMachine !== r.machineId && (!copied || !existing)) {
      const prep = await prepareBotOnMachine(this.hub, r, runMachine, { refreshFolder: !copied });
      nodeProjectId = prep.nodeProjectId;
      workspaceRoot = prep.workspaceRoot;
    }
    if (typeof first === "function") first = await first(runMachine);

    // Taken before the digest is read: every intent made before it is in the first message.
    const at = isoMs(nowMs(this.hub.clock));
    const set = prompts(this.hub.db).current(r);
    // A new session's first state is clean: the old session's last wake is not this one's.
    const open = this.records.workstreamsList({ projectRef: r, state: "open", limit: 100 }).filter(work => !work.brief);
    const queuedDrafts = open.length ? writeQueue(this.hub).queuedDrafts(r, opts.transfer && existing ? threadOf(existing) : undefined) : undefined;
    // The first turn takes only its own payer's pending orders (leads/payer.ts): each other payer's wakes the lead in a
    // turn of its own, on their accounts, or waits for them (lead_wakes.ts `wakeOwed`).
    const whose: Whose = asker ?? { hub: true };
    const { text: digest, idleSince, red } = this.wakes.digestToSend(r, true, true, !opts.follow, queuedDrafts, whose);
    const unqueued = open.filter(work => !queuedDrafts?.has(work.workstreamId));
    const drafts = unqueued.filter((work) => samePayer(orderPayer(this.hub, work.workstreamId), whose));
    const othersOrders = unqueued.filter((work) => !drafts.includes(work));
    const manual = wiring.ports.oneLeadMode(runMachine);
    const noRepo = opts.noRepo ?? (project.repos ?? []).length === 0;
    const ownWork = manual && noRepo;
    const cached = cachedServed(this.hub);
    const hasCached = Object.keys(cached).length > 0;
    const served = hasCached ? cached : await refreshServed(this.hub);
    if (hasCached) void refreshServed(this.hub).catch(() => {});
    const preferred = leadProfileOf(this.hub, r, served);
    const leadProfile = this.launchProfile(r, runMachine, preferred);
    const previous = opts.switching && this.records.leadProfileGet(r);
    // Read before the launch, as the launch reads it: an edit that lands meanwhile reads as changed.
    const { name: profile, model, effort, fast, ultrafast } = leadProfile;
    const choice: Chosen = { profile, model, effort, fast, ...(ultrafast ? { ultrafast } : {}) };
    const launched = JSON.stringify(choice);
    giveRules(this.hub, r);
    const memory = Memory.of(this.hub).injected(r, true, youForLead(this.hub.db));
    // Read with the prompt that names it: a pick saved before the launch below starts the next turn fresh again.
    const pin = agentsPin(this.hub, r);
    const start = renderLeadStart(
      set,
      r,
      project.title,
      ownWork ? assistantModels(this.hub, r) : leadModels(this.hub, r, served),
      digest,
      memory.text,
      leadPeople(this.hub.db),
      ownWork ? workspaceRoot : undefined,
      gitTools(project.repos ?? []),
    );
    const launchedMs = nowMs(this.hub.clock);
    const proposed = `fleetd-lead:${r.machineId}/${r.projectId}:${sessionGeneration}:${launchedMs}` + (opts.switching ? `:${crypto.randomUUID()}` : "");
    const clientRequestId = opts.follow?.retry ?? proposed;
    const expectedSessionId = uuidFrom(`session\n${runMachine}\n${clientRequestId}`);

    let restored = false;
    if (opts.move === true && !opts.switching && executors(this.hub).isConnected(runMachine)) {
      restored = await restoreLeadTranscript(this.hub, r, runMachine, expectedSessionId, model, existing?.threadId).catch((error) => {
        console.warn(`leads: transcript restore for ${r.projectId} onto ${runMachine} failed:`, error);
        return false;
      });
    }

    let input: LeadInput = opts.input ?? { kind: "background" };
    let separateDrafts = false;
    let pendingDraft: string | undefined;
    let deferredIntents: string[] | undefined;
    let separateRecap = !!(opts.transfer && opts.switching && opts.unanswered?.length);
    let prompt: string;
    let carried: Workstream[] = [];
    if (restored) {
      prompt = leadMovedPrompt({ noRepo });
    } else {
      const separateDigest = opts.transfer && ahead && drafts.length > 0;
      prompt = separateDigest ? "" : start.first;
      const repoLines = reposBlock(r, project.repos ?? []);
      if (repoLines !== undefined) prompt = `${prompt.trimEnd()}\n\n${repoLines}`;
      // A first turn may carry several pending intents. No single one speaks for the others.
      if (drafts.length && !ahead && first?.trim() && !opts.unanswered?.length && leadGroup(this.hub, r, input)) {
        separateDrafts = true;
      } else if (drafts.length && input.kind !== "background" && (input.kind !== "order" || drafts.length !== 1 || drafts[0]!.workstreamId !== input.workstreamId)) {
        input = input.kind === "order" ? { kind: "background", continuations: [input.workstreamId] } : { kind: "unknown" };
      }
      const waiting = this.waitingOrders(drafts);
      carried = drafts.filter((work) => work.source.text.trim() !== work.title.trim() || digest.includes(`{workstreamId: "${work.workstreamId}"}`));
      if (separateDigest) {
        deferredIntents = drafts.map(draft => draft.workstreamId);
        if (drafts.length === 1 && first === undefined) pendingDraft = drafts[0]!.workstreamId;
        first = [start.first, waiting, first].filter(Boolean).join("\n\n");
        separateRecap = true;
      } else if (waiting !== undefined) prompt = `${prompt.trimEnd()}\n\n${waiting}`;
      if (opts.move === true) {
        const tail = opts.switching ? undefined : this.recentChat(r, opts.transfer?.ids);
        if (tail !== undefined) prompt = `${prompt.trimEnd()}\n\n${tail}`;
        prompt = withMoved(leadMovedPrompt({ noRepo, fresh: true }), prompt);
      }
    }
    if (opts.unanswered?.length) input = { kind: "unknown", unanswered: opts.unanswered };
    if (deferredIntents && (input.kind === "background" || input.kind === "unknown")) input = { ...input, intents: deferredIntents };
    const recovery = !ahead && first?.trim() && link(this.hub).can(runMachine, CAP_LAUNCH_AHEAD)
      ? eligibleRecovery(this.hub, r, input) : [];
    const deferred = separateDrafts || recovery.length || separateRecap ? first?.trimEnd() : undefined;
    if (first !== undefined && deferred === undefined) prompt = restored ? withMoved(prompt, first.trimEnd()) : `${prompt.trimEnd()}\n\n${first.trimEnd()}`;

    // Read before the launch: a change that lands meanwhile starts the next turn fresh again.
    let mcp: LeadMcpSet | undefined;
    try {
      mcp = { ...mcpServers(this.hub).leadSet(r), ...pin };
    } catch (error) {
      console.warn("the lead's MCP servers were not read:", error);
    }
    // The launch's first turn runs on whoever asked for it: its login's usage pause is the one that holds it. A first
    // turn deferred to a send of its own is still its turn (the session starts on its payer's account); the pending
    // drafts a launch carries ahead of it are their starters'.
    const payer = opts.next ?? (ahead ? undefined
      : turnPayer(this.hub, r, separateDrafts ? { kind: "background", continuations: drafts.map((draft) => draft.workstreamId) } : input));
    const refused = this.refusal(r, "started", runMachine, { model: choice.model, ...(payer ? { payer } : {}) });
    if (refused) throw refused;
    const follow = opts.follow;
    const checkFollow = () => {
      if (follow && !follow.current()) throw new ToolError("invalid", "This follow-up is no longer due.");
    };
    let identified = false;
    const identifyLaunch = () => {
      if (follow && !identified) {
        follow.identify(clientRequestId, runMachine);
        identified = true;
      }
    };
    checkFollow();
    const group = !ahead && deferred === undefined && (link(this.hub).can(runMachine, CAP_ROUTINE_JOINS) ? wireGroup : leadGroup)(this.hub, r, input);
    const threadId = await wiring.ports.launch(
      runMachine,
      {
        projectId: nodeProjectId,
        ...(group ? { leadGroup: group } : {}),
        ...(payer ? { payer } : {}),
        prompt,
        systemPrompt: start.system,
        profile: leadProfile.name,
        choice,
        ...(opts.switching ? { switching: true } : {}),
        runtimeMode: manual || ownWork ? "approval-required" : "full-access",
        title: [...`fleetd lead: ${project.title}`].slice(0, 80).join(""),
        // The node's launch is idempotent on the id, so the id names this launch.
        clientRequestId,
        ...(follow ? { beforeDispatch: () => {
          checkFollow();
          identifyLaunch();
          return follow.dispatched;
        } } : {}),
        ...(ahead || (deferred !== undefined && !separateDrafts) ? { ahead: true as const } : {}),
        ...(restored ? { restore: true as const } : {}),
      },
      ownWork ? "assistant" : "lead",
      r,
    );
    identifyLaunch();
    follow?.dispatched();
    // A speculative handoff launches ahead with no turn. A new pick can arrive even while the machine answers;
    // never publish the losing session, reuse its request id or give it work.
    if (this.hub.shutdown.signal.aborted) throw new ToolError("failed", "The workspace stopped during the launch.");
    const currentProject = store(this.hub).projectGet(r);
    if (!currentProject || currentProject.archivedAt !== undefined || runsOn(launched) !== runsOn(this.launchedNow(r, runMachine)) ||
        (!opts.switching && this.records.handingOff(r)) || (!opts.move && this.records.leadGet(r)?.removed)) {
      await wiring.ports.retire({ machineId: runMachine, threadId });
      throw new ToolError("failed", "The lead selection changed during launch.");
    }
    this.wakes.idleSent(r, idleSince);
    if (!ahead && !restored) redTaken(this.hub, red);
    if (mcp !== undefined) this.records.leadMcpPut(r, threadId, mcp);
    let textSha = "";
    try {
      textSha = prompts(this.hub.db).pin(set, "lead", { machineId: runMachine, projectId: r.projectId }, threadId, at,
        whole({ ...start, first: prompt }), start.system, memory);
    } catch (error) {
      // The lead runs either way; its wakes then follow the current texts.
      console.warn("lead prompts not pinned:", error);
    }
    const lead: StoredLead = { projectRef: r, threadId, threadMachine: runMachine, startedAt: at, sessionGeneration };
    // A switch's old session; a move stops its own (`moveLead`).
    const replaced = opts.switching && !opts.transfer && existing ? threadOf(existing) : undefined;
    let quiet = ahead && !opts.switching;
    this.hub.db.transaction(() => {
      if (replaced) this.records.orphanAdd(replaced.machineId, replaced.threadId, r, launchedMs);
      this.records.leadPut(lead);
      if (restored) transcriptRestored(this.hub, r, threadOf(lead));
      this.wakes.owe(othersOrders.map((work) => work.workstreamId));
      // Its own payer's orders its first message names are owed no turn any more; one it left out (a restored transcript,
      // or past the digest's cap) still is, and wakes it next (`wakeOwed` below).
      this.wakes.taken(carried.map((work) => work.workstreamId));
      opts.follow?.accepted();
      const combined = deferred !== undefined && pendingDraft && existing && writeQueue(this.hub).prependDraft(r, threadOf(existing), pendingDraft, deferred);
      if (deferred !== undefined && !combined) {
        const target = threadOf(lead);
        if (separateDrafts) bindInput(this.hub, r, target, launchRunId(runMachine, clientRequestId), { kind: "unknown" });
        const request = separateDrafts && input.kind === "chat" ? `chat:${input.messageIds[0]}` : `${clientRequestId}:first`;
        bindInput(this.hub, r, target, sendRunId(target, request), input);
        claimRecovery(this.hub, request, recovery);
        writeQueue(this.hub).firstTurn(target, deferred, request);
      } else if (!ahead) bindInput(this.hub, r, threadOf(lead), launchRunId(runMachine, clientRequestId), input);
      this.records.leadProfilePut(r, threadId, leadProfile.name, launched);
      if (opts.move && !opts.switching && opts.input?.kind === "chat") {
        const message = chat(this.hub).byId(opts.input.messageIds[0]!);
        if (message) chat(this.hub).release(chat(this.hub).setDelivery(message, "turn"));
      }
      if ((opts.transfer || opts.switching) && existing) {
        const queue = writeQueue(this.hub);
        const ids = opts.transfer ? [] : opts.unanswered ?? [];
        // With nothing unanswered and nothing cut off, the new session waits for its next message: no turn, no tokens.
        const needsTurn = !!opts.switching && !separateRecap && (ids.length > 0 || ((opts.cutOff ?? true) && chat(this.hub).held(r).length === 0));
        const carried = queue.activateLead(r, threadOf(existing), threadOf(lead), needsTurn, ids, opts.transfer?.replacements);
        if (opts.switching && !separateRecap && !carried) quiet = ahead;
      }
      if (existing && !opts.transfer && ownFollows(this.hub, r, threadOf(existing), threadOf(lead))) quiet = false;
    });
    if (replaced) this.stopReplaced(replaced);
    this.wakes.wakeOwed(r);
    this.failures.delete(projectKey(r));
    for (const f of this.movesOf(r)) this.failedMoves.delete(`${projectKey(r)}\0${f.to}`);
    // Its agents run where it does: the ones that waited for the machine it left start now.
    if (existing && threadMachineOf(existing) !== runMachine) this.hub.peek<{ retrySoon(): void }>("tasks")?.retrySoon();
    if (leadProfile.model !== preferred.model) {
      const from = (previous && profiles(this.hub).byName(previous)?.model) || preferred.model;
      chat(this.hub).activity(r, { kind: "lead", label: switchLine(from, leadProfile), source: `lead_capacity:${threadId}` });
    }
    events(this.hub).append({
      at,
      type: "lead.started",
      machineId: r.machineId,
      projectId: r.projectId,
      threadId,
      summary: `Lead of ${project.title} started (session ${sessionGeneration}${ahead ? ", ahead of its first message" : ""})`,
      // An ahead start's shape: its bot's first message starts it fresh if that changes before its first turn.
      data: {
        sessionGeneration,
        profile: leadProfile.name,
        promptRef: set.get(startPrompt(ownWork)).ref,
        textSha,
        runMachine,
        ...(restored ? { restored: true } : {}),
        ...(quiet ? { ahead: true, shape: this.shapeOf(r, project, runMachine, pin) } : {}),
      },
    });
    return this.withState(lead);
  }
}

/** Why a switch didn't go through, for the person: what happened, what still holds, and what to do. The computer's own
 * failures come with the call fleetd made, which means nothing to them. */
function switchFailure(error: unknown, was: string | undefined): string {
  const said = error instanceof Error ? error.message : String(error);
  const why = /no answer within/.test(said) ? "The computer didn't answer in time." : said.replace(/^fleetd on (\S+) refused or failed the \w+ request: /, "$1 couldn't start the new lead: ");
  let model: string | undefined;
  try {
    model = was === undefined ? undefined : (JSON.parse(was) as { model?: string }).model;
  } catch {}
  const fix = error instanceof ToolError && error.fix ? error.fix : "Check the computer and account, then select the model again.";
  return `${/[.!?]$/.test(why) ? why : `${why}.`} The lead is still on ${model ? shortName(model) : "its old model"} and its chat is kept; new messages wait for the switch. ${fix}`;
}

/** Why a move failed, for the person: the machine's own words on one line, with no login a clone address may carry. */
function moveFailure(error: unknown): string {
  const said = error instanceof Error ? error.message : String(error);
  const line = said.replace(/^fleetd on \S+ refused or failed the \w+ request: /, "").replace(/\/\/[^/@\s]+@/g, "//").replace(/\s+/g, " ");
  return line.trim().replace(/\.+$/, "").slice(0, 200);
}

/** What a lead session launched on (`launchedNow`) runs: its model, effort and fast mode, without the profile's name. */
function runsOn(launched: string): string {
  try {
    const { model, effort, fast, ultrafast } = JSON.parse(launched) as { model?: string | null; effort?: string; fast?: boolean; ultrafast?: boolean };
    return JSON.stringify({ model: model ?? null, effort, fast, ...(ultrafast === true ? { ultrafast } : {}) });
  } catch {
    return launched;
  }
}

/** The hub's leads area: `leads(hub).get(r)`, `leads(hub).list()`. */
export const leads = (hub: Hub) => hub.area("leads", (h) => new Leads(h));

/** The profile the project's current lead session started on (records.rs `lead_profile_get`). */
export const leadProfile = (hub: Hub, r: ProjectRef) => leads(hub).records.leadProfileGet(r);

/**
 * Why no machine can run a lead, as the refusal that holds the message: its first sentence is what the chat says. No
 * model connected where a machine is online is said as that, never as no machine online.
 */
export function noLeadMachine(machines: readonly LeadMachine[]): ToolError {
  if (leadBlocker(machines) === "model") {
    return new ToolError(
      "machine_offline",
      `${CONNECT_MODEL}.`,
      `Sign in to a model in ${AI_SETTINGS}; the lead starts and your message goes in by itself then.`,
    );
  }
  return new ToolError(
    "machine_offline",
    "No machine is online to run this bot's lead.",
    "Start fleetd on a machine that takes agents; the lead starts once one is online.",
  );
}
