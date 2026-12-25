// The offline write queue. Additive writes (lead messages, wake firings) to a
// machine without a live node link wait here, in order, and go out when it comes back; each ends as one
// write.delivered or write.expired event. Interrupts and launches are not additive, so they never come through here.
import type { HubEvent, ProjectRef, ThreadRef, Workstream } from "../../shared/contracts.ts";
import { diskFull, saysDiskFull } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { allows } from "../auth/allows.ts";
import { chat } from "../chat/index.ts";
import { turnDismissed } from "../chat/answers.ts";
import { askLine } from "../chat/unanswered.ts";
import { executors } from "../executor/index.ts";
import { draftLines } from "../leads/digest.ts";
import { bindInput, moveInput, runInput } from "../leads/inputs.ts";
import { queuedDelivered, queuedDropped, triggerLines } from "../leads/lead_wakes.ts";
import { currentTaskThread } from "../leads/order_account.ts";
import { LeadRecords, readWorkstream, threadOf } from "../leads/records.ts";
import { beforeRecovery, queuedRecovery } from "../leads/stalled.ts";
import { getOn } from "../people/store.ts";
import { render } from "../prompts/render.ts";
import { prompts } from "../prompts/store.ts";
import * as steers from "../steer/store.ts";
import { runnerFix, sendRunId, threadOffClaude } from "../executor/sessions.ts";
import { runnerProblem } from "../link/server.ts";
import { usesClaude } from "../link/join_uses.ts";
import { keepRunning, pause } from "../serve/every.ts";
import { events, type NewEvent } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import { redExpired, withoutRed } from "../train/main_red.ts";

/** How long a write to an offline machine waits in the queue. */
export const DEFAULT_TTL_MS = 24 * 3600 * 1000;
/** A send that takes longer is retried from the queue; the command id makes the retry harmless. */
const SEND_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 5000;

export type SendMode = "plain" | "boundary" | "now";

/** How a write reaches a running thread: plain (wakes, nudges), or as a steer. */
export type SendOpts = { mode?: SendMode; steer?: string; riders?: string[] };

/** A message the node took. */
export type Sent = { runId?: string; behindRun?: boolean; differentText?: true };

export type SendResult = {
  runId?: string;
  chatReleased?: () => void;
  /** True when the message waits in this queue rather than having reached the node. */
  queued: boolean;
  queuedUntil?: string;
  /** The node took it, and it waits behind the thread's active run. */
  behindRun?: true;
};

/** queue/ports.rs `ExecutorError`: why a send didn't reach the node. */
export class WriteError extends Error {
  constructor(
    /** DiskFull: the hub's or the node's, which takes the same write once there is room. */
    readonly kind: "MachineNotConnected" | "ThreadNotFound" | "NodeRequestFailed" | "DiskFull",
    message: string,
    readonly fix?: string,
    /** A MachineNotConnected whose request went out before the link dropped: the node may have taken it. */
    readonly handed = false,
  ) {
    super(message);
    this.name = "WriteError";
  }

  /** The error tag, as event data carries it. */
  get tag(): string {
    return this.kind;
  }
}

/** How a write reaches a thread: the executor's `is_connected`, `await_live` and `send_with` (queue/ports.rs). */
export interface ThreadWriter {
  /** Whether the machine takes writes now; for `threadId`'s, when named (one on Antigravity doesn't need claude). */
  isConnected(machineId: string, threadId?: string): boolean;
  /** Resolves once the machine takes writes, at once if it does now; on `signal`, early. */
  awaitLive(machineId: string, signal?: AbortSignal, threadId?: string): Promise<void>;
  sendWith(target: ThreadRef, message: string, clientRequestId: string, opts: SendOpts): Promise<Sent>;
  /** Why a linked machine can't take a thread's message at all (its runner logged out), so a send fails at once. */
  refusal?(machineId: string, threadId?: string): WriteError | undefined;
}

type Row = {
  write_id: number;
  machine_id: string;
  thread_id: string;
  client_request_id: string;
  message: string;
  wake_id: string | null;
  queued_ms: number;
  expires_ms: number;
  mode: string | null;
  steer_id: string | null;
  /** When it was last handed to the node: from then on the node may have it, so it never expires undelivered. */
  sent_ms: number | null;
  /** When such a write passed its TTL, and `write.waiting` said it waits for its machine to come back online. */
  overdue_ms: number | null;
};

const optsOf = (r: Row): SendOpts => ({
  mode: r.mode === "boundary" ? "boundary" : r.mode === "now" ? "now" : "plain",
  ...(r.steer_id === null ? {} : { steer: r.steer_id }),
});

