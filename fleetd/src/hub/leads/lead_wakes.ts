// Wakes to a lead: triggers for one lead are debounced and coalesced into a
// single message, the code-rendered digest then one event line per trigger (`events`).
import { confirmAsk, setFact } from "../chat/asks.ts";
import { chat } from "../chat/index.ts";
import { state as tellChat } from "../chat/flow.ts";
import type { ProjectRef, ThreadRef, Workstream } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { digestLines as checklistLines } from "../checklist/index.ts";
import { dispatchFollowUp, type FollowUp } from "../checklist/follow_up.ts";
import { prompts, type PromptSet } from "../prompts/store.ts";
import { writeQueue } from "../queue/index.ts";
import * as repos from "../repos/store.ts";
import { digestLine as steerLine } from "../steer/index.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs } from "../store/time.ts";
import { RedDeferred, type RedNotice, redNotices, redPending, redTaken, withoutRed } from "../train/main_red.ts";
import { idleLine, renderLeadDigest, type WorkstreamFacts } from "./digest.ts";
import { renderEvent } from "./events.ts";
import { taskOrder } from "../chat/about.ts";
import { sendRunId, turnRefusal } from "../executor/sessions.ts";
import { executors } from "../executor/index.ts";
import { failedDispatch, finishRecovery, resolveRecovery } from "./recovery.ts";
import { bindInput, fromMail, localOrder, replaceUnsentInput, type LeadInput } from "./inputs.ts";
import { leadState } from "./lead_state.ts";
import { decisionsInProject, leadWiring, openRequests } from "./ports.ts";
import { LeadRecords, threadOf, workstreamNumber } from "./records.ts";
import { byAsker, current as threadPayer, orderPayer, samePayer, turnPayer } from "./payer.ts";
import type { Whose } from "../claude_accounts/index.ts";
import { incidentStalls } from "./incident.ts";
import { recoveryLines, stalledLines, withRecovery } from "./stalled.ts";
import { quiet as isQuiet, type Trigger } from "../api/leads.ts";
import { ORDER_LINES, OWED_LINE, wakeFacts } from "./owed_rules.ts";
import { asksToGo, askTaken } from "./owed.ts";
import { proofOn } from "./steps.ts";
import { personalComputerDigestLine } from "../personal_computers/index.ts";

/** The trigger's kind as `lead.woken` lists it. */
const triggerKind = (t: Trigger) => (t.kind === "intent" ? "intent" : t.line);

export const WAKE_DEBOUNCE_MS = 10_000;
/** A steady trigger stream still wakes the lead this long after the first pending trigger. */
export const WAKE_MAX_WAIT_MS = 60_000;
/** How long a wake to an idle lead still waits for what comes right behind it. */
export const WAKE_COALESCE_MS = 5_000;
/** The longest order said in one line, as the order event quotes it. */
const ORDER_LINE = 300;

/** One event line per trigger, in the order they came. */
export function triggerLines(triggers: Trigger[]): string[] {
  return triggers.map((t) => {
    if (t.kind === "line" && t.cutOff?.messageIds?.length) {
      return `${t.text} Answer the still-open messages ${t.cutOff.messageIds.map((id) => `[${id}]`).join(" ")} by id.`;
    }
    if (t.kind === "line") return t.text;
    if (t.text.includes("\n") || [...t.text].length > ORDER_LINE) {
      // An order that says more than a line goes in whole: the one line would cut it.
      const body = t.text
        .trim()
        .split("\n")
        .map((l) => `  ${l}`.trimEnd());
      return `- new order ${t.workstreamId}, in full:\n${body.join("\n")}`;
    }
    return renderEvent({ kind: "order", workstream: t.workstreamId, text: t.text });
  });
}

export const renderWake = (set: PromptSet, digest: string, triggers: Trigger[]) => set.render("lead.wake", { state: digest, events: triggerLines(triggers).join("\n") });

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

type Pending<T> = { entry: number; items: T[]; generation: number; firstMs: number; nowAtMs?: number };

/**
 * Coalesces items per key: a key flushes once no new item arrived for `debounce`, or `maxWait` after its first pending
 * item, or `coalesce` after an item pushed with `now` unless the key flushed within `debounce`. Timers are never
 * cancelled: a superseded one wakes, sees a newer generation and does nothing.
 */
export class Debouncer<T> {
  private readonly pending = new Map<string, Pending<T>>();
  private readonly flushed = new Map<string, number>();
  private nextEntry = 0;

  constructor(
    private readonly now: () => number,
    private readonly debounceMs: number,
    private readonly maxWaitMs: number,
    private readonly coalesceMs: number,
    private readonly sleep: Sleep = realSleep,
  ) {}

  push(key: string, item: T, now: boolean, flush: (key: string, items: T[]) => Promise<void> | void): void {
    const at = this.now();
    const last = this.flushed.get(key);
    const quiet = last === undefined || at - last >= this.debounceMs;
    let p = this.pending.get(key);
    if (!p) {
      p = { entry: this.nextEntry++, items: [], generation: 0, firstMs: at };
      this.pending.set(key, p);
    }
    p.items.push(item);
    p.generation += 1;
    if (now && quiet && p.nowAtMs === undefined) p.nowAtMs = at + this.coalesceMs;
    // The quiet window, cut short so the latest timer never sleeps past the max-wait deadline.
    const due = p.nowAtMs ?? at + this.debounceMs;
    const delay = Math.max(Math.min(due, p.firstMs + this.maxWaitMs) - at, 0);
    const { entry, generation } = p;
    void this.sleep(delay).then(async () => {
      const cur = this.pending.get(key);
      if (!cur || cur.entry !== entry || cur.generation !== generation) return;
      this.flushed.set(key, this.now());
      this.pending.delete(key);
      await flush(key, cur.items);
    });
  }

