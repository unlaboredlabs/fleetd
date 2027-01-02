// The lead chat (nudges.rs): one conversation per project, the main surface. This
// keeps the messages (in order, deduped, announced as `chat.message`), the needs-you state (`chat.waiting`), the
// nudges and the streamed text of the lead's replies. `flow` delivers a human's message to the lead and mirrors the
// lead's replies back; `history` reads what came before the chat into it once per project; `tools` serves the tools.
import type { Database } from "bun:sqlite";
import { streamWords } from "../../shared/chat_markers.ts";
import type {
  ChatActivityEventData,
  ChatWaitNotice,
  ModelStop,
  ChatDelivery,
  ChatDelta,
  ChatItem,
  ChatMessage,
  ChatNudge,
  ChatPart,
  ChatNudgeCleared,
  ChatOpenItem,
  ChatOpenNudge,
  MachineId,
  MemoryRefreshed,
  PersonId,
  PersonRef,
  ProjectChatState,
  ProjectRef,
  RememberedItem,
  SetupChanged,
  VaultImportCard,
} from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { stopIn } from "../usage/classify.ts";
import { stoppedNow } from "../usage/stopped.ts";
import { closedCommand } from "../approvals/outcome.ts";
import { leadWakes } from "../api/leads.ts";
import type { HubDb } from "../store/db.ts";
import { events } from "../store/events.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { ChangeRecords } from "../train/records.ts";
import { show } from "../intake/attachments.ts";
import { find, type FindQuery, keepIndex, showIndexed } from "./find.ts";
import { tokensOf } from "./find_rules.ts";
import { parts as partsOf } from "./parts.ts";
import { addressedIds, askedOrders, closedIds, markAnswers, openIds, replyAnswers } from "./answers.ts";
import { askWaits } from "./asks.ts";
import { answerFinder, readStored } from "./stored_answers.ts";
import { messageFor } from "./whom.ts";
import { statusShown } from "./status_line.ts";
import {
  AGENT_PER_MINUTE,
  asksOver,
  ATTACHMENTS_MAX,
  CHAT_NUDGES_MAX,
  CHAT_OPEN_ITEMS_MAX,
  CHAT_OPEN_NUDGES_MAX,
  CHAT_PAGE_MAX,
  EVENT_MESSAGE_MAX,
  isChatVisible,
  isWaitingChatItem,
  itemOpen,
  jsTake,
  type NewMessage,
  nudgeWaiting,
  offersConnect,
  openQuestions,
  PENDING_MS,
  personalMemory,
  type Reach,
  serialize,
  stripDismissedAsks,
  textOf,
  visibleChatSql,
  waiters,
  waitingIn,
  MERGE_READY_SOURCE,
  mayAsk,
  mergeAskOver,
  postedByHub,
  putAway,
  waitingQuestions,
  waitsFor,
} from "./rules.ts";
import { dismissedAskWake, personRemovedWake } from "./lead_text.ts";
import { workstreamsGet } from "../orders/workstreams.ts";
import { ownerOn } from "../people/store.ts";
import { putRead } from "../chat_reads/store.ts";
import { type ConnectAsk, connectAsk } from "../../../../app/desktop/src/shared/contracts/connect.ts";
import { greeting } from "../../../../app/desktop/src/shared/chatQuestions.ts";
import { type UnseenChat, wroteHere } from "../../../../app/desktop/src/shared/chatUnseen.ts";

/** Compact hidden-card stub emitted in `chat.message` when a settled card exceeds `EVENT_MESSAGE_MAX`, so live clients hide it without refetching an empty `chat_history` page. */
function compactHiddenStub(m: ChatMessage): ChatMessage {
  const base: ChatMessage = {
    messageId: m.messageId,
    projectRef: m.projectRef,
    seq: m.seq,
    author: m.author,
    text: "",
    attachments: [],
    createdAt: m.createdAt,
    state: m.state,
    ...(m.updatedAt !== undefined ? { updatedAt: m.updatedAt } : {}),
  };
  if (m.item !== undefined) {
    base.item =
      m.item.kind === "command_approval"
        ? { kind: "command_approval", requestId: m.item.requestId, machineId: m.item.machineId, state: m.item.state }
        : { kind: "secret_request", requestId: m.item.requestId, name: m.item.name, sink: m.item.sink, text: "", state: m.item.state };
  }
  if (m.vaultImport !== undefined) {
    base.vaultImport = { proposalId: m.vaultImport.proposalId, scope: m.vaultImport.scope, state: m.vaultImport.state, why: "", items: [] };
  }
  if (m.remembered !== undefined) {
    base.remembered = {
      scope: m.remembered.scope,
      text: "",
      ...(m.remembered.hold !== undefined ? { hold: m.remembered.hold } : {}),
      ...(m.remembered.undone === true ? { undone: true } : {}),
    };
  }
  return base;
}

/** How many of the latest lead and people's messages a question for one person may still wait in. */
const WAIT_WINDOW = 100;
/** How far back lastSourceBefore looks past a person's messages its `skip` passes over. */
const SOURCE_ROWS = 50;

export {
  AGENT_PER_MINUTE,
  asksQuestion,
  CHAT_NUDGE_MS,
  CHAT_NUDGES_MAX,
  CHAT_OPEN_ITEMS_MAX,
  CHAT_OPEN_NUDGES_MAX,
  CHAT_PAGE_MAX,
  CHAT_TEXT_MAX,
  isChatVisible,
  isWaitingChatItem,
  jsTake,
  type NewMessage,
  nudgeWaiting,
  serialize,
} from "./rules.ts";

/** One transient system activity recorded for Activity and shown briefly under the lead's bubble. */
export type ChatActivityInput = Omit<ChatActivityEventData, "projectRef"> & {
  /** A project-only partial Undo or rejected hold has no Undo link to look up. */
  sharedMemory?: true;
  /** Optional dedupe key per project so repeated retries/events for the same run emit at most once. */
  source?: string;
};

/** Keep the raw stream for finish(), including after a restart. Apps see only the words, even mid-marker. */
const shownMessage = (m: ChatMessage): ChatMessage =>
  m.author === "lead" && m.state === "streaming" ? { ...m, text: streamWords(m.text) } : m;

const VISIBLE_SQL = visibleChatSql("data");
const TAKEOVER_WAIT = `state = 'live' AND json_extract(data, '$.control') = 'agent'
  AND json_extract(data, '$.takeoverReason') IS NOT NULL`;

const key = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;
const numberOf = (id: string) => Number.parseInt(id.slice(1), 10) || 0;

/** The project's messages whose nudge waits, by the partial index `chat_nudges_waiting`'s condition. */
const WAITING = `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
     AND json_extract(data, '$.nudge') IS NOT NULL
     AND json_extract(data, '$.nudge.cleared') IS NULL ORDER BY seq`;

/**
 * Each project's chat version: a new random value on every write to its messages, by any writer on this connection
 * (the chat's own, an erase, an import), so a cached chat state is read again exactly when its chat changed. Temporary:
 * it lives with the connection, as the cache does, and is no part of the database. Random rather than counted, so a
 * rolled-back write can't bring back a version a state was cached under.
 */
const VERSIONS = `CREATE TEMP TABLE IF NOT EXISTS chat_versions (machine_id TEXT NOT NULL, project_id TEXT NOT NULL,
    v INTEGER NOT NULL, PRIMARY KEY (machine_id, project_id)) WITHOUT ROWID;
  CREATE TEMP TRIGGER IF NOT EXISTS chat_versions_insert AFTER INSERT ON main.chat_messages BEGIN
    INSERT OR REPLACE INTO chat_versions VALUES (NEW.machine_id, NEW.project_id, random()); END;
  CREATE TEMP TRIGGER IF NOT EXISTS chat_versions_update AFTER UPDATE ON main.chat_messages BEGIN
    INSERT OR REPLACE INTO chat_versions VALUES (OLD.machine_id, OLD.project_id, random());
    INSERT OR REPLACE INTO chat_versions VALUES (NEW.machine_id, NEW.project_id, random()); END;
  CREATE TEMP TRIGGER IF NOT EXISTS chat_versions_delete AFTER DELETE ON main.chat_messages BEGIN
    INSERT OR REPLACE INTO chat_versions VALUES (OLD.machine_id, OLD.project_id, random()); END;`;

/** What every project's state reads from the hub's own tables, read once for all of them (`stateBatch`). */
type StateBatch = {
  orderWaits: Map<string, string>;
  takeovers: Set<string>;
  versions?: Map<string, number>;
  onHub: Set<string>;
  nudges: Map<string, ChatMessage[]>;
  /** Changes a person can merge now (train/records.ts). */
  toMerge: Map<string, number>;
};

/** What a project's chat state takes from its messages, kept until they change (`Chat.state`). */
type StateParts = {
  version: number | null | undefined;
  last?: ChatMessage;
  openItems: ChatOpenItem[];
  waiting: (PersonId | undefined)[];
  humanMs?: number;
  leadMs?: number;
};

/** The hub's chat, `chat(hub)`. */
export const chat = (hub: Hub) => hub.area("chat", (h) => new Chat(h));

/** Writes a message's row. Its `may_ask` (hub/inbox) falls to 0 once it asks nothing, and never rises again. */
const WRITE = "UPDATE chat_messages SET data = ?1, may_ask = CASE ?3 WHEN 0 THEN 0 ELSE may_ask END WHERE n = ?2";

/** This bot's own orders among `ids`, with their titles. */
const ordersOf = (c: Database, r: ProjectRef, ids: readonly string[]): Map<string, string> =>
  new Map([...workstreamsGet(c, ids)].filter(([, w]) => w.projectRef.machineId === r.machineId && w.projectRef.projectId === r.projectId).map(([id, w]) => [id, w.title]));

/** Stored message `m`'s parts once what `open`, the same message as `questions` gives it, still asks waits for no answer: what was answered before stays as it was. */
function openOver(m: ChatMessage, open: ChatMessage): ChatMessage["parts"] {
  const over = asksOver(open);
  return over && (m.parts?.map((part, i) => (over[i] === undefined || over[i] === open.parts?.[i] ? part : over[i])) ?? over);
}

export class Chat {
  private readonly db: HubDb;
  private readonly deltas = new Set<(delta: ChatDelta) => void>();
  /** What `chat.waiting` last said per project, so it fires only on a change. */
  private readonly said = new Map<string, string>();
  /** One history read per project at a time. */
  private reading: Promise<void> = Promise.resolve();
  private readonly agentSends = new Map<string, number[]>();
  /** Nudges for lead replies not in the chat yet, by their source: the reason, and when. */
  private readonly pendingNudges = new Map<string, [string, number]>();
  /** One held message on its way to the lead at a time, per project (`flow`). */
  private readonly sendingLocks = new Map<string, Promise<void>>();
  /** Per project, what its chat state takes from its messages, under the chat version it was read at. */
  private readonly states = new Map<string, StateParts>();
  /** Per project, its lead's status line as kept (`checklist`'s `status`), read once; null for none. */
  private readonly statuses = new Map<string, { line: string; atMs: number } | null>();
  /** Per project, when the hub last ended a wait on the person's message without a lead reply (`endsWait`); null if hydrated and none. */
  private readonly waitEnded = new Map<string, number | null>();
  /** Per project, latest actionable warning/danger notice that ended a wait (survives reconnects/reloads/other devices). */
  private readonly waitEndedNotice = new Map<string, { label: string; tone: "warning" | "danger"; atMs: number; stop?: ModelStop } | null>();
  /** Recent activity `source` dedupe keys (`<project>\0<source>`), bounded. */
  private readonly seenActivity = new Set<string>();

