// One lead per project: a thread on the project's machine, started with the lead
// prompt plus the digest. A project with no repo's lead does its own work, from `assistant.start` in the assistant
// role; no lead starts while its project is archived. `leads(hub)` is the area other areas read: `get` (a Lead with
// its state off its thread), `list`, and `leadProfile`.
import type { ChatMessage, Lead, Profile, ProjectRef, ProjectSummary, ThreadRef, UsageParked } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { brokenConnectionWake } from "../chat/lead_text.ts";
import { leadMoved } from "../claude_accounts/index.ts";
import { threadOffClaude } from "../executor/sessions.ts";
import { Memory, youForLead } from "../memory/index.ts";
import { connectedSplit, type LeadMcpSet, mcpServers, newSince } from "../mcp_servers/index.ts";
import { leadPeople } from "../people/store.ts";
import { leadModels, leadProfileOf, picks } from "../projects/picks.ts";
import { refreshServed } from "../projects/served.ts";
import { profiles, runsOnLabel } from "../projects/profiles.ts";
import { prompts } from "../prompts/store.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { archivedNote, LeadWakes, triggerLines } from "./lead_wakes.ts";
import { leadState } from "./lead_state.ts";
import { leadWiring } from "./ports.ts";
import { renderLeadStart, reposBlock, startPrompt, whole } from "./prompt.ts";
import { recap, startedAgain, unanswered } from "./recap.ts";
import { LeadRecords, type StoredLead } from "./records.ts";
import { ofChat } from "./zone.ts";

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
const RECENT_CHAT_ROWS = 200;
/**
 * How long a person's Restart lead waits for the turn it stopped to end and the chat to follow that end (its closing
 * reply stamped, its working state cleared) before the new session takes over: past it, the new session starts anyway.
 */
const SETTLE_MS = 10_000;

const threadKey = (t: ThreadRef) => `${t.machineId}/${t.threadId}`;
const projectKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

export class Leads {
  readonly records: LeadRecords;
  readonly wakes: LeadWakes;
  /** The usage area's hook (Rust `LeadHooks::parked_of`): none until it sets one. */
  parkedOf: ParkedOf = (thread) => leadWiring(this.hub).hooks.parkedOf?.(thread);
  /** Serializes start and restart, so two concurrent calls for one project launch one thread. */
  private lock: Promise<void> = Promise.resolve();
  /** Set once this process marked the leads for its own restart: the switches are the next hub process's to make. */
  private restarting = false;
  /** SETTLE_MS, which a test shortens. */
  settleMs = SETTLE_MS;
  /** A restart waiting for a stopped turn's end to be followed, by thread (`runEnded`). */
  private readonly ending = new Map<string, () => void>();
  /** Projects whose next restart starts its lead with no turn: it waits for the person's next message. */
  private readonly waitsForMessage = new Set<string>();
  /** Whether each lead session a restart started began with no turn, by its thread (`startedQuiet`). */
  private readonly quietStarts = new Map<string, boolean>();

  constructor(private readonly hub: Hub) {
    this.records = new LeadRecords(hub.db);
    this.wakes = new LeadWakes(hub);
    this.wakes.freshIfDue = async (r, first) => (await this.freshIfDue(r, first)) !== undefined;
  }

  private async locked<T>(f: () => Promise<T>): Promise<T> {
    const before = this.lock;
    let done!: () => void;
    this.lock = new Promise((resolve) => (done = resolve));
    await before;
    try {
      return await f();
    } finally {
      done();
    }
  }

  /** The project's lead with its state, or undefined when it has none. */
  get(r: ProjectRef): Lead | undefined {
    const lead = this.records.leadGet(r);
    return lead ? this.withState(lead) : undefined;
  }

  /** Every project's lead, by machine and project. */
  list(): Lead[] {
    return this.records.leadsList().map((l) => this.withState(l));
  }