  /** Adds `item` to the flush already pending for `key`, without moving its time; hands it back when none is. */
  join(key: string, item: T): T | undefined {
    const p = this.pending.get(key);
    if (!p) return item;
    p.items.push(item);
    return undefined;
  }

  /** Takes the items `drop` matches out of the flush pending for `key`, without moving its time. */
  drop(key: string, drop: (item: T) => boolean): void {
    const p = this.pending.get(key);
    if (p) p.items = p.items.filter((i) => !drop(i));
  }

  hasPending(key: string, match?: (item: T) => boolean): boolean {
    const p = this.pending.get(key);
    if (!p) return false;
    return match ? p.items.some(match) : true;
  }
}

const keyOf = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** `workstreams.payer_turn` of an order a turn of its payer's owes the lead (`wakeOwed`); a waiting line's text says it too. */
const OWED = "owed";
/** `payer_turn` of an order a queued send carries, until it's delivered (`delivered`); dropped undelivered, it's owed again. */
const QUEUED = "queued:";
/** Queued send `request` was delivered: the orders it kept owed reached their payer's turn. The queue calls it in the
 * transaction that takes the write, so no wake sees the write gone with its orders still marked. */
export const queuedDelivered = (hub: Hub, request: string): void => {
  hub.db.conn.query("UPDATE workstreams SET payer_turn = NULL WHERE payer_turn = ?1").run(`${QUEUED}${request}`);
};
/** Queued send `request` to `thread` was dropped undelivered (by its time or refused): every order it carried is owed
 * again, even one another queued write also carries (whose delivery must not clear this one's debt). The queue calls it in
 * the transaction that takes the write, so a restart can't skip it. An order already owed or waiting for an account keeps
 * its marker, so its waiting line isn't posted again. */
export const queuedDropped = (hub: Hub, thread: ThreadRef, request: string): void => {
  const row = hub.db.all<{ owes: string | null }>(
    "SELECT owes FROM lead_run_inputs WHERE thread_machine = ?1 AND thread_id = ?2 AND run_id = ?3",
    [thread.machineId, thread.threadId, sendRunId(thread, request)],
  )[0];
  for (const id of JSON.parse(row?.owes ?? "[]") as string[]) {
    hub.db.conn.query("UPDATE workstreams SET payer_turn = ?1 WHERE n = ?2 AND state = 'open' AND (payer_turn IS NULL OR substr(payer_turn, 1, ?3) = ?4)")
      .run(OWED, workstreamNumber(id), QUEUED.length, QUEUED);
  }
};
const payerTurn = (hub: Hub, id: string) =>
  hub.db.all<{ t: string | null }>("SELECT payer_turn AS t FROM workstreams WHERE n = ?1", [workstreamNumber(id)])[0]?.t ?? undefined;
/** Whether trigger `t` says order `id` to the lead itself (its ask, or `wakeOwed`'s line for it): its sending is the
 * only thing that clears the order's `payer_turn`. Another line of the order (an agent's result) never does. */
const carries = (t: Trigger, id?: string) =>
  t.workstreamId !== undefined && (id === undefined || t.workstreamId === id) && (t.kind === "intent" || (t.kind === "line" && t.owedTurn === true));
const refOf = (key: string): ProjectRef => {
  const at = key.indexOf("/");
  return { machineId: key.slice(0, at), projectId: key.slice(at + 1) };
};

/** A wake's request id, which names its run on the node: `at` is the wake's `lastWakeAt`. */
export const wakeRequestId = (r: ProjectRef, sessionGeneration: number, at: string) => `fleetd-wake:${keyOf(r)}:${sessionGeneration}:${at}`;

/** Local notification hints for older line producers. Rendered references are never inputs to bindInput. */
function displayOrders(hub: Hub, r: ProjectRef, triggers: Trigger[], explicit: string[]): string[] {
  const orders = new Set(explicit);
  for (const t of triggers) {
    if (t.kind !== "line" || t.workstreamId || t.mainRed || t.line === "factory") continue;
    for (const [id] of t.text.matchAll(/\b[WT][1-9][0-9]*\b/g)) {
      const order = id.startsWith("T") ? taskOrder(hub, id) : id;
      if (order && localOrder(hub, r, order)) orders.add(order);
    }
  }
  return [...orders];
}

/** Why an archived project's lead takes no turn (lead.rs `refuse_archived`); undefined for any other project. */
export function archivedNote(hub: Hub, r: ProjectRef): { message: string; fix: string } | undefined {
  const holder = repos.holders(hub.db.conn, r)[0];
  if (!holder) return undefined;
  return {
    message: `This bot is archived: its directory is repo ${holder.repo.name} of bot ${holder.project.projectId} on ${holder.project.machineId}.`,
    fix: "Write to that bot's lead instead; project_repo_remove takes the repo out of it and brings this bot back.",
  };
}