/** JS `Math.round` for the non-negative values used here. */
const ago = (ms: number) => (ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round(ms / 3_600_000)} h`);

const TIMED_OUT = Symbol("timed out");
function within<T>(ms: number, p: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export type SteerExpired = (steer: string, reason: "ttl" | "refused") => void;
/** A queued steer the node may have passed its TTL: it waits for `machineId` to come back online. */
export type SteerWaiting = (steer: string, machineId: string) => void;

function* wakeSlots(template: string, message: string) {
  const parts = template.replace(/\n$/, "").split(/\{\{(state|events)\}\}/);
  const names = parts.filter((_, index) => index % 2) as ("state" | "events")[];
  const states = names.filter(name => name === "state").length;
  const events = names.length - states;
  const size = message.length - parts.filter((_, index) => index % 2 === 0).join("").length;
  if (!events || !message.startsWith(parts[0]!) || !message.endsWith(parts.at(-1)!)) return;
  const maxState = states ? Math.floor(size / states) : 0;
  for (let state = 0; state <= maxState; state++) {
    const lengths = { state, events: (size - state * states) / events };
    if (!Number.isInteger(lengths.events)) continue;
    const values = { state: "", events: "" };
    let offset = parts[0]!.length;
    const matches = names.every((name, index) => {
      const end = offset + lengths[name];
      const after = parts[2 * index + 2]!;
      if (!message.startsWith(after, end) || !message.startsWith(values[name], offset)) return false;
      values[name] = message.slice(offset, end);
      offset = end + after.length;
      return true;
    });
    if (matches) yield values;
  }
}

function legacyWake(message: string, orders: Iterable<Workstream | undefined>, template?: string): string | undefined {
  const drafts = new Map<string, boolean>();
  const intents = new Map<string, boolean>();
  for (const order of orders) {
    if (!order) return undefined;
    const keep = order.state === "open";
    const draft = draftLines(order, "open");
    if (message.includes(draft)) drafts.set(draft, keep);
    if (template !== undefined || order.source.text.trim() !== order.title.trim()) {
      const [text] = triggerLines([{ kind: "intent", workstreamId: order.workstreamId, text: order.source.text }]);
      intents.set(text!, keep);
    }
  }
  const filter = (value: string, blocks: Map<string, boolean>) => {
    let padded = `\n${value}\n`;
    for (const [block, keep] of blocks) if (!keep) padded = padded.replaceAll(`\n${block}\n`, "\n\n");
    return padded.slice(1, -1);
  };
  if (template === undefined) return filter(filter(message, drafts), intents);
  for (const { state, events } of wakeSlots(template, message)) {
    const work = `\n${state}\n`;
    if (![...drafts.keys()].every(block => work.includes(`\n${block}\n`))) continue;
    const lines = `\n${events}\n`;
    let offset = 0;
    const complete = [...intents.keys()].every(block => {
      const start = lines.indexOf(`\n${block}\n`, offset);
      if (start < 0) return false;
      offset = start + block.length + 1;
      return true;
    });
    if (complete) return render(template, { state: filter(state, drafts), events: filter(events, intents) });
  }
  return undefined;
}

export class WriteQueue {
  private readonly moving = new Set<string>();
  private readonly sending = new Map<Promise<SendResult>, string>();
  /** Rows a flusher is sending right now; the expiry timer leaves them to it. */
  private readonly inFlight = new Set<number>();
  private readonly flushers = new Set<string>();
  /** Per machine, the wait its flusher is in: aborted when the queue changes under it, so it reads it again. */
  private readonly waits = new Map<string, AbortController>();
  private readonly stopped = new AbortController();
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryWake: (() => void) | undefined;
  /** Told when a queued steer expires or is refused, so its receipt says so. */
  private steerExpired: SteerExpired | undefined;
  /** Told when a queued steer the node may have passed its TTL, so its receipt says what it waits on. */
  private steerWaiting: SteerWaiting | undefined;

  constructor(
    private readonly hub: Hub,
    readonly writer: ThreadWriter,
    private readonly ttlMs = DEFAULT_TTL_MS,
  ) {}

  private now = () => this.hub.clock.now();

  isConnected(machineId: string): boolean {
    return this.writer.isConnected(machineId);
  }

  onSteerExpired(fn: SteerExpired): void {
    this.steerExpired = fn;
  }

  onSteerWaiting(fn: SteerWaiting): void {
    this.steerWaiting = fn;
  }

  /** Resumes delivery of writes queued before a restart and starts the expiry timer. */
  start(): void {
    for (const lead of new LeadRecords(this.hub.db).leadsList()) {
      if (lead.removed) this.hub.db.transaction(() => this.retireHanded(lead.projectRef, threadOf(lead)));
    }
    for (const { machine_id } of this.hub.db.all<{ machine_id: string }>("SELECT DISTINCT machine_id FROM queued_writes")) {
      this.startFlusher(machine_id);
    }
    void this.expiryLoop();
  }

  /** Stops every loop (a hub shutdown); queued rows stay for the next start. */
  stop(): void {
    this.stopped.abort();
    clearTimeout(this.expiryTimer);
    this.expiryWake?.();
  }

  async pauseLead(thread: ThreadRef): Promise<() => void> {
    const key = `${thread.machineId}/${thread.threadId}`;
    this.moving.add(key);
    this.changed(thread.machineId);
    await Promise.allSettled([...this.sending].filter(([, target]) => target === key).map(([send]) => send));
    return () => {
      this.moving.delete(key);
      this.changed(thread.machineId);
      this.startFlusher(thread.machineId);
    };
  }

  private removedLead(target: ThreadRef): ProjectRef | undefined {
    return this.hub.db.all<ProjectRef>(`SELECT machine_id AS machineId, project_id AS projectId FROM leads
      WHERE switch_due = 4 AND coalesce(thread_machine, machine_id) = ? AND thread_id = ?`, [target.machineId, target.threadId])[0];
  }

  /**
   * Sends now when the machine is connected and nothing is queued for it; otherwise queues the message until it is.
   * `clientRequestId` names the node's run, so a retried or re-queued send is delivered once. Throws a WriteError
   * (ThreadNotFound or NodeRequestFailed), never MachineNotConnected.
   */
  async send(target: ThreadRef, message: string, clientRequestId: string, wakeId?: string, opts: SendOpts = {}): Promise<SendResult> {
    if (this.removedLead(target)) return this.enqueue(target, message, clientRequestId, wakeId, opts);
    // Linked but unusable (logged out, claude out of range): fail now in the runner's words.
    const refused = this.writer.refusal?.(target.machineId, target.threadId);
    if (refused) throw refused;
    // Only the thread's own queued writes come first: another thread's that can't go now holds nothing up.
    const behind =
      this.hub.db.conn
        .query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM queued_writes WHERE machine_id = ? AND thread_id = ?")
        .get(target.machineId, target.threadId)?.n ?? 0;
    const key = `${target.machineId}/${target.threadId}`;
    if (this.moving.has(key) || behind > 0 || !this.writer.isConnected(target.machineId, target.threadId) || beforeRecovery(this.hub, clientRequestId, message) !== message) {
      return this.enqueue(target, message, clientRequestId, wakeId, opts);
    }
    const send = this.sendNow(target, message, clientRequestId, wakeId, opts);
    this.sending.set(send, key);
    try {
      return await send;
    } finally {
      this.sending.delete(send);
    }
  }

  private async sendNow(target: ThreadRef, message: string, clientRequestId: string, wakeId: string | undefined, opts: SendOpts): Promise<SendResult> {
    let sent: Sent | typeof TIMED_OUT;
    const binding = clientRequestId.startsWith("chat:") && [target.machineId, target.threadId, sendRunId(target, clientRequestId)] as const;
    const match = `thread_machine = ?1 AND thread_id = ?2 AND run_id = ?3 AND (machine_id, project_id) IN
      (SELECT machine_id, project_id FROM leads WHERE coalesce(thread_machine, machine_id) = ?1 AND thread_id = ?2)`;
    if (binding) this.hub.db.conn.query(`UPDATE lead_run_inputs SET input = json_set(input, '$.sending', ?4) WHERE ${match}`)
      .run(...binding, clientRequestId);
    const clear = binding ? () => this.hub.db.conn.query(`UPDATE lead_run_inputs SET input = json_remove(input, '$.sending') WHERE ${match}`)
      .run(...binding) : undefined;
    let acknowledged = false;
    try {
      sent = await within(SEND_TIMEOUT_MS, this.writer.sendWith(target, message, clientRequestId, opts));
      if (sent === TIMED_OUT) return this.enqueue(target, message, clientRequestId, wakeId, opts, true);
      acknowledged = true;
    } catch (error) {
      if (error instanceof WriteError && error.kind === "MachineNotConnected") return this.enqueue(target, message, clientRequestId, wakeId, opts, error.handed);
      // The flusher sends it until there is room; the hub's own full disk refuses this too, and the caller sees that.
      if (error instanceof WriteError && error.kind === "DiskFull") return this.enqueue(target, message, clientRequestId, wakeId, opts, true);
      throw error;
    } finally {
      if (!acknowledged) clear?.();
    }
    return { ...(sent.runId === undefined ? {} : { runId: sent.runId }), queued: false, ...(sent.behindRun ? { behindRun: true as const } : {}),
      ...(clear ? { chatReleased: clear } : {}) };
  }

  firstTurn(target: ThreadRef, message: string, request: string): void {
    this.enqueue(target, message, request, undefined, {});
  }

  private draftIds(r: ProjectRef, thread: ThreadRef, row: Pick<Row, "client_request_id" | "sent_ms">): string[] {
    const input = runInput(this.hub, r, thread, sendRunId(thread, row.client_request_id));
    if (!input || input.kind === "chat" || input.kind === "steer" || input.kind === "wake") return [];
    if (input.intents) return input.intents;
    if (row.sent_ms === null && !row.client_request_id.startsWith("fleetd-wake:")) return [];
    if (input.kind === "order") return [input.workstreamId];
    return input.kind === "background" ? input.continuations ?? [] : [];
  }

  queuedDrafts(r: ProjectRef, thread?: ThreadRef): Set<string> {
    const retired = this.hub.db.all<{ id: string }>(`SELECT intent.value AS id FROM lead_run_inputs runs, json_each(runs.input, '$.unconfirmedIntents') intent
      WHERE runs.machine_id = ? AND runs.project_id = ? AND json_type(runs.input, '$.unconfirmedIntents') = 'array'`, [r.machineId, r.projectId]);
    const drafts = new Set(retired.map(row => row.id));
    if (!thread) return drafts;
    const rows = this.hub.db.all<Pick<Row, "client_request_id" | "sent_ms">>(
      "SELECT client_request_id, sent_ms FROM queued_writes WHERE machine_id = ? AND thread_id = ?", [thread.machineId, thread.threadId]);
    for (const row of rows) for (const id of this.draftIds(r, thread, row)) drafts.add(id);
    return drafts;
  }

  prependDraft(r: ProjectRef, thread: ThreadRef, order: string, digest: string): boolean {
    const pending = this.hub.db.all<Pick<Row, "write_id" | "client_request_id">>(
      "SELECT write_id, client_request_id FROM queued_writes WHERE machine_id = ? AND thread_id = ? AND sent_ms IS NULL ORDER BY write_id",
      [thread.machineId, thread.threadId]);
    for (const row of pending) {
      const input = runInput(this.hub, r, thread, sendRunId(thread, row.client_request_id));
      if (input?.kind !== "order" || input.workstreamId !== order) continue;
      this.hub.db.conn.query("UPDATE queued_writes SET message = ? || message WHERE write_id = ?").run(`${digest}\n\n`, row.write_id);
      return true;
    }
    return false;
  }

  private chatIds(r: ProjectRef, thread: ThreadRef, request: string): string[] {
    const id = /^chat:(m\d+)(?::again:|$)/.exec(request)?.[1];
    if (id) return [id];
    const input = runInput(this.hub, r, thread, sendRunId(thread, request));
    if (input?.kind === "chat") return input.messageIds.slice(0, 1);
    return input?.kind === "unknown" ? input.unanswered ?? [] : [];
  }

  queuedChat(r: ProjectRef, thread: ThreadRef): Map<string, string | null> {
    const queued = new Map<string, string | null>();
    const rows = this.hub.db.all<Pick<Row, "client_request_id" | "sent_ms">>(
      "SELECT client_request_id, sent_ms FROM queued_writes WHERE machine_id = ? AND thread_id = ? ORDER BY write_id", [thread.machineId, thread.threadId]);
    for (const row of rows) {
      const request = row.client_request_id;
      const direct = request.startsWith("chat:") || runInput(this.hub, r, thread, sendRunId(thread, request))?.kind === "chat";
      for (const id of this.chatIds(r, thread, request)) queued.set(id, row.sent_ms === null && direct ? request : null);
    }
    return queued;
  }

  retireHanded(r: ProjectRef, previous: ThreadRef): void {
    const db = this.hub.db;
    const conversation = chat(this.hub);
    const rows = db.all<Row>("SELECT * FROM queued_writes WHERE machine_id = ? AND thread_id = ? ORDER BY write_id", [previous.machineId, previous.threadId]);
    const interrupted = ![...this.sending.values()].includes(`${previous.machineId}/${previous.threadId}`)
      ? db.all<{ client_request_id: string }>(`SELECT json_extract(input, '$.sending') AS client_request_id FROM lead_run_inputs
        WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND json_type(input, '$.sending') = 'text'`,
        [r.machineId, r.projectId, previous.machineId, previous.threadId]) : [];
    for (const row of [...rows, ...interrupted.map(entry => ({ ...entry, sent_ms: this.now(), steer_id: null }))]) {
      if (!("write_id" in row)) {
        db.conn.query(`UPDATE lead_run_inputs SET input = json_remove(input, '$.sending')
          WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`)
          .run(r.machineId, r.projectId, previous.machineId, previous.threadId, sendRunId(previous, row.client_request_id));
        if (rows.some(queued => queued.client_request_id === row.client_request_id)) continue;
      }
      const ids = this.chatIds(r, previous, row.client_request_id);
      const entries = ids.flatMap(id => conversation.byId(id) ?? []);
      for (const entry of entries) if (entry.turnStopped) conversation.release(entry);
      const messages = entries.filter(message => !message.turnStopped);
      if (ids.length && !messages.length && ids.length === entries.length) {
        if ("write_id" in row) this.take(row);
        continue;
      }
      if (row.sent_ms === null) continue;
      if ("write_id" in row) this.take(row);
      const runId = sendRunId(previous, row.client_request_id);
      const intents = this.draftIds(r, previous, row);
      if (intents.length) db.conn.query(`UPDATE lead_run_inputs SET input = json_set(input, '$.unconfirmedIntents', json(?))
        WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`)
        .run(JSON.stringify(intents), r.machineId, r.projectId, previous.machineId, previous.threadId, runId);
      const what = messages.length === 1 ? `message ${messages[0]!.messageId}` : "an update";
      const label = `The previous computer may have received ${what} before the lead moved. Check what ran before sending it again.`;
      for (const message of messages) conversation.release(conversation.setTurnEnd(conversation.setWaitingOn(message, undefined), { turnFailed: runId }));
      const steer = row.steer_id && steers.get(db, row.steer_id)?.steer;
      if (steer && steer.stage === "queued") steers.put(db, { ...steer, held: true, detail: label });
      const last = conversation.lastHuman(r);
      conversation.activity(r, {
        kind: "lead", tone: "warning", source: `lead_moved:${runId}`, label,
        ...(messages.some(message => message.messageId === last?.messageId) ? { endsWait: true } : {}),
      });
    }
  }

  /** Commit the first turn with the new lead row. Even a hub exit before dispatch leaves exactly one send. */
  activateLead(r: ProjectRef, previous: ThreadRef, target: ThreadRef, needsTurn: boolean, unanswered: string[], replacements?: ReadonlyMap<string, string>): boolean {
    // Only rebind writes that definitely never reached the old node. A steer receipt is bound to the send's run id.
    const db = this.hub.db;
    // Confirmed replies have already been reconciled. Keep the remaining uncertain sends until their
    // unanswered IDs are committed with the replacement, so a failed launch can still recover them.
    if (replacements) this.retireHanded(r, previous);
    else db.conn.query("DELETE FROM queued_writes WHERE machine_id = ? AND thread_id = ? AND client_request_id LIKE 'chat:%' AND sent_ms IS NOT NULL")
      .run(previous.machineId, previous.threadId);
    const unsent = db.all<Row>("SELECT * FROM queued_writes WHERE machine_id = ? AND thread_id = ? AND sent_ms IS NULL ORDER BY write_id", [previous.machineId, previous.threadId]);
    // On the same computer a request that waits for its own turn follows after these, by itself (own_turn.ts `ownFollows`).
    const pending = replacements ? unsent : unsent.filter((row) => !/^chat:m\d+:again:own\b/.test(row.client_request_id));
    for (const row of pending) {
      const runId = sendRunId(target, row.client_request_id);
      const prior = sendRunId(previous, row.client_request_id);
      const input = replacements ? runInput(this.hub, r, previous, prior) : undefined;
      if (row.client_request_id.startsWith("fleetd-wake:") && input && "intents" in input && !input.wakeEvents) {
        input.wakeTemplate ??= prompts(db).forThread(previous.machineId, previous.threadId).get("lead.wake").text;
      }
      row.message = replacements?.get(row.client_request_id) ?? row.message;
      if (input?.kind === "unknown" && input.asked?.length) {
        const retired = input.asked.flatMap(id => chat(this.hub).byId(id) ?? []).filter(turnDismissed);
        if (retired.length === input.asked.length && input.askOnly) {
          this.take(row);
          continue;
        }
        for (const message of retired) {
          const line = askLine(message);
          row.message = row.message.replace(line, input.wakeEvents ? " ".repeat(line.length) : "");
        }
        input.asked = input.asked.filter(id => !retired.some(message => message.messageId === id));
        if (!input.asked.length) delete input.asked;
      }
      if (unanswered.length && row === pending[0]) bindInput(this.hub, r, target, runId, { kind: "unknown", unanswered });
      else if (input) bindInput(this.hub, r, target, runId, input);
      else moveInput(this.hub, r, previous, prior, target, runId);
      db.conn.query("UPDATE chat_unanswered SET run_id = ? WHERE machine_id = ? AND project_id = ? AND state = 'queued' AND run_id = ?").run(runId, r.machineId, r.projectId, prior);
      db.conn.query("UPDATE queued_writes SET machine_id = ?, thread_id = ?, message = ? WHERE write_id = ?").run(target.machineId, target.threadId, row.message, row.write_id);
      if (!row.steer_id) continue;
      const steer = steers.get(db, row.steer_id)?.steer;
      if (steer) steers.bind(db, { ...steer, thread: target, runId });
    }
    if (pending.length) {
      this.changed(previous.machineId);
      this.changed(target.machineId);
      queueMicrotask(() => this.startFlusher(target.machineId));
    } else if (needsTurn) {
      const id = `fleetd-handoff:${target.machineId}/${target.threadId}`;
      bindInput(this.hub, r, target, sendRunId(target, id), { kind: "unknown", unanswered });
      this.enqueue(target, "Continue from the state above. Do not repeat actions already taken. If nothing needs a reply, stay quiet.", id, undefined, {});
    }
    return pending.length > 0 || needsTurn;
  }

  /** Queues a write; `handed` when it was handed to the node already (a send that got no answer). */
  private enqueue(target: ThreadRef, message: string, clientRequestId: string, wakeId: string | undefined, opts: SendOpts, handed = false): SendResult {
    const removed = this.removedLead(target);
    if (removed && (wakeId || (!opts.steer && !runInput(this.hub, removed, target, sendRunId(target, clientRequestId))))) {
      throw new WriteError("ThreadNotFound", "The computer was removed.");
    }
    const chatId = handed && /^chat:(m\d+)(?::again:|$)/.exec(clientRequestId)?.[1];
    if (chatId && chat(this.hub).byId(chatId)?.turnStopped) return { queued: false };
    const now = this.now();
    const c = this.hub.db.conn;
    c.query(
      `INSERT INTO queued_writes (machine_id, thread_id, client_request_id, message, wake_id, queued_ms, expires_ms, mode, steer_id, sent_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (client_request_id) DO UPDATE SET sent_ms = COALESCE(queued_writes.sent_ms, excluded.sent_ms)`,
    ).run(
      target.machineId,
      target.threadId,
      clientRequestId,
      handed ? message : withoutRed(this.hub).get(clientRequestId)?.() ?? beforeRecovery(this.hub, clientRequestId, message),
      wakeId ?? null,
      now,
      now + this.ttlMs,
      opts.mode === "boundary" || opts.mode === "now" ? opts.mode : null,
      opts.steer ?? null,
      handed ? now : null,
    );
    if (removed && handed) this.hub.db.transaction(() => this.retireHanded(removed, target));
    const expires =
      c.query<{ expires_ms: number }, [string]>("SELECT expires_ms FROM queued_writes WHERE client_request_id = ?").get(clientRequestId)
        ?.expires_ms ?? now + this.ttlMs;
    // Activation is queued inside the owner change's transaction: let it commit before handing the send to the node.
    if (c.inTransaction) queueMicrotask(() => this.startFlusher(target.machineId));
    else this.startFlusher(target.machineId);
    this.changed(target.machineId);
    this.expiryWake?.();
    return { queued: true, queuedUntil: isoMs(expires) };
  }

  hasSteer(steer: string): boolean {
    return (this.hub.db.conn.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM queued_writes WHERE steer_id = ?").get(steer)?.n ?? 0) > 0;
  }

  /** A stopped turn's message goes no more. `over`: nor does a later turn queued for it (`hub/leads/own_turn.ts`). */
  retireChat(thread: ThreadRef, messageId: string, over: boolean): void {
    const id = `chat:${messageId}`;
    const removed = this.hub.db.conn.query(`DELETE FROM queued_writes WHERE machine_id = ? AND thread_id = ?
      AND ((client_request_id = ? AND sent_ms IS NOT NULL) OR (client_request_id GLOB ? AND (sent_ms IS NOT NULL OR ?)))`)
      .run(thread.machineId, thread.threadId, id, `${id}:again:*`, over);
    if (removed.changes) this.changed(thread.machineId);
  }

  /** The people's messages that still wait here for the lead's machine, by the turns queued for them: they go by themselves. */
  heldChats(r: ProjectRef, thread: ThreadRef): Set<string> {
    const rows = this.hub.db.all<{ request: string }>(`SELECT client_request_id AS request FROM queued_writes
      WHERE machine_id = ? AND thread_id = ? AND sent_ms IS NULL AND client_request_id GLOB 'chat:*'`, [thread.machineId, thread.threadId]);
    return new Set(rows.flatMap(({ request }) => {
      const input = runInput(this.hub, r, thread, sendRunId(thread, request));
      return [...this.chatIds(r, thread, request), ...(input?.kind === "chat" ? input.messageIds : [])];
    }));
  }

  /** Drops a steer still waiting here for its machine; true when this call did. One being sent now is not dropped. */
  withdrawSteer(steer: string): boolean {
    const row = this.hub.db.conn.query<{ write_id: number }, [string]>("SELECT write_id FROM queued_writes WHERE steer_id = ?").get(steer);
    if (!row || this.inFlight.has(row.write_id)) return false;
    return this.hub.db.conn.query("DELETE FROM queued_writes WHERE write_id = ?").run(row.write_id).changes > 0;
  }

  /** The machine's queue changed: its flusher, if it waits, reads it again. */
  private changed(machineId: string): void {
    this.waits.get(machineId)?.abort();
  }

  private stillQueued = (writeId: number) =>
    this.hub.db.conn.query("SELECT 1 FROM queued_writes WHERE write_id = ?").get(writeId) !== null;

  private currentWake(row: Row): boolean {
    const first = row.client_request_id.startsWith("fleetd-lead:") && row.client_request_id.endsWith(":first");
    if (!first && !row.client_request_id.startsWith("fleetd-wake:")) return true;
    const db = this.hub.db;
    const thread = { machineId: row.machine_id, threadId: row.thread_id };
    const project = db.all<ProjectRef>(`SELECT machine_id AS machineId, project_id AS projectId FROM leads
      WHERE coalesce(thread_machine, machine_id) = ? AND thread_id = ?`, [row.machine_id, row.thread_id])[0];
    if (!project) return true;
    const run = sendRunId(thread, row.client_request_id);
    const input = runInput(this.hub, project, thread, run);
    if (!input || input.kind === "chat" || input.kind === "steer" || input.kind === "wake" || !input.intents) return true;
    const orders = new Map(input.intents.map(id => [id, readWorkstream(db.conn, id)]));
    const closed = new Set(input.intents.filter(id => orders.get(id)?.state !== "open"));
    if (!closed.size) return true;
    if (input.wakeEvents) {
      const parts = input.wakeEvents.filter(part => !part.intent || !closed.has(part.intent));
      const events = parts.map(part => {
        const start = row.message.length - part.fromEnd;
        return row.message.slice(start, start + part.length);
      }).join("\n");
      if (!events.trim()) return false;
      row.message = `## Events\n${events}`;
      let fromEnd = events.length;
      for (const part of parts) {
        part.fromEnd = fromEnd;
        fromEnd -= part.length + 1;
      }
      input.wakeEvents = parts;
    } else {
      const remaining = input.intents.some(id => !closed.has(id));
      if (!remaining && (input.kind === "order" || (first && !(input.kind === "unknown" && input.unanswered?.length)))) return false;
      const template = first ? undefined : input.wakeTemplate ?? prompts(db).forThread(row.machine_id, row.thread_id).get("lead.wake").text;
      const message = legacyWake(row.message, orders.values(), template);
      if (!message?.trim()) return false;
      row.message = message;
    }
    input.intents = input.intents.filter(id => !closed.has(id));
    if (input.kind === "background") input.continuations = input.continuations?.filter(id => !closed.has(id));
    const remaining = input.kind === "order" ? { kind: "unknown" } : input;
    db.transaction(() => {
      db.conn.query("UPDATE queued_writes SET message = ? WHERE write_id = ?").run(row.message, row.write_id);
      db.conn.query(`UPDATE lead_run_inputs SET input = ? WHERE machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`)
        .run(JSON.stringify(remaining), project.machineId, project.projectId, row.machine_id, row.thread_id, run);
    });
    return true;
  }

  private steerCurrent(row: Row): boolean {
    if (!row.steer_id) return true;
    const stored = steers.get(this.hub.db, row.steer_id);
    if (!stored || "taskId" in stored.steer.target) return true;
    const { steer, by } = stored;
    const order = readWorkstream(this.hub.db.conn, steer.workstreamId);
    if (steer.stage !== "queued" || order?.state !== "open" || !steer.runId) return false;
    const input = runInput(this.hub, order.projectRef, steer.thread, steer.runId);
    if (input?.kind === "steer") {
      const person = getOn(this.hub.db.conn, input.personId);
      if (!person || person.removedAt) return false;
    }
    const device = by.startsWith("key:") && this.hub.auth.keys.get(by.slice(4));
    return !device || allows(device, "operate", order.projectRef.machineId);
  }

  /** Each thread's oldest queued write on the machine, oldest first: a thread's writes go in order, one at a time. A
   * request that waits for its own turn, and what is behind it, waits for the new session too when a person asked the lead
   * to start again. */
  private heads = (machineId: string) =>
    this.hub.db.all<Row>(
      `SELECT * FROM queued_writes q WHERE write_id IN (SELECT MIN(write_id) FROM queued_writes WHERE machine_id = ? GROUP BY thread_id)
         AND NOT EXISTS (SELECT 1 FROM leads l WHERE (l.switch_due >= 3 OR (l.switch_due = 2 AND q.client_request_id LIKE 'chat:%:again:own%')) AND coalesce(l.thread_machine, l.machine_id) = q.machine_id AND l.thread_id = q.thread_id)
         ORDER BY write_id`,
      [machineId],
    ).filter(row => !this.moving.has(`${row.machine_id}/${row.thread_id}`));

  /** Removes the row and reports whether this call did, so each write ends in exactly one event. */
  private take = (row: Row) => this.hub.db.conn.query("DELETE FROM queued_writes WHERE write_id = ?").run(row.write_id).changes === 1;

  private fields(row: Row): Record<string, unknown> {
    return { clientRequestId: row.client_request_id, queuedAt: isoMs(row.queued_ms), ...(row.wake_id === null ? {} : { wakeId: row.wake_id }) };
  }

  /** Appends, logging instead of failing: a lost event must not stop delivery. */
  private emit(event: NewEvent): HubEvent | undefined {
    try {
      return events(this.hub).append(event);
    } catch (error) {
      console.error("event append failed:", error);
      return undefined;
    }
  }

  // The row goes and its final event comes in one transaction: a hub that dies between them must neither lose the event
  // nor leave the row to end a second time.
  private delivered(row: Row, { runId }: Sent, accepted: () => void): void {
    this.hub.db.transaction(() => {
      if (!this.take(row)) return;
      queuedDelivered(this.hub, row.client_request_id);
      accepted();
      const now = this.now();
      this.emit({
        at: isoMs(now),
        type: "write.delivered",
        machineId: row.machine_id,
        threadId: row.thread_id,
        summary: `Queued message to thread ${row.thread_id} on ${row.machine_id} delivered after ${ago(now - row.queued_ms)}`,
        data: { ...this.fields(row), ...(runId === undefined ? {} : { runId }) },
      });
    });
  }

  private expired(row: Row, reason: "ttl" | "refused"): void {
    this.hub.db.transaction(() => {
      if (!this.take(row)) return;
      queuedDropped(this.hub, { machineId: row.machine_id, threadId: row.thread_id }, row.client_request_id);
      redExpired(this.hub, row.client_request_id);
      const now = this.now();
      const [t, m] = [row.thread_id, row.machine_id];
      const summary =
        reason === "ttl"
          ? `Queued message to thread ${t} on ${m} expired undelivered after ${ago(now - row.queued_ms)}`
          : `Queued message to thread ${t} on ${m} dropped: the node refused it`;
      const data: Record<string, unknown> = { ...this.fields(row), reason };
      if (row.steer_id !== null) {
        data.steerId = row.steer_id;
        this.steerExpired?.(row.steer_id, reason);
      }
      this.emit({ at: isoMs(now), type: "write.expired", machineId: m, threadId: t, summary, data });
    });
  }

  /**
   * A write the node may have passed its TTL: it never expires (the node may have it), so the person is told, once, that
   * it waits for its machine to come back online. `write.delivered` (or `write.expired`, refused) still ends it.
   */
  private overdue(row: Row): void {
    this.hub.db.transaction(() => {
      const now = this.now();
      const marked = this.hub.db.conn
        .query("UPDATE queued_writes SET overdue_ms = ? WHERE write_id = ? AND overdue_ms IS NULL AND sent_ms IS NOT NULL")
        .run(now, row.write_id);
      if (marked.changes === 0) return;
      const [t, m] = [row.thread_id, row.machine_id];
      const data: Record<string, unknown> = { ...this.fields(row) };
      if (row.steer_id !== null) {
        data.steerId = row.steer_id;
        this.steerWaiting?.(row.steer_id, m);
      }
      const summary = `Queued message to thread ${t} on ${m} waits for ${m} to come back online after ${ago(now - row.queued_ms)}`;
      this.emit({ at: isoMs(now), type: "write.waiting", machineId: m, threadId: t, summary, data });
    });
  }

  /** One already running reads its queue again: it may wait for another thread's connection. */
  startFlusher(machineId: string): void {
    if (this.stopped.signal.aborted) return;
    if (this.flushers.has(machineId)) return this.changed(machineId);
    this.flushers.add(machineId);
    this.flush(machineId).catch((error) => console.error(`write queue: the flusher for ${machineId} stopped:`, error));
  }

  /**
   * Delivers one machine's queue, each thread's writes in order, waiting for its connection as needed. A thread that
   * can't take a write now (claude logged out under a Gemini lead's) holds back only its own. Ends when it is empty.
   */
  private async flush(machineId: string): Promise<void> {
    const signal = this.stopped.signal;
    try {
      await keepRunning(`write queue: the flusher for ${machineId}`, signal, async () => {
        // Armed before the read, so a change between the read and the wait still ends the wait.
        const wait = new AbortController();
        this.waits.set(machineId, wait);
        const heads = this.heads(machineId);
        if (heads.length === 0) return "done";
        const row = heads.find((h) => this.writer.isConnected(machineId, h.thread_id));
        if (!row) {
          // Until one can go, or the queue changes (a new write, one expired): then it is read again.
          const stop = () => wait.abort();
          signal.addEventListener("abort", stop, { once: true });
          await Promise.race(heads.map((h) => this.writer.awaitLive(machineId, wait.signal, h.thread_id)));
          wait.abort();
          signal.removeEventListener("abort", stop);
          return;
        }
        // One handed to the node before may have reached it: it goes again (the node answers for a run it has), never
        // expired as undelivered.
        if (row.expires_ms <= this.now() && row.sent_ms === null) {
          this.expired(row, "ttl");
          return;
        }
        // Withdrawn between the read and now: nothing to send.
        if (!this.stillQueued(row.write_id)) return;
        const target = { machineId: row.machine_id, threadId: row.thread_id };
        if (((row.wake_id || row.steer_id) && !currentTaskThread(this.hub, target)) ||
            (row.sent_ms === null && (!this.steerCurrent(row) || !this.currentWake(row)))) {
          this.expired(row, "refused");
          return;
        }
        // Stored before the node can have it, so a hub that dies during the send still knows it may have gone.
        const { message, accepted, keptOriginal } = queuedRecovery(this.hub, target, row.client_request_id, row.message, row.sent_ms !== null);
        this.hub.db.conn.query("UPDATE queued_writes SET sent_ms = ? WHERE write_id = ?").run(this.now(), row.write_id);
        this.inFlight.add(row.write_id);
        let result: Sent | typeof TIMED_OUT | WriteError | Error;
        try {
          result = await within(SEND_TIMEOUT_MS, this.writer.sendWith(target, message, row.client_request_id, optsOf(row)));
        } catch (error) {
          result = error as Error;
        } finally {
          this.inFlight.delete(row.write_id);
        }
        if (result === TIMED_OUT) await pause(RETRY_DELAY_MS, signal);
        else if (diskFull(result) || (result instanceof WriteError && result.kind === "DiskFull")) throw result;
        else if (result instanceof Error) {
          // Lost the connection mid-send: wait for it again. Refused on a live connection: retrying won't help.
          if (result instanceof WriteError && result.kind === "MachineNotConnected") {
            // It never left: as unsent as before.
            if (!result.handed && row.sent_ms === null) this.hub.db.conn.query("UPDATE queued_writes SET sent_ms = NULL WHERE write_id = ?").run(row.write_id);
            return;
          }
          if (!this.writer.isConnected(machineId, row.thread_id)) return;
          console.warn(`write queue: the node on ${machineId} refused a queued message to ${row.thread_id}: ${result.message}`);
          this.expired(row, "refused");
        } else {
          if (result.differentText) {
            try {
              await keptOriginal();
            } catch {
              await pause(RETRY_DELAY_MS, signal);
              return;
            }
          }
          this.delivered(row, result, accepted);
        }
      });
    } finally {
      this.flushers.delete(machineId);
      this.waits.delete(machineId);
      // An enqueue racing this exit starts a new flusher.
      try {
        if (!signal.aborted && this.heads(machineId).length) this.startFlusher(machineId);
      } catch (error) {
        console.error("write queue: queued writes not read:", error);
      }
    }
  }

  /**
   * Expires rows as their TTL passes, so a write to a machine that stays away is reported on time. One handed to the node
   * before never expires here: the node may have it, and says so when it is sent again. Past its TTL it is reported as
   * waiting for its machine instead (`overdue`).
   */
  private expiryLoop(): Promise<void> {
    return keepRunning("write queue: the expiry", this.stopped.signal, async () => {
      const now = this.now();
      for (const row of this.hub.db.all<Row>("SELECT * FROM queued_writes WHERE expires_ms <= ? AND sent_ms IS NULL ORDER BY write_id", [now])) {
        if (this.inFlight.has(row.write_id)) continue;
        this.expired(row, "ttl");
        this.changed(row.machine_id);
      }
      for (const row of this.hub.db.all<Row>(
        "SELECT * FROM queued_writes WHERE expires_ms <= ? AND sent_ms IS NOT NULL AND overdue_ms IS NULL ORDER BY write_id",
        [now],
      )) {
        this.overdue(row);
      }
      // Every row not yet expired or reported overdue: one unsent now may be handed over before its TTL passes.
      const next = this.hub.db.conn
        .query<{ next: number | null }, [number]>("SELECT MIN(expires_ms) AS next FROM queued_writes WHERE expires_ms > ? AND overdue_ms IS NULL")
        .get(now)?.next;
      await new Promise<void>((resolve) => {
        this.expiryWake = resolve;
        if (next !== null && next !== undefined) this.expiryTimer = setTimeout(resolve, Math.max(0, next - this.now()));
      });
      clearTimeout(this.expiryTimer);
      this.expiryWake = undefined;
    });
  }
}