  constructor(private readonly hub: Hub) {
    this.db = hub.db;
    // A read-only database (a reader's) has no writes to see, and keeps no cache worth checking.
    if (!this.db.readonly) this.db.conn.run(VERSIONS);
    keepIndex(this.db.conn, this.db.readonly);
  }

  private now(): number {
    return this.hub.clock.now();
  }

  private nowTs(): string {
    return isoMs(this.now());
  }

  /** Counts a new message from agent key `keyId` and says whether it is within the minute's allowance. */
  allowAgent(keyId: string): boolean {
    const now = this.now();
    for (const [k, at] of this.agentSends) {
      const kept = at.filter((t) => now - t < 60_000);
      if (kept.length === 0) this.agentSends.delete(k);
      else this.agentSends.set(k, kept);
    }
    const at = this.agentSends.get(keyId) ?? [];
    if (at.length >= AGENT_PER_MINUTE) return false;
    at.push(now);
    this.agentSends.set(keyId, at);
    return true;
  }

  /** Every streamed append, for the app connections subscribed to a chat; returns the unsubscribe. */
  subscribe(fn: (delta: ChatDelta) => void): () => void {
    this.deltas.add(fn);
    return () => this.deltas.delete(fn);
  }

  historyRead(r: ProjectRef): boolean {
    return !!this.db.conn
      .query("SELECT 1 FROM chat_projects WHERE machine_id = ?1 AND project_id = ?2")
      .get(r.machineId, r.projectId);
  }

  /** Reads the project's past into the chat once: `entries` in time order, then the mark. */
  async readHistory(r: ProjectRef, entries: () => Promise<NewMessage[]> | NewMessage[]): Promise<void> {
    if (this.historyRead(r)) return;
    const before = this.reading;
    let done!: () => void;
    this.reading = new Promise((resolve) => (done = resolve));
    try {
      await before;
      if (this.historyRead(r)) return;
      const list = [...(await entries())].sort((a, b) => (a.createdMs ?? 0) - (b.createdMs ?? 0));
      const now = this.now();
      this.db.transaction((c) => {
        for (const e of list) this.insertQuietOn(c, r, e);
        c.query("INSERT OR IGNORE INTO chat_projects (machine_id, project_id, history_ms) VALUES (?1, ?2, ?3)").run(
          r.machineId,
          r.projectId,
          now,
        );
      });
    } finally {
      done();
    }
  }

  /** When the project's history was read: messages of records older than this are history. */
  historyMs(r: ProjectRef): number | undefined {
    return (
      this.db.conn
        .query<{ history_ms: number }, [string, string]>("SELECT history_ms FROM chat_projects WHERE machine_id = ?1 AND project_id = ?2")
        .get(r.machineId, r.projectId)?.history_ms ?? undefined
    );
  }

  /** Adds a message without announcing it; the same request or source returns the stored one. */
  private insertQuiet(r: ProjectRef, n: NewMessage): { message: ChatMessage; created: boolean } {
    return this.db.transaction((c) => this.insertQuietOn(c, r, n));
  }