export class LeadWakes {
  private readonly records: LeadRecords;
  readonly debouncer: Debouncer<Trigger>;
  /** One flush at a time. */
  private flushing: Promise<void> = Promise.resolve();
  /** The triggers of the wake being sent now, by project: on their way still, though no longer queued. */
  private sending = new Map<string, Trigger[]>();
  /** When the pending wake's first trigger came, per project: `lead.woken.firstTriggerAt`. */
  private readonly first = new Map<string, string>();
  /** The projects with a wake that waits for their lead's login, paused now. */
  private readonly onLogin = new Set<string>();
  /** Quiet lines that came while no wake was on its way, per project: they go first in the next one. */
  private readonly quietHeld = new Map<string, Trigger[]>();
  /** The idle stretch whose idle line the project's lead was shown: one line per stretch. */
  private readonly idleShown = new Map<string, number>();
  /** Whether a wake of the project's lead waits for its login. */
  readonly waitsOnLogin = (r: ProjectRef): boolean => this.onLogin.has(keyOf(r));
  /** A wake to a cold lead, or one whose MCP servers changed, starts a fresh session (set by the leads area). */
  freshIfDue: (r: ProjectRef, first: string, input: LeadInput, follow?: FollowUp) => Promise<boolean> = async () => false;

  constructor(
    private readonly hub: Hub,
    sleep?: Sleep,
  ) {
    this.records = new LeadRecords(hub.db);
    this.debouncer = new Debouncer(() => hub.clock.now(), WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS, WAKE_COALESCE_MS, sleep);
  }

  private nowIso(): string {
    return isoMs(nowMs(this.hub.clock));
  }

  /**
   * Queues a trigger; the lead is woken once no new trigger has arrived for WAKE_DEBOUNCE, or WAKE_MAX_WAIT after the
   * first. To an idle lead not woken within WAKE_DEBOUNCE, a trigger goes WAKE_COALESCE after it.
   */
  trigger(r: ProjectRef, trigger: Trigger): void {
    const key = keyOf(r);
    // A newer state of the same thing (a task's turn end or result, or an unanswered ask) stands in for the older one.
    const fold = trigger.kind === "line" ? (trigger.fold ?? (trigger.line === "unanswered" ? "unanswered" : undefined)) : undefined;
    if (fold !== undefined) {
      const same = (t: Trigger) => t.kind === "line" && (t.fold ?? (t.line === "unanswered" ? "unanswered" : undefined)) === fold;
      this.debouncer.drop(key, same);
      const held = this.quietHeld.get(key)?.filter((t) => !same(t));
      if (held !== undefined) this.quietHeld.set(key, held);
    }
    if (isQuiet(trigger)) {
      const held = this.debouncer.join(key, trigger);
      if (held) this.quietHeld.set(key, [...(this.quietHeld.get(key) ?? []), held]);
      return;
    }
    if (!this.first.has(key)) this.first.set(key, this.nowIso());
    this.debouncer.push(key, trigger, this.leadIdle(r), (k, items) => this.flush(refOf(k), items));
  }

  /** The lead's thread is idle as the store last saw it: not mid-turn, not waiting on a person, not starting. */
  private leadIdle(r: ProjectRef): boolean {
    const lead = this.records.leadGet(r);
    if (!lead) return false;
    const thread = store(this.hub).threadGet(threadOf(lead))?.thread;
    return leadState(thread, false) === "idle";
  }

  /** Whether a wake for the project's lead is already on its way (with a trigger matching `match`, when given). */
  pending(r: ProjectRef, match?: (t: Trigger) => boolean): boolean {
    return this.debouncer.hasPending(keyOf(r), match);
  }

  /** Whether a trigger matching `match` is queued for the lead's next wake, or in the wake being sent now. */
  onItsWay(r: ProjectRef, match: (t: Trigger) => boolean): boolean {
    return this.pending(r, match) || (this.sending.get(keyOf(r)) ?? []).some(match);
  }

  /** The quiet lines held for the project's next wake. */
  held(r: ProjectRef): string[] {
    return triggerLines(this.quietHeld.get(keyOf(r)) ?? []);
  }

  /** The lead digest as of now: the state block at the top of its first message and of every wake. */
  digest(r: ProjectRef): string {
    return [this.digestToSend(r).text, ...recoveryLines(this.hub, r)].join("\n");
  }

  /** The idle line of stretch `since` reached the lead: later digests leave it out until the next stretch. */
  idleSent(r: ProjectRef, since: number | undefined): void {
    if (since !== undefined) this.idleShown.set(keyOf(r), since);
  }