  withState(lead: StoredLead): Lead {
    const ref = { machineId: lead.projectRef.machineId, threadId: lead.threadId };
    const thread = store(this.hub).threadGet(ref)?.thread;
    const parked = this.parkedOf(ref);
    const gone = store(this.hub).projectGet(lead.projectRef) === undefined;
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
    return this.locked(async () => {
      const ahead = this.aheadUnrun(r);
      return ahead ? this.launch(r, this.projectOf(r), ahead.lead.sessionGeneration + 1) : (this.get(r) ?? lead);
    });
  }

  private startWith(r: ProjectRef, first?: string): Promise<{ lead: Lead; launched: boolean }> {
    return this.locked(async () => {
      this.refuseArchived(r);
      const held = this.archived(r);
      if (held) throw held;
      const existing = this.records.leadGet(r);
      if (existing) return { lead: this.withState(existing), launched: false };
      return { lead: await this.launch(r, this.projectOf(r), 0, first), launched: true };
    });
  }

  /**
   * Starts a new bot's lead with no turn, so its first message finds it ready: its computer comes up and claude waits,
   * and the start text this launch builds goes in with that message (the node keeps it). Says nothing when it can't
   * start: the first message then starts the lead as it would have. A lead the bot already has is left as it is.
   */
  async startAhead(r: ProjectRef): Promise<void> {
    try {
      await this.locked(async () => {
        if (this.records.leadGet(r) || this.archived(r)) return;
        await this.launch(r, this.projectOf(r), 0, undefined, true);
      });
    } catch (error) {
      console.info(`the lead of ${r.machineId}/${r.projectId} was not started ahead; its first message starts it: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Starts the project's lead for its waiting orders; `first`, the chat message that starts it, ends its first message. */
  async autoStart(r: ProjectRef, first?: string): Promise<AutoStart> {
    try {
      this.refuseArchived(r);
      const held = this.archived(r);
      if (held) return heldBy(held);
      const lead = this.get(r);
      if (lead) return { kind: "running", lead };
      const out = await this.startWith(r, first);
      return out.launched ? { kind: "started", lead: out.lead } : { kind: "running", lead: out.lead };
    } catch (error) {
      // Every refusal holds the message, as Rust's `LeadError`: an executor's or store's too.
      return heldBy(error instanceof ToolError ? error : new ToolError("failed", error instanceof Error ? error.message : String(error)));
    }
  }

  /** Starts the lead of each project on `machineId` that has orders waiting as drafts and no lead. */
  async startWaiting(machineId: string): Promise<void> {
    for (const project of store(this.hub).projectsShown(machineId)) {
      const r = { machineId: project.machineId, projectId: project.projectId };
      if (this.records.leadGet(r)) continue;
      const open = this.records.workstreamsList({ projectRef: r, state: "open", limit: 100 });
      if (open.every((w) => w.brief !== undefined)) continue;
      const out = await this.autoStart(r);
      if (out.kind === "held") console.info(`waiting orders: the lead of ${project.title} still not started: ${out.error.message}`);
    }
  }

  /**
   * A fresh lead thread from the current digest and the chat's tail; bumps `sessionGeneration`. The old thread stays
   * on the node.
   */
  restart(r: ProjectRef): Promise<Lead> {
    return this.locked(async () => {
      const existing = this.records.leadGet(r);
      if (!existing) throw new ToolError("not_found", `Bot ${r.projectId} on ${r.machineId} has no lead to restart.`, "Call lead_start first.");
      return this.launch(r, this.projectOf(r), existing.sessionGeneration + 1, this.startedAgain(r));
    });
  }

  /** The project's lead and when its thread last moved, while it is idle or its node no longer has the thread (gone). */
  private idle(r: ProjectRef): { lead: StoredLead; since?: number; gone?: true } | undefined {
    const lead = this.records.leadGet(r);
    if (!lead) return undefined;
    const thread = store(this.hub).threadGet({ machineId: r.machineId, threadId: lead.threadId })?.thread;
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
    return this.idle(r) !== undefined || store(this.hub).threadGet({ machineId: r.machineId, threadId: lead.threadId })?.thread.status === "failed";
  }

  /** Whether the lead is idle and has been since before LEAD_FRESH_AFTER, or its thread is gone: its prompt cache is gone. */
  cold(r: ProjectRef): boolean {
    const idle = this.idle(r);
    if (idle?.gone) return true;
    return idle?.since !== undefined && nowMs(this.hub.clock) - idle.since > LEAD_FRESH_AFTER_MS;
  }

  /** While the lead is idle and its MCP servers differ from those its session started with: before and now. */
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
    return JSON.stringify(before) !== JSON.stringify(now) && this.idle(r) ? { before, now } : undefined;
  }

  private leadSet(r: ProjectRef): LeadMcpSet {
    return mcpServers(this.hub).leadSet(r);
  }

  /**
   * While no turn of the lead's runs (idle, or its last one failed: a turn Claude refused for its sign-in leaves its
   * thread failed) and it would launch now on another Claude account than its session did (a key saved since).
   */
  private accountMoved(r: ProjectRef): boolean {
    const lead = this.records.leadGet(r);
    if (!lead) return false;
    // A lead on Antigravity or OpenAI runs on that provider's accounts, which Claude's changes don't move.
    const thread = { machineId: r.machineId, threadId: lead.threadId };
    return this.settled(r) && !threadOffClaude(this.hub, thread) && leadMoved(this.hub.db, r, lead.threadId);
  }

  /**
   * Whether the lead's next turn starts a fresh session: it is cold, its MCP servers changed, its Claude account moved,
   * its profile switch is due, or it was started ahead on what its bot has changed since.
   */
  freshDue(r: ProjectRef): boolean {
    return this.cold(r) || this.mcpChanged(r) !== undefined || this.accountMoved(r) || this.switchReady(r) || this.aheadStale(r);
  }

  /** What a lead's start hangs on besides the digest: whether it does its own work (no repo), and its bot's repos. */
  private shapeOf(r: ProjectRef, project: ProjectSummary): string {
    const ownWork = leadWiring(this.hub).ports.oneLeadMode(r.machineId) && (project.repos ?? []).length === 0;
    return JSON.stringify({ ownWork, repos: reposBlock(r, project.repos ?? []) ?? null });
  }

  /** The project's lead while its session was started ahead (`startAhead`) and hasn't run a turn, and what it was
   * started on (`shapeOf`). */
  private aheadUnrun(r: ProjectRef): { lead: StoredLead; shape: string } | undefined {
    const lead = this.records.leadGet(r);
    if (!lead) return undefined;
    const started = this.hub.db.all<{ shape: string | null }>(
      `SELECT json_extract(data, '$.data.shape') AS shape FROM events
       WHERE type = 'lead.started' AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 ORDER BY seq DESC LIMIT 1`,
      [r.machineId, lead.threadId],
    )[0];
    if (started?.shape == null) return undefined;
    const ran = this.hub.db.all<{ n: number }>(
      `SELECT 1 AS n FROM events WHERE type IN ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted')
       AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 LIMIT 1`,
      [r.machineId, lead.threadId],
    );
    return ran.length > 0 ? undefined : { lead, shape: started.shape };
  }

  /**
   * A lead started ahead that hasn't run a turn, whose bot's repos changed since its start was built, as repos a new
   * bot's dialog adds after making it do: that start says the wrong repos (and maybe the wrong role).
   */
  private aheadStale(r: ProjectRef): boolean {
    const ahead = this.aheadUnrun(r);
    const project = ahead && store(this.hub).projectGet(r);
    return project !== undefined && ahead!.shape !== this.shapeOf(r, project);
  }

  /** What the project's lead session started now is launched with: its lead profile's name, model, effort and fast mode. */
  private launchedNow(r: ProjectRef): string {
    const store_ = profiles(this.hub);
    const { profile, model, effort, fast } = store_.chosen(leadProfileOf(this.hub, r).name);
    return JSON.stringify({ profile, model: model ?? null, effort, fast });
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
      this.records.leadSwitchSet(lead.projectRef, true);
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
    const refused = this.refusal(r, "restarted");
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
    return !this.restarting && this.records.leadSwitchDue(r) && this.settled(r) && this.switchWanted(r);
  }

  /** A marked lead still has a reason to start again: its profile changed since its session started, or a person asked. */
  private switchWanted(r: ProjectRef): boolean {
    return this.records.leadRestartAsked(r) || this.profileChanged(r);
  }

  /**
   * A lead marked by `markProfileSwitches` starts again on its current profile, as `restart` does: it keeps its chat,
   * memory and open orders. One that is mid-turn stays marked until its turn ends, unless a person asked: then its turn
   * is stopped (or its stalled thread left) and it starts now. One whose profile is the one it runs on again (and no
   * person asked), or whose project is gone or archived, is unmarked.
   */
  async switchIfDue(r: ProjectRef): Promise<Lead | undefined> {
    const first = await this.locked(() => this.switchStep(r));
    if (first === undefined) return undefined;
    if ("lead" in first) return first.lead;
    // Outside the lock, which every bot's lead start takes: one bot's stopped turn holds up no other bot.
    await this.stopped(first.stop);
    const then = await this.locked(() => this.switchStep(r, first.stop.threadId));
    return then !== undefined && "lead" in then ? then.lead : undefined;
  }

  /**
   * `switchIfDue`'s step under the lock: the new session, nothing, or the thread whose turn a person's Restart lead stops
   * first. `stopped`: the thread whose turn was stopped since, which is no longer waited on.
   */
  private async switchStep(r: ProjectRef, stopped?: string): Promise<{ lead: Lead } | { stop: ThreadRef } | undefined> {
    if (this.restarting || !this.records.leadSwitchDue(r)) return undefined;
    const project = store(this.hub).projectGet(r);
    if (!project || project.archivedAt !== undefined || !this.switchWanted(r)) {
      this.records.leadSwitchSet(r, false);
      return undefined;
    }
    const lead = this.records.leadGet(r)!;
    if (this.records.leadRestartAsked(r)) {
      // A launch refused since the ask (archived, moved, out of usage) stops nothing: the ask is dropped.
      const refused = this.refusal(r, "restarted");
      if (refused) {
        this.records.leadSwitchSet(r, false);
        throw refused;
      }
      // A person's Restart lead stops the turn under way first; while its machine can't, it stays marked.
      const ref = { machineId: r.machineId, threadId: lead.threadId };
      const thread = store(this.hub).threadGet(ref)?.thread;
      if (lead.threadId !== stopped && thread && !thread.stale && (thread.status === "running" || thread.status === "waiting")) return { stop: ref };
    } else if (!this.settled(r)) return undefined;
    // Its first turn reads the chat it carries on, as `freshIfDue`'s does: a start with the digest alone left a lead with
    // nothing to answer, and it made up a message from the person (W787).
    // One started again with no turn (`switchSoon`'s waitForMessage): its claude waits, and what it carries on reads goes in
    // with the next message, as a lead started ahead. Not while a message of the person's waits for an answer (one sent
    // into the turn that never ended): a turn takes it now, or nothing would.
    const key = projectKey(r);
    const ahead = this.waitsForMessage.delete(key) && unanswered(this.chatRows(r)).size === 0;
    const started = await this.launch(r, project, lead.sessionGeneration + 1, this.startedAgain(r), ahead);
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
  freshIfDue(r: ProjectRef, first: string): Promise<Lead | undefined> {
    return this.locked(async () => {
      const changed = this.mcpChanged(r);
      const existing = this.records.leadGet(r);
      if (!existing || (!changed && !this.cold(r) && !this.accountMoved(r) && !this.switchReady(r) && !this.aheadStale(r))) return undefined;
      const project = this.projectOf(r);
      // The old session's last wake stays until the new one is launched: a failed start leaves the lead as it was.
      const chatTail = this.recentChat(r);
      const text = chatTail === undefined ? first.trim() : `${chatTail}\n\n${first.trim()}`;
      const lead = await this.launch(r, project, existing.sessionGeneration + 1, text);
      if (changed) {
        const names = newSince(changed.now, changed.before);
        // Working connections pass as a transient status + Activity; broken ones also wake the lead with the facts.
        const { working, broken } = connectedSplit(names, mcpServers(this.hub).failedFor(r));
        if (working.length > 0) {
          try {
            const label = working.length === 1 ? `Connected ${working[0]}` : `Connected ${working.join(", ")}`;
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
              label: `${b.name} isn't working`,
              detail: b.why ? `Its last Test failed (${b.why}). Fix it in Connections and pass Test again.` : "Its last Test failed. Fix it in Connections and pass Test again.",
            });
            this.wakes.trigger(r, { kind: "line", line: "event", text: brokenConnectionWake(b.name, b.why || "its last Test failed") });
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
   * (its lead switches to it with `switchAtIdle`); undefined drops the bot's own, back to the workspace's. A name no
   * profile has is refused. Returns the profile its lead starts on now.
   */
  setLeadProfile(r: ProjectRef, title: string, name: string | undefined): Profile {
    const store_ = profiles(this.hub);
    const picked = name === undefined ? undefined : store_.byName(name);
    if (name !== undefined && picked === undefined) {
      throw new ToolError("invalid", `No profile is named ${name}.`, "Pick its model on the bot's Models instead.");
    }
    picks(this.hub).set(r, "leads", picked && { model: picked.model, ...(picked.fast ? { fast: true as const } : {}), reasoning: picked.effort });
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

  /**
   * After a bot's own lead pick changed (`setLeadProfile`), or the hub's lead profile (`switchChangedAtIdle`): its
   * lead, when its profile now differs from the one its session runs on, switches by itself at its next idle moment
   * (decision leads.bot-model-pick-switches-at-idle; the cloud's D512): now when idle or its last turn failed, else once
   * its turn ends. A pick
   * back to the profile it runs on is unmarked by `switchIfDue`. A person's Restart lead already asked stays asked.
   */
  async switchAtIdle(r: ProjectRef): Promise<void> {
    if (!this.records.leadGet(r)) return;
    if (this.profileChanged(r) && !this.records.leadRestartAsked(r)) this.records.leadSwitchSet(r, true);
    await this.switchIfDue(r).catch((error) => console.info(`lead profile switch: ${r.projectId} on ${r.machineId} waits: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * After the hub's lead profile changed (another picked, edited or deleted): every lead it reaches switches at its
   * next idle moment (`switchAtIdle`), one bot after another. A lead on its bot's own pick is left as it is.
   */
  async switchChangedAtIdle(): Promise<void> {
    for (const lead of this.records.leadsList()) await this.switchAtIdle(lead.projectRef);
  }

  /** The drafts waiting for this lead whose order says more than its title, oldest first, as a wake says a new order. */
  private waitingOrders(r: ProjectRef): string | undefined {
    const open = this.records.workstreamsList({ projectRef: r, state: "open", limit: 100 });
    const triggers = open
      .reverse()
      .filter((w) => w.brief === undefined && w.source.text.trim() !== w.title.trim())
      .map((w) => ({ kind: "intent" as const, workstreamId: w.workstreamId, text: w.source.text }));
    return triggers.length === 0 ? undefined : `Orders waiting for you:\n${triggerLines(triggers).join("\n")}`;
  }

  /**
   * A session started again with no wake behind it: its recent chat, then that nothing new waits (STARTED_AGAIN), or
   * that the person's messages marked unanswered wait for an answer (a turn stopped before it answered them).
   */
  private startedAgain(r: ProjectRef): string {
    const messages = this.chatRows(r);
    const open = unanswered(messages);
    return startedAgain(recap(messages, ofChat(this.hub.db, r), { unanswered: open }), open);
  }

  /** The project's chat newest first, none held for the lead. */
  private chatRows(r: ProjectRef): ChatMessage[] {
    const rows = this.hub.db.all<{ data: string }>(
      "SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 0 ORDER BY seq DESC LIMIT ?3",
      [r.machineId, r.projectId, RECENT_CHAT_ROWS],
    );
    return rows.flatMap((row) => {
      try {
        return [JSON.parse(row.data) as ChatMessage];
      } catch {
        return [];
      }
    });
  }

  /** The project's recent chat for a fresh lead session (recap.ts), the person's unanswered messages marked. */
  private recentChat(r: ProjectRef): string | undefined {
    const messages = this.chatRows(r);
    return recap(messages, ofChat(this.hub.db, r), { unanswered: unanswered(messages) });
  }

  /** `ahead`: the node starts it with no turn and keeps the start text for its first message (`startAhead`). */
  /**
   * Why a launch of the project's lead is refused now: its bot is archived, its bots moved to fleetd cloud, or its login
   * is out of usage. A restart asks first, so a refused one never stops the turn under way.
   */
  private refusal(r: ProjectRef, what = "started"): ToolError | undefined {
    const note = archivedNote(this.hub, r);
    if (note) return new ToolError("invalid", note.message, note.fix);
    const held = this.archived(r);
    if (held) return held;
    const wiring = leadWiring(this.hub);
    const moved = wiring.hooks.moved?.();
    if (moved !== undefined) return new ToolError("invalid", `The lead was not ${what}: ${moved}.`, "Its bots run on fleetd cloud now. To run them here again, press Undo on this workspace's banner.");
    // No lead turn goes into a login fleetd knows is exhausted.
    const paused = wiring.hooks.usageGate?.(r);
    if (paused !== undefined) {
      return new ToolError(
        "invalid",
        `The lead was not ${what}: ${paused}.`,
        "It goes on by itself at the reset. Once the login has capacity, the human can press Resume at the end of the \"Blocked: …\" line above the message box in the paused bot's chat.",
      );
    }
    return undefined;
  }

  private async launch(r: ProjectRef, project: ProjectSummary, sessionGeneration: number, first?: string, ahead = false): Promise<Lead> {
    const refused = this.refusal(r);
    if (refused) throw refused;
    const wiring = leadWiring(this.hub);
    // Taken before the digest is read: every intent made before it is in the first message.
    const at = isoMs(nowMs(this.hub.clock));
    const set = prompts(this.hub.db).current(r);
    // A new session's first state is clean: the old session's last wake is not this one's.
    const { text: digest, idleSince } = this.wakes.digestToSend(r, true);
    const manual = wiring.ports.oneLeadMode(r.machineId);
    const ownWork = manual && (project.repos ?? []).length === 0;
    const store_ = profiles(this.hub);
    const served = await refreshServed(this.hub);
    const leadProfile = leadProfileOf(this.hub, r, served);
    // Read before the launch, as the launch reads it: an edit that lands meanwhile reads as changed.
    const launched = this.launchedNow(r);
    const before = this.records.leadLaunchedGet(r);
    const start = renderLeadStart(
      set,
      r,
      project.title,
      ownWork ? "" : leadModels(this.hub, r, served),
      digest,
      Memory.of(this.hub).injected(r, true, youForLead(this.hub.db)),
      leadPeople(this.hub.db),
      ownWork ? project.workspaceRoot : undefined,
    );
    let prompt = start.first;
    const repos = reposBlock(r, project.repos ?? []);
    if (repos !== undefined) prompt = `${prompt.trimEnd()}\n\n${repos}`;
    const waiting = this.waitingOrders(r);
    if (waiting !== undefined) prompt = `${prompt.trimEnd()}\n\n${waiting}`;
    if (first !== undefined) prompt = `${prompt.trimEnd()}\n\n${first.trimEnd()}`;
    const launchedMs = nowMs(this.hub.clock);
    // Read before the launch: a change that lands meanwhile starts the next turn fresh again.
    let mcp: LeadMcpSet | undefined;
    try {
      mcp = this.leadSet(r);
    } catch (error) {
      console.warn("the lead's MCP servers were not read:", error);
    }
    const threadId = await wiring.ports.launch(
      r.machineId,
      {
        projectId: r.projectId,
        prompt,
        systemPrompt: start.system,
        profile: leadProfile.name,
        runtimeMode: manual || ownWork ? "approval-required" : "full-access",
        title: [...`fleetd lead: ${project.title}`].slice(0, 80).join(""),
        // The node's launch is idempotent on the id, so the id names this launch.
        clientRequestId: `fleetd-lead:${r.machineId}/${r.projectId}:${sessionGeneration}:${launchedMs}`,
        ...(ahead ? { ahead: true as const } : {}),
      },
      ownWork ? "assistant" : "lead",
    );
    this.wakes.idleSent(r, idleSince);
    if (mcp !== undefined) this.records.leadMcpPut(r, threadId, mcp);
    let textSha = "";
    try {
      textSha = prompts(this.hub.db).pin(set, "lead", r, threadId, at, whole({ ...start, first: prompt }));
    } catch (error) {
      // The lead runs either way; its wakes then follow the current texts.
      console.warn("lead prompts not pinned:", error);
    }
    const lead: StoredLead = { projectRef: r, threadId, startedAt: at, sessionGeneration };
    this.records.leadPut(lead);
    // Its lane names the profile this session runs on, not a later pick.
    this.records.leadProfilePut(r, threadId, leadProfile.name, launched);
    // A new model is recorded as transient status + Activity; a fresh session on the same one is not.
    if (before !== undefined && runsOn(before) !== runsOn(launched)) {
      try {
        const { model, effort, fast } = store_.chosen(leadProfile.name);
        chat(this.hub).activity(r, { kind: "lead", label: `Restarted on ${runsOnLabel({ model, effort, fast })}` });
      } catch (error) {
        console.warn("the lead's new profile was not recorded:", error);
      }
    }
    events(this.hub).append({
      at,
      type: "lead.started",
      machineId: r.machineId,
      projectId: r.projectId,
      threadId,
      summary: `Lead of ${project.title} started (session ${sessionGeneration}${ahead ? ", ahead of its first message" : ""})`,
      // An ahead start's shape: its bot's first message starts it fresh if that changes before its first turn.
      data: { sessionGeneration, profile: leadProfile.name, promptRef: set.get(startPrompt(ownWork)).ref, textSha, ...(ahead ? { ahead: true, shape: this.shapeOf(r, project) } : {}) },
    });
    return this.withState(lead);
  }
}

/** What a lead session launched on (`launchedNow`) runs: its model, effort and fast mode, without the profile's name. */
function runsOn(launched: string): string {
  try {
    const { model, effort, fast } = JSON.parse(launched) as { model?: string | null; effort?: string; fast?: boolean };
    return JSON.stringify({ model: model ?? null, effort, fast });
  } catch {
    return launched;
  }
}

/** The hub's leads area: `leads(hub).get(r)`, `leads(hub).list()`. */
export const leads = (hub: Hub) => hub.area("leads", (h) => new Leads(h));

/** The profile the project's current lead session started on (records.rs `lead_profile_get`). */
export const leadProfile = (hub: Hub, r: ProjectRef) => leads(hub).records.leadProfileGet(r);