  /** Same as `insertQuiet`, on a caller-owned transaction (for batch backfills in `readHistory`). */
  private insertQuietOn(c: Database, r: ProjectRef, n: NewMessage): { message: ChatMessage; created: boolean } {
    const createdMs = n.createdMs ?? this.now();
    {
      const existing = c
        .query<{ data: string }, [string, string, string | null, string | null]>(
          `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
           AND ((request IS NOT NULL AND request = ?3) OR (source IS NOT NULL AND source = ?4))`,
        )
        .get(r.machineId, r.projectId, n.request ?? null, n.source ?? null);
      if (existing) return { message: readStored(c, existing.data), created: false };
      const { seq } = c
        .query<{ seq: number }, [string, string]>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2",
        )
        .get(r.machineId, r.projectId) as { seq: number };
      const inserted = c
        .query(
          `INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, request, source, held, data)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '{}')`,
        )
        .run(r.machineId, r.projectId, seq, createdMs, n.request ?? null, n.source ?? null, n.held ? 1 : 0);
      const rowid = Number(inserted.lastInsertRowid);
      const author = n.author ?? "system";
      const text = textOf(n.text ?? "");
      const message: ChatMessage = {
        messageId: `m${rowid}`,
        projectRef: r,
        seq,
        author,
        text,
        attachments: (n.attachments ?? []).slice(0, ATTACHMENTS_MAX),
        createdAt: isoMs(createdMs),
        state: n.streaming ? "streaming" : "final",
      };
      if (n.request) message.clientRequestId = n.request;
      if (n.delivery !== undefined) message.delivery = n.delivery;
      if (n.by !== undefined) {
        const by = [...n.by].slice(0, 120).join("");
        if (by.length > 0 && !/[\r\n]/.test(by)) message.by = by;
      }
      if (n.person !== undefined) message.person = n.person;
      if (n.lead !== undefined) message.lead = n.lead;
      if (n.mentions !== undefined && n.mentions.length > 0) message.mentions = n.mentions;
      if (author === "human" && n.chips?.length) message.chips = n.chips;
      if (n.mentionFrom !== undefined) message.mentionFrom = n.mentionFrom;
      if (n.for !== undefined) message.for = n.for;
      if (n.client !== undefined) message.client = n.client;
      if (n.replyTo !== undefined) message.replyTo = n.replyTo;
      if (n.inbox) message.inbox = true;
      if (n.item !== undefined) message.item = n.item;
      if (n.history !== undefined) message.history = n.history;
      this.stampFor(message);
      if (n.remembered !== undefined) message.remembered = n.remembered;
      if (n.endsWait === true) message.endsWait = true;
      if (n.stop) message.stop = true;
      if (n.memoryRefreshed !== undefined) message.memoryRefreshed = n.memoryRefreshed;
      if (n.worktreesKept !== undefined) message.worktreesKept = n.worktreesKept;
      if (n.skillSaved !== undefined) message.skillSaved = n.skillSaved;
      if (n.setupChanged !== undefined) message.setupChanged = n.setupChanged;
      if (n.artifact !== undefined) message.artifact = n.artifact;
      if (n.vaultImport !== undefined) message.vaultImport = n.vaultImport;
      if (n.skills && n.skills.length > 0) message.skills = n.skills;
      let rawParts = author === "lead" && !n.streaming ? partsOf(text) : undefined;
      if (n.history === undefined && rawParts?.some((p) => p.block?.kind === "ask")) {
        const kept = stripDismissedAsks(text, rawParts, this.asked(r));
        message.text = kept.text;
        rawParts = kept.parts;
      }
      const parts = show(c, r, rawParts);
      if (parts) message.parts = parts;
      this.answers(c, message, n.source, n.reach);
      // A `reply` always names what it answers, even when a later bubble of its words opens with no id.
      if (author === "lead" && message.addressed === undefined && n.addressed?.length) message.addressed = [...n.addressed];
      c.query(WRITE).run(serialize(message), rowid, mayAsk(message) ? 1 : 0);
      if (!this.db.readonly) showIndexed(c, rowid, message);
      // Written here, so the chat is read up to it on each of the writer's devices. Their apps hear of it by the message
      // itself, so no `chat.reads` goes out.
      if (author === "human" && message.replyTo) this.settled(message.replyTo.messageId, r);
      if (message.person && wroteHere(message, message.person.personId)) putRead(c, message.person.personId, r, seq);
      return { message, created: true };
    }
  }

  /**
   * A final lead message's `[m12]` markers stripped, and the person's messages its bubbles answer set (answers.ts). One
   * the hub posts in the lead's name (`postedByHub`) answers nobody.
   */
  private answers(c: Database, m: ChatMessage, source?: string, reach?: (person: ChatMessage, bound?: string[]) => Reach): void {
    if (m.author !== "lead" || m.state !== "final") return;
    if (m.history !== undefined) {
      if (m.history === "lead_message" && /\[(?:reply:|closes m)/.test(m.text)) markAnswers(m, () => undefined);
      return;
    }
    const addressed = postedByHub(source) ? [] : (addressedIds(m) ?? this.reached(c, m, reach));
    const orders = askedOrders(m);
    markAnswers(m, answerFinder(c, m), false, orders.length === 0 ? undefined : ordersOf(c, m.projectRef, orders));
    if (addressed !== undefined) m.addressed = addressed;
  }

  /**
   * What a reply naming no message answers, read from the person's messages no lead answer covers yet (`openIds`), and
   * where each stood when its turn wrote it (`reach`, from the lead's runs, a send's or the launch its dispatch was bound
   * to; one waiting for an ask stood earlier). Those that hadn't reached that turn (held, or still waiting behind it)
   * it never answers. Of those in the turn, one alone is what it answers: undefined when no
   * other waits (the reply answers it, as any reply naming none), else its id, so one from an earlier turn stays open.
   * Several the turn took in leave it ambiguous, even when a reply already named one of them, so it answers none (`[]`)
   * and each open one stays open for an answer that names it: which one it meant is never read from its words. A turn
   * with none of the person's (a wake's, the ask for them) answers what they last said, as before, unless one waits for
   * an ask the lead hasn't had yet, queued or deferred (unanswered.ts): then it answers none, and that ask still goes.
   * One a Send Now pushed aside is left to a reply naming it (`interrupted`). One whose turn ended before this one
   * that no turn's end has checked yet (`unchecked`, asks.ts facts) waits for its unanswered check, as one deferred.
   */
  private reached(c: Database, m: ChatMessage, reach?: (person: ChatMessage, bound?: string[]) => Reach): string[] | undefined {
    const rows = c
      .query<{ data: string; held: number }, [string, string, number]>(
        `SELECT data, held FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3
         AND json_extract(data, '$.author') IN ('human', 'lead') AND json_extract(data, '$.history') IS NULL
         ORDER BY seq DESC LIMIT 50`,
      )
      .all(m.projectRef.machineId, m.projectRef.projectId, m.seq)
      .map((row) => ({ prior: readStored(c, row.data), held: row.held !== 0 }));
    const open = openIds(rows.map((p) => p.prior));
    const aside = new Set(rows.flatMap((p) => (p.prior.author === "human" ? (p.prior.interrupted ?? []) : [])));
    const people = rows.filter((p) => p.prior.author === "human" && !aside.has(p.prior.messageId));
    const bound = reach ? this.boundRuns(c, m.projectRef, people.map((p) => p.prior.messageId)) : new Map<string, string[]>();
    const stood = (p: (typeof rows)[number]) => reach?.(p.prior, bound.get(p.prior.messageId));
    // A message waiting for an ask (queued or deferred) is one whose turn already ended, unless its run says it's in
    // this one (its own turn, after it was steered into one that ended).
    const waiting = people
      .filter((p) => open.has(p.prior.messageId))
      .map((p) => {
        const waits = askWaits(this.hub, m.projectRef, p.prior.messageId);
        const at = p.held ? ("held" as const) : stood(p);
        return { person: p.prior, waits, stood: waits && reach && at !== "in" && at !== "held" ? ("earlier" as const) : at };
      });
    const inTurn = waiting.filter((p) => p.stood === undefined || p.stood === "in");
    const took = people.filter((p) => !p.held && stood(p) === "in");
    if (inTurn.length > 1 || (inTurn.length === 1 && took.some((p) => p.prior.messageId !== inTurn[0]!.person.messageId))) return [];
    if (inTurn.length === 1) return waiting.length === 1 ? undefined : [inTurn[0]!.person.messageId];
    const unasked = waiting.some((p) => p.stood !== "earlier" || p.waits);
    return unasked ? [] : undefined;
  }

  /**
   * The runs other than their sends that each of the person's messages `ids` went in by: a fresh session's launch, or a
   * replacement's first turn that took them in as unanswered (`unanswered`, recovery work only, never authority), or an
   * ask's run that asked for them (`asked`).
   */
  private boundRuns(c: Database, r: ProjectRef, ids: string[]): Map<string, string[]> {
    const bound = new Map<string, string[]>();
    if (ids.length === 0) return bound;
    const rows = c
      .query<{ run_id: string; id: string }, [string, string, string]>(
        `SELECT l.run_id, j.value AS id FROM lead_run_inputs l,
         json_each(l.input) field, json_each(l.input, '$.' || field.key) j
         WHERE l.machine_id = ?1 AND l.project_id = ?2 AND json_extract(l.input, '$.kind') IN ('chat', 'unknown')
         AND field.key IN ('messageIds', 'unanswered', 'asked', 'cutOff')
         AND j.value IN (SELECT value FROM json_each(?3))`,
      )
      .all(r.machineId, r.projectId, JSON.stringify(ids));
    for (const row of rows) bound.set(row.id, [...(bound.get(row.id) ?? []), row.run_id]);
    return bound;
  }

  /**
   * The person's messages in the session that no lead answer covers (answers.ts `openIds`), oldest first, of the
   * project's recent chat. Held ones aren't in the session yet; history isn't the person's.
   */
  open(r: ProjectRef, limit = 100): ChatMessage[] {
    const recent = this.many(
      `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 0
       AND json_extract(data, '$.author') IN ('human', 'lead') AND json_extract(data, '$.history') IS NULL
       ORDER BY seq DESC LIMIT ?3`,
      r.machineId,
      r.projectId,
      limit,
    );
    const ids = openIds(recent);
    return recent.filter((m) => m.author === "human" && ids.has(m.messageId)).reverse();
  }

  /**
   * A lead's final message is for the person its turn worked for (whom.ts): set once, as it lands. A message the
   * person set, an item, history or a reply still streaming gets none here.
   */
  private stampFor(m: ChatMessage): void {
    if (m.author !== "lead" || m.state !== "final" || m.for !== undefined || m.item !== undefined || m.history !== undefined) return;
    const person = messageFor(this.hub, m.projectRef, parseMs(m.createdAt) ?? this.now());
    if (person) m.for = person;
  }

  /** Adds a message and announces it. The same request or source returns the stored message, announced once. */
  add(r: ProjectRef, n: NewMessage): { message: ChatMessage; created: boolean } {
    const { message, created } = this.insertQuiet(r, n);
    if (created) {
      this.takenBack(message, n.text ?? "");
      if (
        message.history === undefined &&
        (message.author === "human" ||
          (message.author === "lead" && message.state === "final" && message.item === undefined && message.vaultImport === undefined))
      ) {
        this.waitEndedNotice.set(key(r), null);
      }
      this.landed(n.source, n.nudge, message);
      this.announce(message);
      this.mirrorMentionReply(message);
    }
    return { message, created };
  }

  /** Records a system activity (transient status under the lead + Activity tab), never a persistent chat line. */
  activity(r: ProjectRef, input: ChatActivityInput): void {
    if (input.source !== undefined) {
      const seenKey = `${key(r)}\0${input.source}`;
      if (this.seenActivity.has(seenKey)) return;
      this.seenActivity.add(seenKey);
      if (this.seenActivity.size > 1_000) {
        const oldest = this.seenActivity.values().next().value;
        if (oldest !== undefined) this.seenActivity.delete(oldest);
      }
    }
    const label = jsTake(input.label.trim().replace(/\s+/gu, " "), 400);
    if (!label) return;
    const detail = input.detail !== undefined ? jsTake(input.detail.trim(), 400) : undefined;
    const data: ChatActivityEventData = {
      projectRef: r,
      label,
      ...(detail ? { detail } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.tone !== undefined ? { tone: input.tone } : {}),
      ...(input.endsWait === true ? { endsWait: true as const } : {}),
      ...(input.stop ? { stop: input.stop } : {}),
      ...(input.sharedMemory ? { sharedMemory: true } : {}),
      ...(input.memoryId !== undefined ? { memoryId: input.memoryId } : {}),
      ...(input.setupId !== undefined ? { setupId: input.setupId } : {}),
      ...(input.setupKind !== undefined ? { setupKind: input.setupKind } : {}),
      ...(input.undone === true ? { undone: true as const } : {}),
      ...(input.skillName !== undefined ? { skillName: jsTake(input.skillName, 120) } : {}),
    };
    const now = this.now();
    if (input.endsWait === true) {
      const k = key(r);
      this.waitEnded.set(k, now);
      if (input.tone === "warning" || input.tone === "danger") {
        this.waitEndedNotice.set(k, { label, tone: input.tone, atMs: now, ...(input.stop ? { stop: input.stop } : {}) });
      } else {
        this.waitEndedNotice.set(k, null);
      }
    }
    events(this.hub).append({
      at: isoMs(now),
      type: "chat.activity",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: detail ? jsTake(`${label}: ${detail}`, 200) : jsTake(label, 200),
      data,
    });
    if (input.endsWait === true) this.tellState(this.state(r, false));
  }

  /** An inline item (a secret to enter, a command to approve) as a lead message. */
  item(r: ProjectRef, item: ChatItem, person?: PersonRef): ChatMessage {
    const text = closedCommand(item);
    return this.add(r, { author: "lead", ...(text ? { text } : { item }), source: `item:${item.requestId}`, ...(person ? { for: person } : {}) }).message;
  }

  /** An item's new state, in place. */
  updateItem(requestId: string, item: ChatItem): ChatMessage | undefined {
    const message = this.bySourceAnywhere(`item:${requestId}`);
    if (!message) return undefined;
    const text = closedCommand(item);
    if (text) {
      if (!message.item && message.text === text) return message;
      delete message.item;
      message.text = text;
    } else {
      if (JSON.stringify(message.item) === JSON.stringify(item)) return message;
      message.item = item;
    }
    message.updatedAt = this.nowTs();
    this.put(message);
    this.announce(message);
    return message;
  }

  /** A remembered line's new state, in place, and its words when they change (a held line kept or not). */
  setRemembered(message: ChatMessage, remembered: RememberedItem, text?: string): ChatMessage {
    message.remembered = remembered;
    if (text !== undefined) message.text = text;
    message.updatedAt = this.nowTs();
    this.put(message);
    this.announce(message);
    return message;
  }

  /** A setup line's new state, in place, once a person undoes it. */
  setSetupChanged(message: ChatMessage, changed: SetupChanged): ChatMessage {
    message.setupChanged = changed;
    message.updatedAt = this.nowTs();
    this.put(message);
    this.announce(message);
    return message;
  }

  /** A vault import card's state, in place, once the person imports or dismisses it. */
  setVaultImport(message: ChatMessage, card: VaultImportCard): ChatMessage {
    message.vaultImport = card;
    message.updatedAt = this.nowTs();
    this.put(message);
    this.announce(message);
    return message;
  }

  /**
   * How a held message went in, in place. The apps keep the copy with the later stamp, and its first copy (queued) was
   * announced as it was stored, so this one is stamped after it even within the same millisecond: an unchanged stamp
   * kept a delivered message drawn as queued (2026-11-11).
   */
  setDelivery(message: ChatMessage, delivery: ChatDelivery, payerWait?: string): ChatMessage {
    if (delivery === "turn" && this.db.conn.query("SELECT 1 FROM queued_writes WHERE client_request_id = ?").get(`chat:${message.messageId}`)) delivery = "queued";
    if (message.delivery === delivery && message.payerWait === payerWait) return message;
    const before = parseMs(message.updatedAt ?? message.createdAt) ?? 0;
    const out = { ...message, delivery, updatedAt: isoMs(Math.max(this.now(), before + 1)) };
    if (payerWait === undefined) delete out.payerWait;
    else out.payerWait = payerWait;
    this.put(out);
    this.announce(out);
    return out;
  }

  /**
   * The machine a person's message waits on to come back online (`ChatMessage.waitingOn`), or none, in place; stamped
   * after its last copy as setDelivery is, so the apps keep this one.
   */
  setWaitingOn(message: ChatMessage, machineId: MachineId | undefined): ChatMessage {
    if (message.waitingOn === machineId) return message;
    const { waitingOn: _, ...rest } = message;
    const before = parseMs(message.updatedAt ?? message.createdAt) ?? 0;
    const out: ChatMessage = { ...rest, ...(machineId === undefined ? {} : { waitingOn: machineId }), updatedAt: isoMs(Math.max(this.now(), before + 1)) };
    this.put(out);
    this.announce(out);
    return out;
  }

  /**
   * The person's earlier messages a Send Now message's turn may have stopped on (`ChatMessage.interrupted`), or none,
   * in place: the caller's copy carries them on to its later writes (its delivery). `said`: those the chat said no reply
   * named, kept (`interruptedSaid`) so none waits on the lead again.
   */
  setInterrupted(message: ChatMessage, ids: readonly string[], said: readonly string[] = []): ChatMessage {
    const was = message.interruptedSaid ?? [];
    const saidNow = [...was, ...said.filter((id) => !was.includes(id))];
    const same = (message.interrupted ?? []).join(" ") === ids.join(" ") && saidNow.length === was.length;
    if (same) return message;
    if (ids.length > 0) message.interrupted = [...ids];
    else delete message.interrupted;
    if (saidNow.length > 0) message.interruptedSaid = saidNow;
    message.updatedAt = isoMs(Math.max(this.now(), (parseMs(message.updatedAt ?? message.createdAt) ?? 0) + 1));
    this.put(message);
    this.announce(message);
    return message;
  }

  setTurnEnd(message: ChatMessage, outcome: { turnFailed: string } | { turnStopped: true } | undefined): ChatMessage {
    if (!outcome && !message.turnFailed && !message.turnStopped) return message;
    delete message.turnFailed;
    delete message.turnStopped;
    Object.assign(message, outcome);
    message.updatedAt = isoMs(Math.max(this.now(), (parseMs(message.updatedAt ?? message.createdAt) ?? 0) + 1));
    this.put(message);
    this.announce(message);
    return message;
  }

  /** The runs other than their sends that each of the person's messages `ids` went in by (`boundRuns`). */
  runsBound(r: ProjectRef, ids: string[]): Map<string, string[]> {
    return this.boundRuns(this.db.conn, r, ids);
  }

  /** A "Memory refreshed" line's changes, in place, as Undo marks them. */
  setMemoryRefreshed(message: ChatMessage, refreshed: MemoryRefreshed): ChatMessage {
    message.memoryRefreshed = refreshed;
    message.updatedAt = this.nowTs();
    this.put(message);
    this.announce(message);
    return message;
  }

  private one(sql: string, ...params: (string | number | null)[]): ChatMessage | undefined {
    const row = this.db.conn.query<{ data: string }, (string | number | null)[]>(sql).get(...params);
    return row ? readStored(this.db.conn, row.data) : undefined;
  }

  private many(sql: string, ...params: (string | number | null)[]): ChatMessage[] {
    return this.db.conn
      .query<{ data: string }, (string | number | null)[]>(sql)
      .all(...params)
      .flatMap((row) => {
        try {
          return [readStored(this.db.conn, row.data)];
        } catch {
          return [];
        }
      });
  }

  /** The message a human's request stored, if any. */
  byRequest(r: ProjectRef, request: string): ChatMessage | undefined {
    return this.one(
      "SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND request = ?3",
      r.machineId,
      r.projectId,
      request,
    );
  }

  /** A human message waits for the project's lead to start. */
  hold(message: ChatMessage): void {
    if (!message.turnStopped) this.setHeld(message, true);
  }

  /** The held message went to the lead. */
  release(message: ChatMessage): void {
    this.setHeld(message, false);
  }

  private setHeld(message: ChatMessage, held: boolean): void {
    this.db.conn.query("UPDATE chat_messages SET held = ?1 WHERE n = ?2").run(held ? 1 : 0, numberOf(message.messageId));
  }

  /** The project's turn to send a held message: resolves with the release once the one before is done. */
  async sending(r: ProjectRef): Promise<() => void> {
    const k = key(r);
    const before = this.sendingLocks.get(k) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chained = before.then(() => mine);
    this.sendingLocks.set(k, chained);
    await before;
    return () => {
      release();
      if (this.sendingLocks.get(k) === chained) this.sendingLocks.delete(k);
    };
  }

  isHeld(message: ChatMessage): boolean {
    const row = this.db.conn
      .query<{ held: number }, [number]>("SELECT held FROM chat_messages WHERE n = ?1")
      .get(numberOf(message.messageId));
    return !!row?.held;
  }

  /** A message by its id ("m<n>"). */
  byId(id: string): ChatMessage | undefined {
    const n = id.startsWith("m") ? Number.parseInt(id.slice(1), 10) || 0 : 0;
    return this.one("SELECT data FROM chat_messages WHERE n = ?1", n);
  }

  /**
   * The requests whose inline item still reads open or approved: the ones a missed event could leave stale. By the
   * partial index `chat_items_unsettled`'s condition.
   */
  unsettledRequests(): string[] {
    return this.db.conn
      .query<{ id: string | null }, []>(
        `SELECT DISTINCT json_extract(data, '$.item.requestId') AS id FROM chat_messages
         WHERE json_extract(data, '$.item.state') IN ('open', 'approved')`,
      )
      .all()
      .flatMap((r) => (r.id ? [r.id] : []));
  }

  /** The projects with a held message. */
  heldProjects(): ProjectRef[] {
    return this.db.conn
      .query<{ machine_id: string; project_id: string }, []>("SELECT DISTINCT machine_id, project_id FROM chat_messages WHERE held = 1")
      .all()
      .map((r) => ({ machineId: r.machine_id, projectId: r.project_id }));
  }

  /** The project's held messages, oldest first. */
  held(r: ProjectRef): ChatMessage[] {
    return this.many(
      "SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 1 ORDER BY seq",
      r.machineId,
      r.projectId,
    );
  }

  /** The project's messages still streaming whose source starts with `prefix`. */
  streamingFrom(r: ProjectRef, prefix: string): ChatMessage[] {
    return this.many(
      `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
       AND substr(source, 1, length(?3)) = ?3 AND json_extract(data, '$.state') = 'streaming'
       ORDER BY seq`,
      r.machineId,
      r.projectId,
      prefix,
    );
  }

  /**
   * Changes the stored message `id` where it is, read and written in one transaction, so what another writer put
   * there meanwhile isn't overwritten by an older copy. `f` says whether it changed anything; the message as written
   * when it did, else undefined.
   */
  update(id: string, f: (m: ChatMessage) => boolean): ChatMessage | undefined {
    const n = numberOf(id);
    return this.db.transaction((c: Database) => {
      const row = c.query<{ data: string }, [number]>("SELECT data FROM chat_messages WHERE n = ?1").get(n);
      if (!row) return undefined;
      const message = readStored(c, row.data);
      if (!f(message)) return undefined;
      c.query(WRITE).run(serialize(message), n, mayAsk(message) ? 1 : 0);
      if (!this.db.readonly) showIndexed(c, n, message);
      return message;
    });
  }

  put(message: ChatMessage): void {
    this.db.conn.query(WRITE).run(serialize(message), numberOf(message.messageId), mayAsk(message) ? 1 : 0);
    if (!this.db.readonly) showIndexed(this.db.conn, numberOf(message.messageId), message);
  }

  private bySourceAnywhere(source: string): ChatMessage | undefined {
    return this.one("SELECT data FROM chat_messages WHERE source = ?1 ORDER BY n DESC LIMIT 1", source);
  }

  /**
   * The source of the newest message, written at or before `atMs`, that is either one whose source opens with `prefix`
   * or a person's (whose source is none): so a person's message after a lead's shows it no longer the latest. A person's
   * message `skip` passes, or one still held (never sent to the lead, left out before the limit), is passed over, as if not yet written.
   */
  lastSourceBefore(r: ProjectRef, prefix: string, atMs: number, skip?: (m: ChatMessage) => boolean): string | undefined {
    const rows = this.db.conn
      .query<{ source: string | null; data: string }, [string, string, string, number]>(
        `SELECT source, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND created_ms <= ?4
         AND (substr(source, 1, length(?3)) = ?3 OR (json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL AND held = 0))
         ORDER BY created_ms DESC, seq DESC LIMIT ${SOURCE_ROWS}`,
      )
      .all(r.machineId, r.projectId, prefix, atMs);
    for (const row of rows) {
      // A person's message has no source, or a `mention:` one when it came from another bot's chat.
      if (row.source?.startsWith(prefix) !== true && skip?.(JSON.parse(row.data) as ChatMessage)) continue;
      return row.source ?? undefined;
    }
    return undefined;
  }

  /** When the hub wrote the newest message whose source opens with one of `prefixes`. */
  newestWith(r: ProjectRef, prefixes: string[]): number | undefined {
    let newest: number | undefined;
    for (const prefix of prefixes) {
      const row = this.db.conn
        .query<{ at: number | null }, [string, string, string]>(
          "SELECT MAX(created_ms) AS at FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND substr(source, 1, length(?3)) = ?3",
        )
        .get(r.machineId, r.projectId, prefix);
      if (row?.at != null && (newest === undefined || row.at > newest)) newest = row.at;
    }
    return newest;
  }

  /** The sources of every message whose source opens with one of `prefixes`. */
  sourcesWith(r: ProjectRef, prefixes: string[]): string[] {
    return prefixes.flatMap((prefix) =>
      this.db.conn
        .query<{ source: string }, [string, string, string]>(
          "SELECT source FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND substr(source, 1, length(?3)) = ?3",
        )
        .all(r.machineId, r.projectId, prefix)
        .map((row) => row.source),
    );
  }

  /** People's messages the hub wrote after `atMs` and sent to the lead (none still held), oldest first, with when it wrote each. */
  peopleAfter(r: ProjectRef, atMs: number): { message: ChatMessage; createdMs: number }[] {
    return this.db.conn
      .query<{ data: string; created_ms: number }, [string, string, number]>(
        `SELECT data, created_ms FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3
         AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL AND held = 0
         ORDER BY created_ms, seq LIMIT ${SOURCE_ROWS}`,
      )
      .all(r.machineId, r.projectId, atMs)
      .map((row) => ({ message: JSON.parse(row.data) as ChatMessage, createdMs: row.created_ms }));
  }

  bySource(r: ProjectRef, source: string): ChatMessage | undefined {
    return this.one(
      "SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND source = ?3",
      r.machineId,
      r.projectId,
      source,
    );
  }

  /** Appends streamed text to a streaming message and sends it to subscribers, with the length it had before. */
  append(message: ChatMessage, append: string): ChatMessage {
    if (!append) return message;
    const now = this.nowTs();
    let offset = 0;
    const appended = this.update(message.messageId, (m) => {
      if (m.state !== "streaming") return false;
      offset = shownMessage(m).text.length;
      m.text = textOf(m.text + append);
      m.updatedAt = now;
      return true;
    });
    if (!appended) return message;
    let rest = shownMessage(appended).text.slice(offset);
    let at = offset;
    // Frames carry at most 4000 UTF-16 units.
    while (rest.length > 0) {
      const part = jsTake(rest, 4000) || rest.slice(0, 2);
      const delta: ChatDelta = {
        projectRef: appended.projectRef,
        messageId: appended.messageId,
        seq: appended.seq,
        offset: at,
        append: part,
      };
      for (const fn of this.deltas) fn(delta);
      at += part.length;
      rest = rest.slice(part.length);
    }
    return appended;
  }

  /** A streamed message is complete: its final text, announced, written onto the stored message. */
  finish(message: ChatMessage, text: string): ChatMessage {
    let final = textOf(text);
    const now = this.nowTs();
    let rawParts = message.author === "lead" ? partsOf(final) : undefined;
    if (message.history === undefined && rawParts?.some((p) => p.block?.kind === "ask")) {
      const kept = stripDismissedAsks(final, rawParts, this.asked(message.projectRef));
      final = kept.text;
      rawParts = kept.parts;
    }
    const leadParts = message.author === "lead" ? show(this.db.conn, message.projectRef, rawParts) : undefined;
    const done = (m: ChatMessage) => {
      if (m.author === "lead") {
        if (leadParts) m.parts = leadParts;
        else delete m.parts;
        if (m.item === undefined && m.vaultImport === undefined && m.history === undefined) {
          this.waitEndedNotice.set(key(m.projectRef), null);
        }
      }
      m.text = final;
      m.state = "final";
      m.updatedAt = now;
      this.answers(this.db.conn, m);
      this.stampFor(m);
      return true;
    };
    let out = this.update(message.messageId, done);
    if (!out) {
      done(message);
      this.put(message);
      out = message;
    }
    // A stream that began before opt-in first asks its question when it finishes.
    if (mayAsk(out) && this.inboxes().some((p) => p.sinceMs > Date.parse(out.createdAt))) this.stay(out.messageId);
    this.takenBack(out, final);
    this.announce(out);
    this.mirrorMentionReply(out);
    return out;
  }

  private projectExists(r: ProjectRef): boolean {
    return (
      this.db.conn
        .query("SELECT 1 FROM projects WHERE machine_id = ?1 AND project_id = ?2")
        .get(r.machineId, r.projectId) !== null
    );
  }

  /**
   * When a bot's lead lands a final reply after one or more cross-bot `@mention` human messages (since its previous
   * final reply), mirror that reply back into each origin bot's chat as a quiet agent line with `mentionFrom`.
   */
  private mirrorMentionReply(reply: ChatMessage): void {
    if (reply.author !== "lead" || reply.state !== "final" || reply.history !== undefined || reply.item !== undefined) return;
    if (reply.text.trim() === "") return;
    try {
      const to = reply.projectRef;
      const prevLeadSeq =
        this.db.conn
          .query<{ seq: number | null }, [string, string, number]>(
            `SELECT MAX(seq) AS seq FROM chat_messages
             WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3
               AND json_extract(data, '$.author') = 'lead'
               AND json_extract(data, '$.history') IS NULL
               AND json_extract(data, '$.item') IS NULL
               AND json_extract(data, '$.state') = 'final'`,
          )
          .get(to.machineId, to.projectId, reply.seq)?.seq ?? 0;
      const pending = this.many(
        `SELECT data FROM chat_messages
         WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND seq < ?4
           AND json_extract(data, '$.author') = 'human'
           AND json_extract(data, '$.history') IS NULL
           AND json_extract(data, '$.mentionFrom') IS NOT NULL
         ORDER BY seq`,
        to.machineId,
        to.projectId,
        prevLeadSeq,
        reply.seq,
      );
      if (pending.length === 0) return;
      const toTitle = this.title(to) ?? to.projectId;
      const seen = new Set<string>();
      for (const m of pending) {
        const origin = m.mentionFrom;
        if (!origin) continue;
        const from: ProjectRef = { machineId: origin.machineId, projectId: origin.projectId };
        if (from.machineId === to.machineId && from.projectId === to.projectId) continue;
        const k = key(from);
        if (seen.has(k)) continue;
        seen.add(k);
        if (!this.projectExists(from)) continue;
        this.add(from, {
          author: "agent",
          by: toTitle,
          text: reply.text,
          source: `mention-reply:${to.machineId}/${to.projectId}:${reply.messageId}`,
          mentionFrom: {
            machineId: to.machineId,
            projectId: to.projectId,
            title: toTitle,
            messageId: reply.messageId,
          },
        });
      }
    } catch (error) {
      console.warn("chat: mention reply not mirrored:", error);
    }
  }

  /** The project's title, as everything a person reads names it; never its id. */
  private title(r: ProjectRef): string | undefined {
    const row = this.db.conn
      .query<{ title: string | null }, [string, string]>(
        "SELECT json_extract(data, '$.title') AS title FROM projects WHERE machine_id = ?1 AND project_id = ?2",
      )
      .get(r.machineId, r.projectId);
    const title = row?.title ?? undefined;
    return title && title.trim() ? title : undefined;
  }

  announce(message: ChatMessage): void {
    // Updating a pre-Activity memory line (Undo) must not copy personal entries into the shared log.
    if (personalMemory(message)) return;
    const r = message.projectRef;
    const full = serialize(shownMessage(message));
    const who = { human: "You", lead: "The lead", agent: "An agent" }[message.author as string] ?? "fleetd";
    const title = this.title(r);
    // When a large (> EVENT_MESSAGE_MAX) waiting card settles, omitting `message` would force live clients to refetch
    // via chat_history — which hides settled cards and returns []. Emit a compact hidden stub so clients hide it live.
    const embedded =
      Buffer.byteLength(full) <= EVENT_MESSAGE_MAX
        ? JSON.parse(full)
        : !isChatVisible(message)
          ? compactHiddenStub(message)
          : undefined;
    events(this.hub).append({
      at: this.nowTs(),
      type: "chat.message",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: title === undefined ? `${who} in a bot's chat` : `${who} in the chat of ${[...title].slice(0, 60).join("")}`,
      data: {
        projectRef: r,
        messageId: message.messageId,
        seq: message.seq,
        author: message.author,
        state: message.state,
        ...(embedded !== undefined ? { message: embedded } : message.person !== undefined ? { personId: message.person.personId } : {}),
      },
    });
  }

  /** The chat_pending_cards index covers every open request, import and held memory line. */
  pendingCards(r: ProjectRef): ChatMessage[] {
    return this.many(
      `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND (
         json_extract(data, '$.item.state') = 'open' OR json_extract(data, '$.vaultImport.state') = 'open'
         OR json_extract(data, '$.remembered.hold') = 'waiting') ORDER BY seq`,
      r.machineId,
      r.projectId,
    ).filter(isWaitingChatItem);
  }

  waitingPage(r: ProjectRef, before: number | undefined, after: number | undefined, limit: number) {
    const cards = this.pendingCards(r);
    const questions = waitingQuestions(this.asked(r));
    const all = [...cards, ...questions].sort((first, second) => first.seq - second.seq);
    const range = all.filter(({ seq }) => (before === undefined || seq < before) && (after === undefined || seq > after));
    const messages = after === undefined ? range.slice(-limit) : range.slice(0, limit);
    const first = messages[0]?.seq;
    const last = messages.at(-1)?.seq;
    return {
      messages,
      moreBefore: all.some(({ seq }) => first === undefined ? after !== undefined && seq <= after : seq < first),
      moreAfter: all.some(({ seq }) => last === undefined ? before !== undefined && seq >= before : seq > last),
    };
  }

  /** A page of the chat's visible messages, oldest first, and whether more lies before and after it. */
  page(r: ProjectRef, before: number | undefined, after: number | undefined, limit: number) {
    const lim = Math.min(Math.max(limit, 1), CHAT_PAGE_MAX);
    const c = this.db.conn;
    const big = Number.MAX_SAFE_INTEGER;
    let rows: { seq: number; data: string }[];
    if (after !== undefined) {
      rows = c
        .query<{ seq: number; data: string }, [string, string, number, number, number]>(
          `SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3
           AND seq < ?4 AND ${VISIBLE_SQL} ORDER BY seq ASC LIMIT ?5`,
        )
        .all(r.machineId, r.projectId, after, before ?? big, lim);
    } else {
      rows = c
        .query<{ seq: number; data: string }, [string, string, number, number]>(
          `SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3
           AND ${VISIBLE_SQL} ORDER BY seq DESC LIMIT ?4`,
        )
        .all(r.machineId, r.projectId, before ?? big, lim)
        .reverse();
    }
    const exists = (sql: string, at: number) =>
      !!(c.query<{ e: number }, [string, string, number]>(sql).get(r.machineId, r.projectId, at) as { e: number }).e;
    const first = rows[0]?.seq;
    const lastSeq = rows[rows.length - 1]?.seq;
    const moreBefore =
      first !== undefined
        ? exists(`SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3 AND ${VISIBLE_SQL}) AS e`, first)
        : after !== undefined && after > 0
          ? exists(`SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq <= ?3 AND ${VISIBLE_SQL}) AS e`, after)
          : false;
    const moreAfter =
      lastSeq !== undefined
        ? exists(`SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND ${VISIBLE_SQL}) AS e`, lastSeq)
        : before !== undefined
          ? exists(`SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq >= ?3 AND ${VISIBLE_SQL}) AS e`, before)
          : false;
    return { messages: rows.map((row) => shownMessage(readStored(this.db.conn, row.data))), moreBefore, moreAfter };
  }

  /**
   * The messages of `r`'s chat holding every one of `words` at a word's start (the search index, find.ts), newest
   * first: before seq `before`, created from `fromMs` up to `toMs`, at most `limit`, and whether more match past them.
   */
  search(r: ProjectRef, words: string[], fromMs?: number, toMs?: number, before?: number, limit = 20) {
    const terms = words.map((w) => ({ tokens: tokensOf(w), prefix: true })).filter((t) => t.tokens.length > 0);
    if (terms.length === 0) return { messages: [], more: false };
    const beforeN = before === undefined ? undefined : this.nAt(r, before);
    const untilMs = toMs === undefined ? undefined : toMs + 1;
    const { messages, more } = find(this.db.conn, r, { terms, sinceMs: fromMs, untilMs, beforeN, limit });
    return { messages, more };
  }

  /** A person's search (chat_find): `q` in `r`'s chat. */
  find(r: ProjectRef, q: FindQuery) {
    return find(this.db.conn, r, q);
  }

  /** The number (`m<n>`) of the message at `seq` in `r`'s chat, or of the first one past it. */
  private nAt(r: ProjectRef, seq: number): number {
    return (
      this.db.conn
        .query<{ n: number }, [string, string, number]>(
          "SELECT n FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq >= ?3 ORDER BY seq LIMIT 1",
        )
        .get(r.machineId, r.projectId, seq)?.n ?? Number.MAX_SAFE_INTEGER
    );
  }

  /** The seq of message `id` ("m<n>") when it is one of `r`'s chat. */
  seqIn(r: ProjectRef, id: string): number | undefined {
    if (!/^m[0-9]+$/.test(id)) return undefined;
    return (
      this.db.conn
        .query<{ seq: number }, [number, string, string]>(
          "SELECT seq FROM chat_messages WHERE n = ?1 AND machine_id = ?2 AND project_id = ?3",
        )
        .get(Number(id.slice(1)), r.machineId, r.projectId)?.seq ?? undefined
    );
  }

  /** The visible message at `seq` with up to `before` visible messages before it and `after` after it, oldest first. */
  around(r: ProjectRef, seq: number, before: number, after: number) {
    const c = this.db.conn;
    const read = (sql: string, limit: number) =>
      c.query<{ seq: number; data: string }, [string, string, number, number]>(sql).all(r.machineId, r.projectId, seq, limit);
    const rows = read(
      `SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq <= ?3 AND ${VISIBLE_SQL}
       ORDER BY seq DESC LIMIT ?4`,
      before + 1,
    ).reverse();
    rows.push(
      ...read(
        `SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND ${VISIBLE_SQL}
         ORDER BY seq ASC LIMIT ?4`,
        after,
      ),
    );
    const beyond = (sql: string, at: number) =>
      !!(c.query<{ e: number }, [string, string, number]>(sql).get(r.machineId, r.projectId, at) as { e: number }).e;
    const moreBefore = beyond(
      `SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3 AND ${VISIBLE_SQL}) AS e`,
      rows[0]?.seq ?? seq,
    );
    const moreAfter = beyond(
      `SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND ${VISIBLE_SQL}) AS e`,
      rows[rows.length - 1]?.seq ?? seq,
    );
    return { messages: rows.map((row) => shownMessage(readStored(this.db.conn, row.data))), moreBefore, moreAfter };
  }

  /** Preloads the per-hub tables `state()` reads across every project so `states()` runs O(1) queries. */
  stateBatch(): StateBatch {
    const orderWaits = new Map<string, string>();
    for (const row of this.hub.db.all<{ m: string; p: string; reason: string }>(
      "SELECT machine_id AS m, project_id AS p, payer_turn AS reason FROM workstreams WHERE state = 'open' AND payer_turn LIKE 'Waiting for %' ORDER BY n",
      [],
    )) {
      const k = `${row.m}/${row.p}`;
      if (!orderWaits.has(k)) orderWaits.set(k, row.reason);
    }
    let versions: Map<string, number> | undefined;
    if (!this.db.readonly) {
      versions = new Map<string, number>();
      for (const row of this.db.conn.query<{ m: string; p: string; v: number }, []>("SELECT machine_id AS m, project_id AS p, v FROM temp.chat_versions").all()) {
        versions.set(`${row.m}/${row.p}`, row.v);
      }
    }
    const onHub = new Set<string>();
    for (const row of this.db.conn.query<{ id: string }, []>("SELECT person_id AS id FROM people WHERE removed_ms IS NULL").all()) {
      onHub.add(row.id);
    }
    const nudges = new Map<string, ChatMessage[]>();
    for (const row of this.db.conn
      .query<{ m: string; p: string; data: string }, []>(
        `SELECT machine_id AS m, project_id AS p, data FROM chat_messages
         WHERE json_extract(data, '$.nudge') IS NOT NULL
           AND json_extract(data, '$.nudge.cleared') IS NULL ORDER BY seq`,
      )
      .all()) {
      const k = `${row.m}/${row.p}`;
      const list = nudges.get(k);
      const m = readStored(this.db.conn, row.data);
      if (list) list.push(m);
      else nudges.set(k, [m]);
    }
    const takeovers = new Set(this.db.all<{ machine_id: string; project_id: string }>(
      `SELECT machine_id, project_id FROM browser_sessions WHERE ${TAKEOVER_WAIT}`,
    ).map((row) => `${row.machine_id}/${row.project_id}`));
    return { orderWaits, takeovers, ...(versions !== undefined ? { versions } : {}), onHub, nudges, toMerge: new ChangeRecords(this.db).toMerge() };
  }

  /** What a project's state takes from its messages alone, read again only when they changed (`version`). */
  private stateParts(r: ProjectRef, version: number | null | undefined, isOnHub: (person: string) => boolean): StateParts {
    const k = key(r);
    let parts = this.states.get(k);
    if (!parts || parts.version !== version) {
      const { messages: recent } = this.page(r, undefined, undefined, 1);
      const open = this.pendingCards(r);
      const openItems: ChatOpenItem[] = open
        .flatMap((m): ChatOpenItem[] => {
          if (!m.item || !itemOpen(m.item)) return [];
          const kind = (m.item as { kind?: string }).kind === "command_approval" ? "command_approval" : "secret_request";
          // A card for someone since removed is the owner's, as `handOn` makes it from their removal on.
          const person = m.for === undefined ? undefined : isOnHub(m.for.personId) ? m.for.personId : ownerOn(this.db.conn)?.personId;
          return [{ messageId: m.messageId, kind, ...(person ? { for: person } : {}) } as ChatOpenItem];
        })
        .slice(0, CHAT_OPEN_ITEMS_MAX);
      // A bot memory line held for an admin's OK (memory/hold_rules.ts) waits on each owner and admin.
      const held = open.filter((m) => m.remembered?.hold === "waiting");
      const admins = held.length > 0 ? this.admins() : [];
      for (const m of held) for (const a of admins) if (openItems.length < CHAT_OPEN_ITEMS_MAX) openItems.push({ messageId: m.messageId, kind: "memory_hold", for: a });
      const waiting = [...waiters(this.asked(r), open), ...held.flatMap(() => admins)];
      const human = parseMs(this.lastHuman(r)?.createdAt ?? "");
      const leadMs = this.lastLeadReplyMs(r);
      parts = {
        version,
        ...(recent.length > 0 ? { last: recent[recent.length - 1] } : {}),
        openItems,
        waiting,
        ...(human !== undefined ? { humanMs: human } : {}),
        ...(leadMs !== undefined ? { leadMs } : {}),
      };
      if (version !== undefined) this.states.set(k, parts);
    }
    return parts;
  }

  /** What each chat adds to a person's icon number, by the apps' rule for it (chatUnseen.ts): its newest message and open cards. */
  unseen(chats: readonly ProjectRef[]): UnseenChat[] {
    let versions: Map<string, number> | undefined;
    if (!this.db.readonly) {
      versions = new Map(
        this.db.conn
          .query<{ m: string; p: string; v: number }, []>("SELECT machine_id AS m, project_id AS p, v FROM temp.chat_versions")
          .all()
          .map((row) => [`${row.m}/${row.p}`, row.v]),
      );
    }
    const onHub = new Set(this.db.conn.query<{ id: string }, []>("SELECT person_id AS id FROM people WHERE removed_ms IS NULL").all().map((row) => row.id));
    return chats.map((r) => {
      try {
        const { last, openItems } = this.stateParts(r, versions ? (versions.get(key(r)) ?? null) : undefined, (p) => onHub.has(p));
        return { lastSeq: last?.seq ?? 0, openItems };
      } catch (error) {
        console.warn(`chat of ${r.projectId} not counted: ${(error as Error).message}`);
        return {};
      }
    });
  }

  /**
   * The project's chat state; `leadWorking`, `leadAsleep` and `leadIdleAt` are the lead's own (the flow reads them off its thread). What it takes from
   * the messages is read once per change to them: every bot's state is asked for on each status and connect.
   */
  state(
    r: ProjectRef,
    leadWorking: boolean,
    leadAsleep = false,
    leadIdleAt?: string,
    batch?: StateBatch,
  ): ProjectChatState {
    const k = key(r);
    const orderWait = batch
      ? batch.orderWaits.get(k)
      : this.hub.db.all<{ reason: string }>(
          "SELECT payer_turn AS reason FROM workstreams WHERE machine_id = ?1 AND project_id = ?2 AND state = 'open' AND payer_turn LIKE 'Waiting for %' ORDER BY n LIMIT 1",
          [r.machineId, r.projectId],
        )[0]?.reason;
    const version = batch ? (batch.versions ? (batch.versions.get(k) ?? null) : undefined) : this.versionOf(r);
    const isOnHub = batch ? (p: string) => batch.onHub.has(p) : (p: string) => this.onHub(p);
    const parts = this.stateParts(r, version, isOnHub);
    const { last, openItems } = parts;
    const nudges = this.nudgesListed(r, batch ? (batch.nudges.get(k) ?? []) : undefined);
    const toMerge = (batch?.toMerge ?? new ChangeRecords(this.db).toMerge()).get(k);
    const status = statusShown(this.statusOf(r), parts.humanMs);
    this.loadWaitEnded(r);
    const waitEnded = this.waitEnded.get(k) ?? undefined;
    const rawNotice = this.waitEndedNotice.get(k) ?? undefined;
    // Stopped until a person acts: it needs them, whoever wrote since, until the provider takes the login again.
    const kept = rawNotice?.stop && !leadWorking ? { stop: rawNotice.stop, label: rawNotice.label, at: isoMs(rawNotice.atMs) } : undefined;
    const stopped = stoppedNow(this.hub, r, kept);
    const fixers = stopped === undefined ? [] : stopped.person !== undefined ? [stopped.person] : this.admins();
    // A takeover waits on anyone and can change without a new chat message.
    const takeover = batch ? batch.takeovers.has(k) : this.db.conn.query(
      `SELECT 1 FROM browser_sessions WHERE machine_id = ? AND project_id = ? AND ${TAKEOVER_WAIT} LIMIT 1`,
    ).get(r.machineId, r.projectId);
    const waits = waitsFor(takeover || (stopped && fixers.length === 0) ? [undefined] : [...parts.waiting, ...fixers], isOnHub);
    const waitEndedNotice: ChatWaitNotice | undefined = stopped
      ? { label: stopped.label, tone: "danger", at: stopped.since, stop: { ...stopped.stop, ...(stopped.person !== undefined ? { person: stopped.person } : {}) } }
      : !leadWorking &&
      rawNotice !== undefined &&
      rawNotice.stop === undefined &&
      (parts.humanMs === undefined || rawNotice.atMs >= parts.humanMs) &&
      (parts.leadMs === undefined || rawNotice.atMs >= parts.leadMs)
        ? { label: rawNotice.label, tone: rawNotice.tone, at: isoMs(rawNotice.atMs) }
        : undefined;
    return {
      projectRef: r,
      needsYou: waits.needsYou,
      ...(waits.for ? { needsYouFor: waits.for } : {}),
      leadWorking,
      ...(leadAsleep ? { leadAsleep: true } : {}),
      ...(leadIdleAt !== undefined && !leadWorking ? { leadIdleAt } : {}),
      ...(orderWait ? { orderWait } : {}),
      lastSeq: last?.seq ?? 0,
      ...(last ? { lastMessageAt: last.createdAt } : {}),
      ...(openItems.length > 0 ? { openItems } : {}),
      ...(nudges.length > 0 ? { nudges } : {}),
      ...(toMerge !== undefined ? { toMerge } : {}),
      ...(status ? { status: { line: status.line, at: isoMs(status.atMs) } } : {}),
      ...(waitEnded !== undefined ? { waitEndedAt: isoMs(waitEnded) } : {}),
      ...(waitEndedNotice !== undefined ? { waitEndedNotice } : {}),
    } as ProjectChatState;
  }

  /** Lazily hydrates the latest `endsWait` `chat.activity` from SQLite after a hub restart. */
  private loadWaitEnded(r: ProjectRef): void {
    const k = key(r);
    if (this.waitEnded.has(k)) return;
    const row = this.db.conn
      .query<{ created_ms: number; data: string }, [string, string]>(
        `SELECT created_ms, data FROM events
          WHERE machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
            AND type = 'chat.activity' AND json_extract(data, '$.data.endsWait') = 1
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(r.machineId, r.projectId);
    if (!row) {
      this.waitEnded.set(k, null);
      this.waitEndedNotice.set(k, null);
      return;
    }
    this.waitEnded.set(k, row.created_ms);
    let notice: { label: string; tone: "warning" | "danger"; atMs: number; stop?: ModelStop } | null = null;
    try {
      const parsed = JSON.parse(row.data) as { data?: { label?: unknown; tone?: unknown; stop?: unknown } };
      const d = parsed.data;
      if (typeof d?.label === "string" && d.label.length > 0 && (d.tone === "warning" || d.tone === "danger")) {
        const stop = stopIn(d);
        notice = { label: d.label, tone: d.tone, atMs: row.created_ms, ...(stop ? { stop } : {}) };
      }
    } catch {}
    this.waitEndedNotice.set(k, notice);
  }

  /** Whether the project's lead has written anything in its chat. */
  leadWrote(r: ProjectRef): boolean {
    return this.db.conn
      .query("SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND json_extract(data, '$.author') = 'lead' LIMIT 1")
      .get(r.machineId, r.projectId) !== null;
  }

  /** Hub epoch ms of the newest visible final lead reply (ignoring open cards/history), or undefined. */
  private lastLeadReplyMs(r: ProjectRef): number | undefined {
    const row = this.db.conn
      .query<{ ms: number | null }, [string, string]>(
        `SELECT MAX(created_ms) AS ms FROM chat_messages
          WHERE machine_id = ?1 AND project_id = ?2 AND (source IS NULL OR source NOT LIKE '${MERGE_READY_SOURCE}%')
            AND json_extract(data, '$.author') = 'lead'
            AND json_extract(data, '$.state') = 'final'
            AND json_extract(data, '$.item') IS NULL
            AND json_extract(data, '$.vaultImport') IS NULL
            AND json_extract(data, '$.history') IS NULL`,
      )
      .get(r.machineId, r.projectId);
    return row?.ms ?? undefined;
  }

  /** The project's status line as its lead last wrote it (status_line.ts), whether or not a person wrote since. */
  statusOf(r: ProjectRef): { line: string; atMs: number } | undefined {
    const k = key(r);
    if (!this.statuses.has(k)) {
      const row = this.db.conn
        .query<{ line: string; at_ms: number }, [string, string]>("SELECT line, at_ms FROM chat_status_lines WHERE machine_id = ?1 AND project_id = ?2")
        .get(r.machineId, r.projectId);
      this.statuses.set(k, row ? { line: row.line, atMs: row.at_ms } : null);
    }
    return this.statuses.get(k) ?? undefined;
  }

  /** Keeps `line` as the project's status line, now (a line statusLineProblem passed). */
  setStatus(r: ProjectRef, line: string): void {
    const atMs = this.now();
    this.db.conn
      .query(
        `INSERT INTO chat_status_lines (machine_id, project_id, line, at_ms) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET line = excluded.line, at_ms = excluded.at_ms`,
      )
      .run(r.machineId, r.projectId, line, atMs);
    this.statuses.set(key(r), { line, atMs });
  }

  /** The project's chat version (`VERSIONS`): null before its first write here, undefined on a read-only database. */
  private versionOf(r: ProjectRef): number | null | undefined {
    if (this.db.readonly) return undefined;
    return (
      this.db.conn
        .query<{ v: number }, [string, string]>("SELECT v FROM temp.chat_versions WHERE machine_id = ?1 AND project_id = ?2")
        .get(r.machineId, r.projectId)?.v ?? null
    );
  }

  /**
   * What a question may still wait in, oldest first: the lead's and people's messages since a person last wrote without a reply target, or the
   * last WAIT_WINDOW of them when that is more; history left out.
   */
  private asked(r: ProjectRef): ChatMessage[] {
    const tail = this.many(
      `SELECT data FROM (SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
       AND json_extract(data, '$.author') IN ('lead', 'human') AND json_extract(data, '$.history') IS NULL
       ORDER BY seq DESC LIMIT ?3) ORDER BY seq`,
      r.machineId,
      r.projectId,
      WAIT_WINDOW,
    );
    const first = tail[0]?.seq;
    if (first === undefined || tail.length < WAIT_WINDOW || tail.some((message) => message.author === "human" && !message.replyTo)) return tail;
    const earlier = this.many(
      `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3
       AND seq > (SELECT COALESCE(MAX(seq), 0) FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
         AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL
         AND json_extract(data, '$.replyTo') IS NULL)
       AND json_extract(data, '$.author') IN ('lead', 'human') AND json_extract(data, '$.history') IS NULL
       ORDER BY seq`,
      r.machineId,
      r.projectId,
      first,
    );
    return [...earlier, ...tail];
  }

  /**
   * What waits on `from` (removed from the workspace) in every chat, its open cards and unanswered questions, waits on
   * `to` from now on: each is announced again, and each chat says so in a line. The chats it changed.
   */
  handOn(from: PersonRef, to: PersonRef): ProjectRef[] {
    const chats = this.db.conn
      .query<{ machine_id: string; project_id: string }, [string]>(
        `SELECT DISTINCT machine_id, project_id FROM chat_messages WHERE json_extract(data, '$.for.personId') = ?1`,
      )
      .all(from.personId);
    const changed: ProjectRef[] = [];
    for (const { machine_id: machineId, project_id: projectId } of chats) {
      const r = { machineId, projectId };
      const waiting = waitingIn(this.asked(r), this.pendingCards(r)).filter((m) => m.for?.personId === from.personId);
      const there = new Set(waiting.map((m) => m.messageId));
      for (const { messageId, for: who } of this.staying(r)) {
        const kept = who?.personId !== from.personId || there.has(messageId) ? undefined : this.byId(messageId);
        if (kept) waiting.push(kept);
      }
      if (waiting.length === 0) continue;
      // Asked before the new person switched the inbox on, they are still theirs.
      if (this.inboxes().length > 0) for (const m of waiting) this.stay(m.messageId);
      for (const m of waiting) {
        m.for = to;
        m.updatedAt = this.nowTs();
        this.put(m);
        this.announce(m);
      }
      this.activity(r, {
        kind: "info",
        label: `Reassigned ${from.name}'s waiting work to ${to.name}`,
        detail: `${from.name} was removed from the workspace, so what waited on them waits on ${to.name} now.`,
      });
      leadWakes(this.hub).trigger(r, {
        kind: "line",
        line: "event",
        text: personRemovedWake(from.name, to.name, waiting.length),
      });
      changed.push(r);
    }
    return changed;
  }

  /** Drops the chat states read so far: another process changed the messages, which this one's versions don't see. */
  forgetStates(): void {
    this.states.clear();
  }

  /** The workspace's owners and admins still on it. */
  private admins(): string[] {
    return this.db.conn
      .query<{ p: string }, []>("SELECT person_id AS p FROM people WHERE removed_ms IS NULL AND role IN ('owner', 'admin') ORDER BY created_ms, rowid")
      .all()
      .map((row) => row.p);
  }

  /** Whether `person` is still on the workspace. */
  onHub(person: string): boolean {
    return !!this.db.conn.query("SELECT 1 FROM people WHERE person_id = ? AND removed_ms IS NULL").get(person);
  }

  /** The lead's messages after the human's last one written in the chat, oldest first; history left out. */
  sinceHuman(r: ProjectRef): ChatMessage[] {
    const after = (
      this.db.conn
        .query<{ after: number }, [string, string]>(
          `SELECT COALESCE(MAX(seq), 0) AS after FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
           AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL`,
        )
        .get(r.machineId, r.projectId) as { after: number }
    ).after;
    return this.many(
      `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3
       AND json_extract(data, '$.author') = 'lead' AND json_extract(data, '$.history') IS NULL
       ORDER BY seq`,
      r.machineId,
      r.projectId,
      after,
    );
  }

  /** Whether a lead message after the person's last message `m` answers it (answers.ts `replyAnswers`). */
  answered(r: ProjectRef, m: ChatMessage): boolean {
    return this.sinceHuman(r).some((reply) => replyAnswers(reply, m));
  }

  /** The human's last message written in the chat; history left out. */
  lastHuman(r: ProjectRef): ChatMessage | undefined {
    return this.many(
      `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
       AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL
       ORDER BY seq DESC LIMIT 1`,
      r.machineId,
      r.projectId,
    )[0];
  }

  /** Announces `chat.waiting` when the needs-you, working or asleep state, open items or waiting nudges changed. */
  tellState(state: ProjectChatState): void {
    const now = JSON.stringify([
      state.needsYou,
      state.needsYouFor ?? null,
      state.leadWorking,
      state.leadAsleep ?? false,
      state.orderWait ?? null,
      (state.openItems ?? []).map((i) => i.messageId),
      (state.nudges ?? []).map((n) => n.messageId),
      state.toMerge ?? 0,
      state.status?.line ?? null,
      state.waitEndedAt ?? null,
      state.waitEndedNotice?.at ?? null,
      state.waitEndedNotice?.label ?? null,
      state.waitEndedNotice?.stop?.why ?? null,
    ]);
    const k = key(state.projectRef);
    const before = this.said.get(k);
    this.said.set(k, now);
    if (before === now) return;
    const r = state.projectRef;
    events(this.hub).append({
      at: this.nowTs(),
      type: "chat.waiting",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: state.needsYou ? "The lead waits on you" : state.leadWorking ? "The lead is working" : "The lead is idle",
      data: state,
    });
  }

  // Nudges (nudges.rs).

  /** The project's nudges still waiting, oldest first; those a day old are marked expired as they are found. */
  openNudges(r: ProjectRef, preloaded?: ChatMessage[]): ChatMessage[] {
    const now = this.now();
    const all = preloaded ?? this.many(WAITING, r.machineId, r.projectId);
    const open = all.filter((m) => m.nudge && nudgeWaiting(m.nudge, now));
    for (const m of all.filter((m) => !(m.nudge && nudgeWaiting(m.nudge, now)))) {
      this.update(m.messageId, (s) => {
        if (!s.nudge || s.nudge.cleared !== undefined) return false;
        s.nudge.cleared = "expired";
        return true;
      });
    }
    const at = (m: ChatMessage) => parseMs(m.nudge?.at ?? "") ?? -Infinity;
    return open.sort((a, b) => at(a) - at(b) || a.seq - b.seq);
  }

  /** The waiting nudges as a chat state lists them. */
  nudgesListed(r: ProjectRef, preloaded?: ChatMessage[]): ChatOpenNudge[] {
    if (preloaded !== undefined && preloaded.length === 0) return [];
    return this.openNudges(r, preloaded)
      .flatMap((m) => (m.nudge ? [{ messageId: m.messageId, reason: m.nudge.reason, at: m.nudge.at }] : []))
      .slice(0, CHAT_OPEN_NUDGES_MAX);
  }

  /** Flags `message` for the person's look, announced; past the cap, the oldest waiting one is replaced. */
  nudge(message: ChatMessage, reason: string): ChatMessage {
    const nudge = this.makeRoom(message, reason);
    const now = this.nowTs();
    const flagged = this.update(message.messageId, (m) => {
      m.nudge = nudge;
      m.updatedAt = now;
      return true;
    });
    if (!flagged) return message;
    this.announce(flagged);
    return flagged;
  }

  private makeRoom(message: ChatMessage, reason: string): ChatNudge {
    const others = this.openNudges(message.projectRef).filter((m) => m.messageId !== message.messageId);
    const over = Math.max(others.length + 1 - CHAT_NUDGES_MAX, 0);
    for (const old of others.slice(0, over)) this.clearNudge(old, "replaced");
    return { reason, at: this.nowTs() };
  }

  /**
   * The lead's questions still open in the chat, oldest first: those that wait for an answer, each Connect card still
   * offered (`openQuestions`), and those that stay for someone with the inbox on (`staying`).
   */
  questions(r: ProjectRef): ChatMessage[] {
    return this.withStaying(r, openQuestions(this.asked(r)));
  }

  /** The people with the inbox on, and since when. */
  inboxes(): { personId: PersonId; sinceMs: number }[] {
    return this.db.all<{ personId: PersonId; sinceMs: number }>("SELECT person_id AS personId, inbox_ms AS sinceMs FROM people WHERE inbox_ms IS NOT NULL AND removed_ms IS NULL");
  }

  /**
   * The questions open for `person`, or for anyone, by the inbox's rule: one asked since they switched it on, or open for
   * them then (`may_ask` 2), stays until it is answered, dismissed or taken back, whatever else is written and however
   * long ago it was. None while nobody it waits on has the inbox on.
   */
  staying(r: ProjectRef, person?: PersonId): ChatMessage[] {
    const on = this.inboxes().filter((p) => person === undefined || p.personId === person);
    if (on.length === 0) return [];
    const at: [string, string] = [r.machineId, r.projectId];
    const rows = this.db.all<{ seq: number; created_ms: number; may_ask: number; data: string }>(
      `SELECT seq, created_ms, may_ask, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND may_ask > 0 AND may_ask = 2
       UNION ALL SELECT seq, created_ms, may_ask, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND may_ask > 0 AND may_ask = 1 AND created_ms >= ?3`,
      [...at, Math.min(...on.map((p) => p.sinceMs))],
    );
    const asked = rows.flatMap((row) => {
      const m = readStored(this.db.conn, row.data);
      const who = m.for && this.onHub(m.for.personId) ? m.for.personId : undefined;
      return mayAsk(m) && on.some((p) => (who === undefined || who === p.personId) && (row.may_ask === 2 || row.created_ms >= p.sinceMs)) ? [m] : [];
    });
    if (asked.length === 0) return [];
    const replies = this.many(
      `SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND json_extract(data, '$.replyTo.messageId') IS NOT NULL
       AND json_extract(data, '$.replyTo.messageId') IN (SELECT value FROM json_each(?3))`,
      ...at,
      JSON.stringify(asked.map((m) => m.messageId)),
    );
    // A bot's hello waits for nobody; which message is one shows in the chat's first lines.
    const hello = asked.some((m) => m.seq <= 2)
      ? greeting(this.many("SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND json_extract(data, '$.history') IS NULL ORDER BY seq LIMIT 20", ...at))
      : undefined;
    return openQuestions([...asked, ...replies].sort((a, b) => a.seq - b.seq), hello ?? "");
  }

  private withStaying(r: ProjectRef, open: ChatMessage[]): ChatMessage[] {
    const staying = this.staying(r);
    if (staying.length === 0) return open;
    const all = new Map([...open, ...staying].map((m) => [m.messageId, m]));
    return [...all.values()].sort((a, b) => a.seq - b.seq);
  }

  /** The questions a reply, a dismissal or a merge can end: those of today's rule, and those that stay. */
  private waitingAll(r: ProjectRef): ChatMessage[] {
    return this.withStaying(r, waitingQuestions(this.asked(r)));
  }

  /** A reply answered message `id`: once nothing in it waits, no inbox's read looks at it again. */
  private settled(id: string, r: ProjectRef): void {
    if (this.inboxes().length === 0) return;
    const m = this.byId(id);
    if (!m || m.author !== "lead" || m.state !== "final") return;
    const replies = this.many(
      "SELECT data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND json_extract(data, '$.replyTo.messageId') IS NOT NULL AND json_extract(data, '$.replyTo.messageId') = ?3 ORDER BY seq",
      r.machineId,
      r.projectId,
      id,
    );
    if (openQuestions([m, ...replies], "").length === 0) this.db.conn.query("UPDATE chat_messages SET may_ask = 0 WHERE n = ?").run(numberOf(id));
  }

  private stay(id: string): void {
    this.db.conn.query("UPDATE chat_messages SET may_ask = 2 WHERE n = ? AND may_ask = 1").run(numberOf(id));
  }

  /** `person` switches the inbox on: what is open for them now stays, with everything asked from now on. */
  openInbox(person: PersonId, bots: ProjectRef[]): void {
    for (const r of bots) {
      for (const { messageId, for: who } of openQuestions(this.asked(r))) {
        if (who === undefined || who.personId === person || !this.onHub(who.personId)) {
          this.stay(messageId);
        }
      }
    }
  }

  /**
   * The lead's own questions its message `said`, as it wrote it (`text`), takes back or answers itself (`[closes m12]`):
   * they wait for no answer, nor for a look. One that no longer waits, or isn't the lead's, stays as it is.
   */
  private takenBack(said: ChatMessage, text: string): void {
    if (said.author !== "lead" || said.state !== "final" || said.history !== undefined || !text.includes("[closes m")) return;
    const ids = closedIds({ text, parts: partsOf(text) });
    if (!ids.length) return;
    for (const open of this.questions(said.projectRef)) {
      if (!ids.includes(open.messageId) || open.seq >= said.seq) continue;
      const changed = this.update(open.messageId, (m) => {
        const parts = openOver(m, open);
        if (parts === undefined) return false;
        m.parts = parts;
        if (m.nudge && m.nudge.cleared === undefined) m.nudge.cleared = "expired";
        m.updatedAt = isoMs(Math.max(this.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
        return true;
      });
      if (changed) this.announce(changed);
    }
    // A withdrawn question retained only by a switched-off inbox needs no chat event, but must never reappear.
    this.db.conn.query(`UPDATE chat_messages SET may_ask = 0 WHERE machine_id = ? AND project_id = ? AND seq < ? AND may_ask > 0
      AND n IN (SELECT value FROM json_each(?)) AND json_extract(data, '$.state') = 'final' AND json_extract(data, '$.author') = 'lead'`)
      .run(said.projectRef.machineId, said.projectRef.projectId, said.seq, JSON.stringify(ids.map(numberOf)));
  }

  /** Dismisses what part `part` of `message` still asks, a card or the lead's own words, and tells the lead. False when it no longer waits. */
  dismissAsk(message: ChatMessage, part: number, inbox = false): boolean {
    const own = message.parts?.[part];
    // An offered Connect card shows its button however much was written since.
    const open = inbox || (own && offersConnect(own)) ? message : this.waitingAll(message.projectRef).find((m) => m.messageId === message.messageId);
    return this.dismissed(message.projectRef, open ? this.dismiss(open, part, inbox) : []);
  }

  /**
   * Dismisses every question up to `through` that lights this chat's dot for `person` (anyone's, without one), as one
   * line to the lead. An approval, a sign-in, a secret and a held memory line stay: only their own card ends them.
   */
  dismissQuestions(r: ProjectRef, through: number, person?: PersonId): boolean {
    const theirs = ({ for: who }: ChatMessage) => who === undefined || person === undefined || who.personId === person || !this.onHub(who.personId);
    const open = waitingQuestions(this.asked(r)).filter((m) => m.seq <= through && theirs(m));
    return this.dismissed(r, open.flatMap((m) => this.dismiss(m)));
  }

  private dismissed(r: ProjectRef, asked: string[]): boolean {
    if (asked.length === 0) return false;
    leadWakes(this.hub).trigger(r, { kind: "line", line: "event", text: dismissedAskWake(...asked) });
    return true;
  }

  /** Marks what `open`, a message as `waitingQuestions` gives it, still asks (in part `only`) dismissed. The words of each. */
  private dismiss(open: ChatMessage, only?: number, inbox = false): string[] {
    const { machineId, projectId } = open.projectRef;
    const { words, over } = putAway(open, only, inbox);
    if (words.length === 0) return [];
    const latest =
      this.db.conn
        .query<{ seq: number }, [string, string]>("SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2")
        .get(machineId, projectId)?.seq ?? 0;
    const changed = this.update(open.messageId, (m) => {
      m.parts = over(m, Math.max(m.seq, latest));
      m.updatedAt = isoMs(Math.max(this.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
      return true;
    });
    if (!changed) return [];
    this.announce(changed);
    return words;
  }

  /** PR `number` merged or closed: what the lead still asked the person about merging it waits for no answer, nor for a look. */
  mergeOver(r: ProjectRef, number: number, prUrl: string): void {
    const stay = new Set(this.staying(r).map((m) => m.messageId));
    const ids = new Set([...waitingQuestions(this.asked(r)).map((m) => m.messageId), ...stay]);
    for (const messageId of ids) {
      const changed = this.update(messageId, (m) => {
        const parts = mergeAskOver(m, number, prUrl, stay.has(messageId));
        if (parts === undefined) return false;
        m.parts = parts;
        if (m.nudge && m.nudge.cleared === undefined) m.nudge.cleared = "expired";
        m.updatedAt = isoMs(Math.max(this.now(), (parseMs(m.updatedAt ?? m.createdAt) ?? 0) + 1));
        return true;
      });
      if (changed) this.announce(changed);
    }
  }

  /**
   * The chat's asks for the Connect button of what this bot now `has` are settled, answered in words or not: what each
   * waited for, once.
   */
  settleConnects(r: ProjectRef, has: (ask: ConnectAsk) => boolean): ConnectAsk[] {
    const got = new Map<string, ConnectAsk>();
    for (const message of this.withStaying(r, this.asked(r))) {
      if (message.author !== "lead" || message.state !== "final") continue;
      const waits = (part: ChatPart): ConnectAsk | undefined => {
        const ask = part.block?.kind === "ask" && part.dismissed !== true ? connectAsk(part.block) : undefined;
        return ask !== undefined && has(ask) ? ask : undefined;
      };
      const asks = (message.parts ?? []).map(waits).filter((s) => s !== undefined);
      if (asks.length === 0) continue;
      const changed = this.update(message.messageId, (current) => {
        for (const part of current.parts ?? []) if (waits(part) !== undefined) part.connected = part.dismissed = true;
        current.updatedAt = isoMs(Math.max(this.now(), (parseMs(current.updatedAt ?? current.createdAt) ?? 0) + 1));
        return true;
      });
      if (!changed) continue;
      this.announce(changed);
      for (const ask of asks) got.set(`${ask.connect} ${ask.repo?.toLowerCase() ?? ""}`, ask);
    }
    return [...got.values()];
  }

  /** The nudge no longer waits: seen, dismissed or replaced. False when it wasn't waiting. */
  clearNudge(message: ChatMessage, how: ChatNudgeCleared): boolean {
    const now = this.nowTs();
    const cleared = this.update(message.messageId, (m) => {
      if (!m.nudge || m.nudge.cleared !== undefined) return false;
      m.nudge.cleared = how;
      m.updatedAt = now;
      return true;
    });
    if (!cleared) return false;
    this.announce(cleared);
    return true;
  }

  /**
   * Flags the message `source` names once it lands, for a reply the lead nudged before the chat had it. A lead's thread
   * (`leadSource(thread, "")`) names its turn's message, the next of that thread's to land: that one waits as long as
   * the turn runs, however long, and goes as it ends (flow's `mirror`).
   */
  nudgeOnLanding(source: string, reason: string): void {
    const now = this.now();
    for (const [k, [, at]] of this.pendingNudges) if (!this.waits(k, at, now)) this.pendingNudges.delete(k);
    this.pendingNudges.set(source, [reason, now]);
  }

  /** A pending nudge still waits: a turn's, or one younger than PENDING_MS. */
  private waits(key: string, at: number, now: number): boolean {
    return key.endsWith(":") || now - at < PENDING_MS;
  }

  /** A nudge waiting on `source` that will never land. */
  dropNudge(source: string): void {
    this.pendingNudges.delete(source);
  }

  /** A new message's nudge, its own or one that waited for its source: set on it before it is announced. */
  private landed(source: string | undefined, nudge: string | undefined, message: ChatMessage): void {
    const now = this.now();
    let waited: string | undefined;
    // A lead's message (`lead:<thread>:<message>`) takes its own nudge, else its turn's, waiting on its thread.
    // A `reply` posted mid-turn never takes the turn's nudge: that flags the message the turn ends with.
    const prefix = source?.startsWith("lead:") ? source.slice(0, source.indexOf(":", 5) + 1) : undefined;
    const turn = prefix !== undefined && !source!.startsWith(`${prefix}reply:`) ? prefix : undefined;
    for (const key of [source, turn]) {
      if (key === undefined || waited !== undefined) continue;
      const pending = this.pendingNudges.get(key);
      this.pendingNudges.delete(key);
      if (pending && this.waits(key, pending[1], now)) waited = pending[0];
    }
    const reason = nudge ?? waited;
    if (reason === undefined) return;
    message.nudge = this.makeRoom(message, reason);
    message.updatedAt = this.nowTs();
    this.put(message);
  }
}

/** The chat's needs-you, for areas that badge or notify on it (push): `hub.area("chat_state")`. */
export type ChatState = { needsYou(r: ProjectRef): boolean };

export const chatState = (hub: Hub) =>
  hub.area<ChatState>("chat_state", (h) => ({ needsYou: (r) => chat(h).state(r, false).needsYou }));

export { noteSent, sendAsAgent } from "./flow.ts";