  /**
   * The digest, and the idle stretch whose line it carries. `clean`: as of no wake, for a new session's first message,
   * whatever wakes the session before it had.
   */
  digestToSend(r: ProjectRef, clean = false, includeRed = true, suggestStarts = true, queuedDrafts?: ReadonlySet<string>, payer?: Whose): { text: string; idleSince?: number; red: RedNotice[] } {
    const hooks = leadWiring(this.hub).hooks;
    const project = store(this.hub).projectGet(r);
    const lead = clean ? undefined : this.records.leadGet(r);
    const open = this.records.workstreamsList({ projectRef: r, state: "open", limit: 50 });
    if (!queuedDrafts && open.some(work => !work.brief)) queuedDrafts = writeQueue(this.hub).queuedDrafts(r, lead && threadOf(lead));
    // A turn sees only its own payer's pending orders (payer.ts): each other payer's has a wake of its own.
    const whose = payer ?? (lead ? threadPayer(this.hub, threadOf(lead)) : { hub: true });
    const workstreams = open.filter(work => work.brief || (!queuedDrafts?.has(work.workstreamId) && samePayer(orderPayer(this.hub, work.workstreamId), whose)));
    const since = lead?.lastWakeAt;
    const requests = openRequests(this.hub, r, 50);
    const decisions = decisionsInProject(this.hub, r, 500);
    const tasks = hooks.tasks?.digestLines(r, since, 50);
    const agents = hooks.tasks?.agents(r);
    const usage = clean ? undefined : hooks.usageGate?.(r);
    let idle: string | undefined;
    let idleSince: number | undefined;
    if (agents && suggestStarts) {
      // An agent the disk guard holds is queued with no slot claim yet, so `agents.queued` doesn't count it.
      const held = new Set(this.hub.db.all<{ id: string }>(
        "SELECT DISTINCT workstream_id AS id FROM tasks WHERE machine_id = ?1 AND project_id = ?2 AND state = 'queued'",
        [r.machineId, r.projectId],
      ).map((t) => t.id));
      const line = idleLine(agents, workstreams, requests, usage !== undefined, held);
      if (line !== undefined && this.idleShown.get(keyOf(r)) !== agents.idleSinceMs) {
        idle = line;
        idleSince = agents.idleSinceMs;
      }
    }
    const red = includeRed ? redNotices(this.hub, r) : [];
    const personalComputer = "person" in whose ? personalComputerDigestLine(this.hub, whose.person) : undefined;
    const text = renderLeadDigest({
      projectRef: r,
      title: project?.title ?? r.projectId,
      at: this.nowIso(),
      workstreams,
      openRequests: requests,
      questions: chat(this.hub).questions(r),
      ...(chat(this.hub).inboxes().length > 0 ? { inbox: true } : {}),
      decisions,
      ...(agents ? { agents } : {}),
      ...(idle === undefined ? {} : { idle }),
      ...(usage === undefined ? {} : { usage }),
      stalled: (() => {
        const at = nowMs(this.hub.clock);
        // An incident says its own stall, sooner and with its step: no second line for it.
        const incidents = incidentStalls(this.hub.db, workstreams, requests, at);
        const rest = workstreams.filter((w) => !incidents.some((s) => s.workstreamId === w.workstreamId));
        return [...incidents.map((s) => s.line), ...stalledLines(this.hub.db, r, rest, requests, at)];
      })(),
      ...(tasks ? { tasks } : {}),
      ...(() => {
        const train = hooks.trainLines?.(r, since);
        return red.length ? { train: [...red.map((notice) => notice.text), ...(train ?? [])] } : train ? { train } : {};
      })(),
      ...(() => {
        const elsewhere = hooks.elsewhere?.(r);
        return elsewhere ? { elsewhere } : {};
      })(),
      ...(() => {
        const checklist = checklistLines(this.hub, r, nowMs(this.hub.clock));
        return checklist ? { checklist } : {};
      })(),
      facts: this.workstreamFacts(workstreams),
      proofByUse: proofOn(this.hub, r),
      ...(personalComputer === undefined ? {} : { personalComputer }),
    });
    return { text, red: red.filter((notice) => text.includes(notice.text)), ...(idleSince === undefined ? {} : { idleSince }) };
  }

  /**
   * Every open order of bot `r` with no brief that a turn of its payer's still owes the lead (`payer_turn`), from the rows:
   * each wakes the lead in a turn of its payer's; while that payer has no account to run it on, it stays as it is, and the
   * chat says so once. Each wake sent and anything that may make an account usable calls it, so none is ever lost.
   */
  wakeOwed(r: ProjectRef): void {
    const lead = this.records.leadGet(r);
    if (!lead || lead.removed) return;
    const thread = threadOf(lead);
    const byPayer = new Map<string, Workstream[]>();
    const owed = this.hub.db.all<{ data: string }>(
      "SELECT data FROM workstreams WHERE machine_id = ?1 AND project_id = ?2 AND state = 'open' AND payer_turn IS NOT NULL",
      [r.machineId, r.projectId],
    );
    // A queued send carrying an order keeps it marked `queued:<request>` until it's delivered: while it waits, nothing asks again.
    const queued = new Set(this.hub.db.all<{ id: string }>(
      "SELECT client_request_id AS id FROM queued_writes WHERE machine_id = ?1 AND thread_id = ?2",
      [thread.machineId, thread.threadId],
    ).map((w) => `${QUEUED}${w.id}`));
    for (const row of owed) {
      const work = JSON.parse(row.data) as Workstream;
      const id = work.workstreamId;
      if (this.onItsWay(r, (t) => carries(t, id)) || queued.has(payerTurn(this.hub, id) ?? "")) continue;
      const payer = JSON.stringify(orderPayer(this.hub, id));
      byPayer.set(payer, [...(byPayer.get(payer) ?? []), work]);
    }
    for (const [payer, works] of byPayer) {
      const why = turnRefusal(this.hub, thread, JSON.parse(payer) as Whose);
      if (why) this.waiting(r, works, why);
      // One with no brief goes as its ask; one with a brief, whose agents' results or questions waited, as a line of its own.
      else for (const work of works) this.trigger(r, work.brief
        ? { kind: "line", line: "task_waiting", workstreamId: work.workstreamId, owedTurn: true, text: `“${work.title}”: its agents' results or questions waited for an account of whoever asked for it, which is usable again. Check its agents and answer any question waiting.` }
        : { kind: "intent", workstreamId: work.workstreamId, text: work.source.text });
    }
  }

  /** One payer's orders `works` wait for an account of theirs: one line names the ones the chat wasn't told of yet. */
  private waiting(r: ProjectRef, works: readonly Workstream[], why: { message: string; fix: string }): void {
    const told = works.filter((work) => this.hub.db.conn
      .query("UPDATE workstreams SET payer_turn = ?1 WHERE n = ?2 AND payer_turn IS NOT ?1")
      .run(why.message, workstreamNumber(work.workstreamId)).changes > 0);
    if (told.length === 0) return;
    tellChat(this.hub, r);
    const titles = told.map((work) => `“${work.title}”`).join(", ");
    chat(this.hub).activity(r, { kind: "lead", tone: "warning", label: `${why.message} ${titles} ${told.length === 1 ? "waits" : "wait"} for them.`, detail: why.fix });
  }