/** The executor's send, which arrives with its thread send (executor/mod.rs `send_with`). */
type ExecutorSend = {
  sendWith?(target: ThreadRef, message: string, clientRequestId: string, opts: SendOpts): Promise<Sent>;
};

/**
 * Why a linked machine's runner can't take a write, in one plain sentence (the apps show a held message's first), and
 * what to run there: "Claude isn't signed in on devbox", never the node's request or Claude's raw API error.
 */
export function runnerRefusal(m: string, info: { login?: string; problem?: string; proxy?: unknown }): WriteError | undefined {
  const problem = runnerProblem(info);
  if (problem === undefined) return undefined;
  // The node's own fix names where the key is set ("replace the key in ~/.fleetd/claude.env"), when it says one.
  const nodeFix = /Fix: (.+?)\.?$/u.exec(problem)?.[1];
  const fix = nodeFix === undefined ? runnerFix(info as never, m) : `On ${m}: ${nodeFix}.`;
  if (info.login === "logged_out") return new WriteError("NodeRequestFailed", `Claude isn't signed in on ${m}`, fix);
  const said = (/^.+?[.!?](?=\s|$)/u.exec(problem)?.[0] ?? problem).replace(/[.\s]+$/u, "");
  return new WriteError("NodeRequestFailed", `Claude can't run on ${m}: ${said}`, fix);
}