  /** Orders `ids` reached their lead in a turn of their payer's: their own text was in what it was sent. */
  taken(ids: readonly string[]): void {
    for (const id of ids) this.hub.db.conn.query("UPDATE workstreams SET payer_turn = NULL WHERE n = ?1").run(workstreamNumber(id));
  }

  /** A turn of their own payer's owes the lead orders `ids` (another payer's left them out). */
  owe(ids: readonly string[]): void {
    for (const id of ids) this.hub.db.conn.query("UPDATE workstreams SET payer_turn = ?1 WHERE n = ?2 AND payer_turn IS NULL").run(OWED, workstreamNumber(id));
  }

  /** A queued send dropped undelivered (`write.expired`, by its time or refused): the orders the queue owed again
   * (`queuedDropped`) wake the lead, or say what they wait for. */
  givenBack(thread: ThreadRef, request: string): void {
    const row = this.hub.db.all<{ machine_id: string; project_id: string }>(
      "SELECT machine_id, project_id FROM lead_run_inputs WHERE thread_machine = ?1 AND thread_id = ?2 AND run_id = ?3",
      [thread.machineId, thread.threadId, sendRunId(thread, request)],
    )[0];
    if (row) this.wakeOwed({ machineId: row.machine_id, projectId: row.project_id } as ProjectRef);
  }

  /** Per workstream with a brief: its steers. */
  workstreamFacts(workstreams: Workstream[]): Map<string, WorkstreamFacts> {
    const facts = new Map<string, WorkstreamFacts>();
    for (const w of workstreams.filter((x) => x.brief !== undefined)) {
      const steers = steerLine(this.hub, w.workstreamId);
      facts.set(w.workstreamId, steers === undefined ? {} : { steers });
    }
    return facts;
  }

  private flush(r: ProjectRef, triggers: Trigger[]): Promise<void> {
    const run = this.flushing.then(async () => {
      // Held quiet lines came before every trigger here.
      const key = keyOf(r);
      const held = this.quietHeld.get(key) ?? [];
      this.quietHeld.delete(key);
      try {
        await this.flushInner(r, [...held, ...triggers]);
      } catch (error) {
        console.warn(`lead wake of ${key} failed:`, error);
      } finally {
        this.sending.delete(key);
      }
    });
    this.flushing = run;
    return run;
  }

  private async flushInner(r: ProjectRef, all: Trigger[]): Promise<void> {
    // A flush due after the hub stopped has no store to read.
    if (this.hub.shutdown.signal.aborted) return;
    const other = all.filter(t => t.kind !== "line" || t.line !== "follow_up");
    if (other.length !== all.length && other.every(isQuiet)) {
      const sent = await dispatchFollowUp(this.hub, r, follow => this.deliver(r, [...other, { kind: "line", line: "follow_up", text: follow.text }], follow));
      if (!sent) for (const quiet of other) this.trigger(r, quiet);
      return;
    }
    return this.deliver(r, other);
  }

  private wakeInput(project: ProjectRef, triggers: Trigger[], asked?: string[]) {
    // A reference in rendered text is only text. A mixed wake carries no standing permission.
    const named = new Set(triggers.flatMap((t) => t.workstreamId ?? []));
    const workstreamIds = [...named].filter((id) => localOrder(this.hub, project, id));
    const order = workstreamIds.length === 1 ? workstreamIds[0] : undefined;
    let input: LeadInput = { kind: "background" };
    if (order && triggers.every((t) => t.workstreamId === order && (t.kind === "intent" || t.line === "task_result" || t.line === "task_waiting" || t.line === OWED_LINE))) {
      input = { kind: "order", workstreamId: order };
    } else if (triggers.some((t) => t.kind === "line" && (t.line === "unanswered" || t.line === "cut_off"))) {
      // A reminder to answer isn't a fresh request. Don't open personal work on the hub's account either. The run keeps
      // which messages it asked for (`asked`), so its reply that names none answers them (chat/flow.ts `reachOf`).
      input = asked ? { kind: "unknown", asked } : { kind: "unknown" };
      const cutOff = [...new Set(triggers.flatMap((trigger) => trigger.kind === "line" ? trigger.cutOff?.messageIds ?? [] : []))];
      if (cutOff.length) input.cutOff = cutOff;
    } else {
      // A routine line riding along never adds an order to the active work. Only the producer's
      // typed reference on an actionable trigger can carry its own order through a batch.
      const continuations = workstreamIds.filter((id) => triggers.some((t) => t.workstreamId === id &&
        (t.kind === "intent" || ["task_result", "task_waiting", "train", "human", "incident", OWED_LINE].includes(t.line) || (t.line === "request" && t.verifiedRequest))));
      if (continuations.length) input = { kind: "background", continuations };
    }
    const intents = triggers.flatMap(trigger => trigger.kind === "intent" ? [trigger.workstreamId] : []);
    if (intents.length) input.intents = intents;
    return { input, workstreamIds };
  }