/**
 * The queue's writer over the hub's executor (queue/ports.rs `impl ThreadWriter for Executors`): a machine takes
 * writes once it is ready (live, and announced online), a linked one whose runner can't run refuses in the runner's
 * words, and a send goes through the executor's `sendWith`. Until the executor has `sendWith`, no machine reads as
 * ready, so every write waits in the queue and none is dropped as refused. A thread on Antigravity or OpenAI runs on its own
 * sign-in, never claude: it takes writes once the machine is live, whatever the machine's Claude login says.
 */
export function executorWriter(hub: Hub): ThreadWriter {
  const ex = () => executors(hub);
  const send = () => (ex() as unknown as ExecutorSend).sendWith;
  const agy = (m: string, threadId: string | undefined) => threadId !== undefined && threadOffClaude(hub, { machineId: m, threadId });
  return {
    isConnected: (m, threadId) => send() !== undefined && (agy(m, threadId) || ex().isReady(m)) && ex().isConnected(m),
    awaitLive: (m, signal, threadId) =>
      send() !== undefined
        ? agy(m, threadId)
          ? ex().awaitLive(m, signal)
          : ex().awaitReady(m, signal)
        : new Promise<void>((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener("abort", () => resolve(), { once: true }))),
    refusal: (m, threadId) => {
      // Only while linked: a machine that is away waits in the queue whatever its runner said last.
      // A workspace that runs no Claude never starts claude: its Claude Code's state refuses nothing (link/join_uses.ts).
      if (!ex().isConnected(m) || agy(m, threadId) || !usesClaude(hub.db)) return undefined;
      const info = ex().cachedRunner(m);
      return info ? runnerRefusal(m, info as never) : undefined;
    },
    sendWith: async (target, message, clientRequestId, opts) => {
      const sendWith = send();
      if (!sendWith) throw new WriteError("MachineNotConnected", `${target.machineId} isn't connected to the workspace`);
      try {
        return await sendWith.call(ex(), target, message, clientRequestId, opts);
      } catch (error) {
        const e = error as { kind?: string; message?: string; extra?: { fix?: string; handed?: boolean } };
        if (saysDiskFull(error)) throw new WriteError("DiskFull", e.message ?? "");
        if (e.kind === "not_connected") throw new WriteError("MachineNotConnected", e.message ?? "", undefined, e.extra?.handed === true);
        if (e.kind === "thread_not_found") throw new WriteError("ThreadNotFound", e.message ?? "");
        throw new WriteError("NodeRequestFailed", e.message ?? String(error), e.extra?.fix);
      }
    },
  };
}

/** The hub's write queue: `writeQueue(hub).send(…)`. */
export const writeQueue = (hub: Hub) => hub.area("write_queue", (h) => new WriteQueue(h, executorWriter(h)));