  private async deliver(r: ProjectRef, all: Trigger[], follow?: FollowUp): Promise<void> {
    const signal = this.hub.shutdown.signal;
    const key = keyOf(r);
    if (archivedNote(this.hub, r)) return void console.info(`lead wake of ${key} dropped: archived`);
    for (const trigger of all) {
      if (trigger.kind !== "line" || !trigger.cutOff || trigger.cutOff.messageIds) continue;
      const read = await resolveRecovery(this.hub, r, trigger.cutOff);
      if (signal.aborted) return;
      if (!read) continue;
      if (read.messageIds) {
        trigger.cutOff = read;
        continue;
      }
      const node = executors(this.hub);
      if (node.isConnected(read.thread.machineId)) {
        chat(this.hub).activity(r, { kind: "lead", tone: "warning", label: "Waiting for the lead’s computer to send its run history before resuming." });
      }
      void node.awaitRunHistory(read.thread, read.runId, signal).then(() => {
        if (!signal.aborted) this.trigger(r, trigger);
      });
    }
    const lead = this.records.leadGet(r);
    // No lead yet: its first message carries the digest, which shows the same state.
    if (!lead) return void console.info(`lead wake of ${key} dropped: project has no lead`);
    // An archived project's lead takes no turns.
    if (store(this.hub).projectGet(r)?.archivedAt !== undefined) return;
    const wiring = leadWiring(this.hub);
    const thread = threadOf(lead);
    const online = wiring.ports.isOnline?.(thread.machineId) !== false;
    const limits = new Set<Trigger>();
    if (online) for (const trigger of all) {
      if (trigger.kind === "line" && trigger.reviewLimit && await trigger.reviewLimit.current()) limits.add(trigger);
      if (signal.aborted) return;
    }
    // The lead's first message listed every intent made before it started; a wake would say it twice.
    // An unanswered ask whose message was answered (or whose next turn is already running) before delivery is dropped,
    // and one answered for some of its messages asks only for the rest.
    let ask: { text: string; ids: string[] } | undefined | null = null;
    const alerts: RedNotice[] = [];
    const passed = all.flatMap((t): Trigger[] => {
      if (t.kind === "intent") {
        const w = this.records.workstreamGet(t.workstreamId);
        // One a turn of its payer's still owes (another payer's launch left it out) goes while it waits for a brief.
        const owed = w !== undefined && w.state === "open" && !w.brief && payerTurn(this.hub, w.workstreamId) !== undefined;
        return !w || w.createdAt >= lead.startedAt || owed ? [t] : [];
      }
      if (t.cutOff) {
        const { thread: from, messageIds } = t.cutOff;
        if (!messageIds || from.threadId !== thread.threadId || from.machineId !== thread.machineId) return [];
        const open = chat(this.hub).open(r).filter((message) => messageIds.includes(message.messageId));
        if (messageIds.length && !open.length) {
          finishRecovery(this.hub, r, t.cutOff);
          return [];
        }
        return [{ ...t, cutOff: { ...t.cutOff, messageIds: open.map((message) => message.messageId) } }];
      }
      if (t.reviewLimit && !limits.has(t)) return [];
      if (t.mainRed !== undefined) {
        if (!online) return [];
        const notice = redPending(this.hub, r, t.mainRed);
        if (!notice) return [];
        alerts.push(notice);
        return [{ ...t, text: notice.text }];
      }
      if (t.line === "unanswered" && wiring.hooks.unansweredAsk) {
        if (ask === null) ask = wiring.hooks.unansweredAsk(r);
        return ask === undefined ? [] : [{ ...t, text: ask.text }];
      }
      return [t];
    });
    // An ask for research's answer that was answered or stopped while it waited is dropped; a closed order's goes alone.
    let triggers = asksToGo(this.hub, r, passed, wiring.hooks.leadWorking?.(r) === true);
    if (triggers.length === 0) return;
    // A turn is one payer's (payer.ts): another person's messages a restart cut off (`byAsker`) or orders wake the lead
    // again, in a turn of their own.
    // A reminder's asker comes first (its ids are one person's, `dueAskOf`), so a cut-off of another person's never rides
    // along with it: it waits for no one, only for its own turn.
    const cut = triggers.flatMap((t) => (t.kind === "line" && t.cutOff?.messageIds ? t.cutOff.messageIds : []));
    // (`ask` is set inside the closure above, so TypeScript can't see it.)
    const reminder = ask as { ids: string[] } | undefined | null;
    const reminded = reminder && triggers.some((t) => t.kind === "line" && t.line === "unanswered") ? reminder.ids : [];
    const { now: theirsNow, later: notNow } = byAsker(this.hub, r, [...reminded, ...cut]);
    if (notNow.length) {
      triggers = triggers.flatMap((t) => {
        if (t.kind !== "line" || !t.cutOff?.messageIds) return [t];
        const ids = t.cutOff.messageIds;
        const theirs = ids.filter((id) => notNow.includes(id));
        if (theirs.length) this.trigger(r, { ...t, cutOff: { ...t.cutOff, messageIds: theirs } });
        const mine = ids.filter((id) => !notNow.includes(id));
        return mine.length ? [{ ...t, cutOff: { ...t.cutOff, messageIds: mine } }] : [];
      });
      if (triggers.length === 0) return;
    }
    const payerOf = new Map<string, string>();
    // Work a mail started gets a turn of its own too: what it may not do would hold back any other order in it.
    const turnOf = (whose: Whose, mail: boolean) => JSON.stringify([whose, mail]);
    const payer = (id: string) => payerOf.get(id) ?? payerOf.set(id, turnOf(orderPayer(this.hub, id), fromMail(this.hub, id))).get(id)!;
    // A person's reminder or cut-off message makes the turn theirs: an order of anyone else's waits for its own.
    const asker = theirsNow.length ? turnPayer(this.hub, r, { kind: "unknown", asked: theirsNow }) : undefined;
    const firstOrder = triggers.find((t) => t.workstreamId !== undefined)?.workstreamId;
    if (firstOrder !== undefined) {
      const first = asker !== undefined ? turnOf(asker, false) : payer(firstOrder);
      const later = triggers.filter((t) => t.workstreamId !== undefined && payer(t.workstreamId) !== first);
      for (const t of later) this.trigger(r, t);
      if (later.length) triggers = triggers.filter((t) => !later.includes(t));
    }
    // A wake is a turn, so it waits while the login is paused or the lead is parked, then goes again.
    if (wiring.hooks.usageHold?.(thread) !== undefined) {
      const clear = wiring.hooks.whenClear?.(thread) ?? Promise.resolve();
      const held = keyOf(r);
      this.onLogin.add(held);
      tellChat(this.hub, r);
      void clear.then(() => {
        this.onLogin.delete(held);
        if (this.hub.shutdown.signal.aborted) return;
        for (const t of triggers) this.trigger(r, t);
      });
      return;
    }
    if (this.records.handingOff(r)) {
      for (const trigger of triggers) this.trigger(r, trigger);
      return;
    }
    const set = prompts(this.hub.db).forThread(thread.machineId, thread.threadId);
    const asked = (ask as { ids: string[] } | undefined | null)?.ids;
    let { input, workstreamIds } = this.wakeInput(r, triggers, asked);
    let whose = turnPayer(this.hub, r, input) ?? threadPayer(this.hub, thread);
    // An order with no brief goes only in a turn of its own payer's: another payer's goes again on its own. One whose payer
    // has no account to run it on stays as it is, with one line, until a wake finds them able (`wakeOwed`); the rest goes.
    const pending = (t: Trigger) => {
      const w = t.kind === "intent" ? this.records.workstreamGet(t.workstreamId) : undefined;
      return w !== undefined && w.state === "open" && !w.brief;
    };
    const others = triggers.filter((t) => pending(t) && !samePayer(orderPayer(this.hub, t.workstreamId!), whose));
    this.owe(others.map((t) => t.workstreamId!));
    for (const t of others) this.trigger(r, t);
    // The payer's own orders' asks, and their agents' results and questions, wait for their account; nothing else does.
    const ofOrder = (t: Trigger) => t.workstreamId !== undefined && (t.kind === "intent" || ORDER_LINES.has(t.line)) &&
      this.records.workstreamGet(t.workstreamId)?.state === "open";
    const mine = triggers.filter((t) => !others.includes(t) && ofOrder(t) && samePayer(orderPayer(this.hub, t.workstreamId!), whose));
    const why = mine.length ? turnRefusal(this.hub, thread, whose) : undefined;
    if (why) this.waiting(r, [...new Set(mine.map((t) => t.workstreamId!))].flatMap((id) => this.records.workstreamGet(id) ?? []), why);
    if (others.length || why) {
      triggers = triggers.filter((t) => !others.includes(t) && !(why && mine.includes(t)));
      if (triggers.length === 0) return;
      ({ input, workstreamIds } = this.wakeInput(r, triggers, asked));
      whose = turnPayer(this.hub, r, input) ?? threadPayer(this.hub, thread);
    }
    const updates = triggers.filter(trigger => trigger.kind !== "line" || !trigger.startRetry);
    if (updates.length) triggers = updates;
    // Until the send settles, these are on their way (`onItsWay`): a turn's end checking what is owed doesn't ask again.
    this.sending.set(key, triggers);
    // A lead due a fresh session gets its events in the first message of a fresh session.
    let fresh = false;
    try {
      if (!follow?.retry?.startsWith("fleetd-wake:")) {
        fresh = await this.freshIfDue(r, renderWake(prompts(this.hub.db).current(r), "", triggers), input, follow);
      }
    } catch (error) {
      if (follow) return;
      console.warn(`fresh lead of ${key} not started; resuming it:`, error);
    }
    const at = this.nowIso();
    let current = lead;
    let queued = false;
    let request: string | undefined;
    const recovered = () => {
      for (const trigger of triggers) if (trigger.kind === "line" && trigger.cutOff) finishRecovery(this.hub, r, trigger.cutOff);
    };
    if (fresh) {
      recovered();
      current = this.records.leadGet(r) ?? lead;
      if (input.kind === "unknown" && input.asked) setFact(this.hub, r, input.asked, "asked");
    } else {
      if (follow && (!follow.current() || follow.retry?.startsWith("fleetd-lead:"))) return;
      if (this.records.handingOff(r) || this.records.leadGet(r)?.threadId !== lead.threadId) {
        for (const trigger of triggers) this.trigger(r, trigger);
        return;
      }
      const { text: digest, idleSince, red } = this.digestToSend(r, false, online, !follow, undefined, whose);
      if (!updates.length && !red.length && input.kind === "unknown") input.startRetry = true;
      const included = triggers.filter((trigger) => trigger.kind !== "line" || !red.some((notice) => notice.key === trigger.mainRed));
      const render = (state: string, events: Trigger[], hasRed: boolean) => {
        const message = renderWake(set, state, events);
        if (input.kind === "unknown" && input.asked && !hasRed && events.every(trigger => trigger.kind === "line" && trigger.line === "unanswered")) input.askOnly = true;
        if (!input.intents) return message;
        const lines = triggerLines(events);
        let fromEnd = message.length - message.lastIndexOf(lines.join("\n"));
        input.wakeEvents = lines.map((line, index) => {
          const trigger = events[index]!;
          const part = { fromEnd, length: line.length, ...(trigger.kind === "intent" ? { intent: trigger.workstreamId } : {}) };
          fromEnd -= line.length + 1;
          return part;
        });
        return message;
      };
      const message = render(digest, included, red.length > 0);
      try {
        // Through the offline write queue, so a wake to an offline machine waits for it instead of being dropped.
        const proposed = wakeRequestId(r, lead.sessionGeneration, at);
        const id = follow ? follow.identify(proposed, thread.machineId) : proposed;
        const run = sendRunId(thread, id);
        this.hub.db.transaction(() => {
          bindInput(this.hub, r, thread, run, input);
          recovered();
        });
        if (input.kind === "unknown" && input.asked) setFact(this.hub, r, input.asked, "queued", run);
        alerts.push(...red.filter((notice) => !alerts.some((alert) => alert.key === notice.key)));
        if (follow || alerts.length || limits.size) withoutRed(this.hub).set(id, () => {
          if (follow) throw new RedDeferred();
          triggers = triggers.filter((trigger) => trigger.kind !== "line" || (trigger.mainRed === undefined && !trigger.reviewLimit));
          if (!triggers.length) throw new RedDeferred();
          alerts.length = 0;
          const state = this.digestToSend(r, false, false, true, undefined, whose).text;
          if (!limits.size) return renderWake(set, state, triggers);
          const previous = input;
          ({ input, workstreamIds } = this.wakeInput(r, triggers, asked));
          const queuedMessage = render(state, triggers, false);
          if (!replaceUnsentInput(this.hub, r, thread, run, previous, input)) throw new RedDeferred();
          return queuedMessage;
        });
        try {
          queued = await withRecovery(this.hub, r, input, id, message, text => wiring.ports.send(thread, text, id));
          follow?.dispatched();
        } catch (error) {
          if (!signal.aborted && input.kind === "unknown" && input.cutOff) failedDispatch(this.hub, r, thread, run, input.cutOff, error);
          throw error;
        } finally {
          withoutRed(this.hub).delete(id);
        }
        if (input.kind === "unknown" && input.asked) confirmAsk(this.hub, r, run);
        request = id;
        this.idleSent(r, idleSince);
      } catch (error) {
        if (error instanceof RedDeferred) return;
        return void console.warn(`lead wake of ${key} not delivered: ${(error as Error).message}`);
      }
    }
    follow?.accepted(request);
    // The orders whose own text it carried reached their payer's turn, or, queued, will once it's delivered (`delivered`);
    // any other order still owed one wakes the lead next.
    // Queued, the write keeps the orders it carries, an agent's result or question for one too: dropped undelivered, each
    // is owed again (`givenBack`).
    const carried = triggers.flatMap((t) => (carries(t) ? [t.workstreamId!] : []));
    const waited = carried.some(id => payerTurn(this.hub, id)?.startsWith("Waiting for "));
    if (queued && request !== undefined) {
      for (const id of carried) this.hub.db.conn.query("UPDATE workstreams SET payer_turn = ?1 WHERE n = ?2").run(`${QUEUED}${request}`, workstreamNumber(id));
      const owes = new Set([...carried, ...triggers.flatMap((t) =>
        t.kind === "line" && t.workstreamId !== undefined && (t.line === "task_waiting" || t.line === "task_result") ? [t.workstreamId] : [])]);
      this.hub.db.conn.query("UPDATE lead_run_inputs SET owes = ?1 WHERE machine_id = ?2 AND project_id = ?3 AND thread_machine = ?4 AND thread_id = ?5 AND run_id = ?6")
        .run(JSON.stringify([...owes]), r.machineId, r.projectId, thread.machineId, thread.threadId, sendRunId(thread, request));
    } else this.taken(carried);
    if (waited) tellChat(this.hub, r);
    this.wakeOwed(r);
    for (const trigger of triggers) if (trigger.kind === "line") trigger.reviewLimit?.accepted();
    redTaken(this.hub, alerts, request);
    // The research asks in it reached the lead (or its offline queue, whose expiry gives them back): each is spent.
    const asks = triggers.flatMap((t) => (t.kind === "line" && t.line === OWED_LINE && t.workstreamId !== undefined ? [t.workstreamId] : []));
    if (asks.length > 0) askTaken(this.hub, asks, request);
    // A delayed send acknowledgment must never put the superseded lead back or clear the new generation's fence.
    if (this.records.leadGet(r)?.threadId !== current.threadId || this.records.handingOff(r)) return;
    this.records.leadPut({ ...current, lastWakeAt: at });
    const first = this.first.get(key) ?? at;
    this.first.delete(key);
    const n = triggers.length;
    const data: Record<string, unknown> = {
      triggers: triggers.map(triggerKind),
      firstTriggerAt: first,
      workstreamIds: displayOrders(this.hub, r, triggers, workstreamIds),
    };
    if (queued) data.queued = true;
    // The orders the wake was bound to, when every line of it was an order's own: the typed fact a reply is attributed
    // to an order by (owed.ts).
    const { orders } = wakeFacts(triggers);
    if (orders) data.orders = orders;
    events(this.hub).append({
      at,
      type: "lead.woken",
      machineId: r.machineId,
      projectId: r.projectId,
      threadId: current.threadId,
      summary: `Lead of ${r.projectId} ${queued ? "wake queued" : "woken"} with ${n} trigger${n === 1 ? "" : "s"}`,
      data,
    });
  }
}
