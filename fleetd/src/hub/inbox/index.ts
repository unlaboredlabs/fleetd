// A person's inbox: what waits for them in a bot's chat, and their answers, each held some seconds here so Undo can take
// it back on any of their devices and a closed app or a restart loses none. After that it goes out as the person's own
// message, or as the dismissal its kind has, once. Off unless they switched it on (`people.inbox_ms`).
import type { BrowserSession, InboxAnswerInput, InboxAnswerOutput, InboxItem, InboxUndoOutput, PersonId, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isAdminPerson } from "../api/bot_admin.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { approvals } from "../approvals/index.ts";
import { who } from "../approvals/tools.ts";
import { isoMs } from "../auth/index.ts";
import { dismissTakeover } from "../browser/tools.ts";
import { chatState, send, state } from "../chat/flow.ts";
import { chat } from "../chat/index.ts";
import { offersConnect } from "../chat/rules.ts";
import * as attachments from "../intake/attachments.ts";
import { answerHeld } from "../memory/tools.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { personRef } from "../memory/lines.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { TaskRecords } from "../tasks/records.ts";
import { importItems } from "../vault/import.ts";
import { vault } from "../vault/index.ts";
import { type Answer, type AnswerState, answered, backOf, cardItem, checkAnswer, checkKind, failureItem, heldOf, KEEP_MS, type Kept, listed, questionItems, questionTarget, screenItem, sent, UNDO_MS } from "./rules.ts";

type Row = { machine_id: string; project_id: string; item: string; person_id: string; request: string; state: AnswerState; until_ms: number; data: string };
/** What a held row keeps to send it as its person would have. */
type Stored = Answer & { caller: Caller };
const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const refOf = (row: Row): ProjectRef => ({ machineId: row.machine_id, projectId: row.project_id });
const storedOf = (row: Row) => JSON.parse(row.data) as Stored;
const keptOf = (row: Row): Kept => ({ request: row.request, person: row.person_id, state: row.state, untilMs: row.until_ms, answer: storedOf(row) });

/** The hub's inbox, `inbox(hub)`. */
export const inbox = (hub: Hub) => hub.area("inbox", (h) => new Inbox(h));

export class Inbox {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly hub: Hub) {}

  isOn(person: PersonId): boolean {
    return chat(this.hub).inboxes().some((p) => p.personId === person);
  }

  /** Switches it for `person`. On: what waits for them now stays from then on (`Chat.openInbox`). */
  set(person: PersonId, on: boolean): void {
    if (this.isOn(person) === on) return;
    this.hub.db.transaction((c) => {
      if (on) {
        chat(this.hub).openInbox(person, store(this.hub).projectsList());
        c.query("UPDATE people SET inbox_ms = COALESCE(inbox_since_ms, ?1), inbox_since_ms = COALESCE(inbox_since_ms, ?1) WHERE person_id = ?2").run(this.hub.clock.now(), person);
      } else c.query("UPDATE people SET inbox_ms = NULL WHERE person_id = ?").run(person);
    });
    this.changed(person);
  }

  list(r: ProjectRef, person: PersonId): InboxItem[] {
    if (!this.isOn(person)) return [];
    const rows = this.hub.db.all<Row>("SELECT * FROM chat_inbox_answers WHERE machine_id = ? AND project_id = ? AND state <> 'undone'", [r.machineId, r.projectId]);
    return listed(this.waiting(r, person), new Map(rows.map((row) => [row.item, keptOf(row)])), person);
  }

  /** Holds `caller`'s answer. The same request again gives the same result; an item answered already, by whomever, is refused. */
  answer(caller: Caller, person: PersonId, input: InboxAnswerInput): InboxAnswerOutput {
    const r = input.projectRef;
    checkAnswer(input);
    const kept = this.row(r, input.id, person, input.clientRequestId);
    if (kept) {
      if (kept.state === "undone") throw answered();
      return kept.state === "held" ? { held: heldOf(keptOf(kept), person) } : {};
    }
    const item = this.list(r, person).find((i) => i.id === input.id);
    if (!item || item.held) throw answered();
    checkKind(item, input.dismiss);
    const ids = input.attachments ?? [];
    attachments.check(this.hub, caller, ids, true);
    const now = this.hub.clock.now();
    const by = personRef(this.hub.db, person);
    const files = attachments.refs(this.hub, ids);
    const data: Stored = {
      ...(input.dismiss ? { dismiss: true } : { text: input.text ?? "", ...(files.length ? { attachments: files } : {}) }),
      ...(by ? { by } : {}),
      ...(input.tz === undefined ? {} : { tz: input.tz }),
      ...(input.client === undefined ? {} : { client: input.client }),
      caller,
    };
    this.hub.db.transaction((c) => {
      c.query("DELETE FROM chat_inbox_answers WHERE state IN ('sent', 'dismissed', 'undone') AND until_ms < ?").run(now - KEEP_MS);
      c.query("INSERT INTO chat_inbox_answers (machine_id, project_id, item, person_id, request, state, until_ms, data) VALUES (?, ?, ?, ?, ?, 'held', ?, ?)")
        .run(r.machineId, r.projectId, input.id, person, input.clientRequestId, now + UNDO_MS, JSON.stringify(data));
    });
    this.arm();
    this.changedIn(r);
    return { held: heldOf({ person, request: input.clientRequestId, state: "held", untilMs: now + UNDO_MS, answer: data }, person) };
  }

  /** Takes `person`'s own answer back, and gives its words. */
  undo(r: ProjectRef, person: PersonId, id: string, request: string): InboxUndoOutput {
    const row = this.row(r, id, person, request);
    if (row?.state === "undone") return backOf(storedOf(row));
    if (!row || !this.move(row, "held", "undone")) throw sent();
    this.changedIn(r);
    return backOf(storedOf(row));
  }

  /** At the hub's start: what the last one was sending is sent, unless it had gone, then what came due since. */
  async start(): Promise<void> {
    await Promise.all(this.rows("sending").map((row) => this.deliver(row)));
    await this.due();
  }

  /** Sends each answer whose time for Undo is over, in their order; one that waits for its bot to start holds up no other. */
  async due(): Promise<void> {
    const now = this.hub.clock.now();
    const rows = this.rows("held").filter((row) => row.until_ms <= now && this.move(row, "held", "sending"));
    this.arm();
    await Promise.all(rows.map((row) => this.deliver(row)));
  }

  /** What goes with a removed person: their switch, and the answers they still had held. */
  forget(person: PersonId): void {
    this.hub.db.transaction((c) => {
      c.query("UPDATE people SET inbox_ms = NULL, inbox_since_ms = NULL WHERE person_id = ?").run(person);
      c.query("DELETE FROM chat_inbox_answers WHERE person_id = ?").run(person);
    });
  }

  private arm(): void {
    clearTimeout(this.timer);
    const next = this.rows("held")[0];
    if (!next || this.hub.shutdown.signal.aborted) return;
    this.timer = setTimeout(() => {
      if (this.hub.shutdown.signal.aborted) return;
      void this.due().catch((error) => console.warn("inbox: answers not sent:", error));
    }, Math.max(0, next.until_ms - this.hub.clock.now()));
    this.timer.unref();
  }

  private row(r: ProjectRef, id: string, person: string, request: string): Row | undefined {
    return this.hub.db.all<Row>("SELECT * FROM chat_inbox_answers WHERE machine_id = ? AND project_id = ? AND item = ? AND person_id = ? AND request = ?", [r.machineId, r.projectId, id, person, request])[0];
  }

  private rows(is: "held" | "sending"): Row[] {
    return this.hub.db.all<Row>("SELECT * FROM chat_inbox_answers WHERE state IN ('held', 'sending') AND state = ? ORDER BY until_ms", [is]);
  }

  /** Moves this very answer on; false when another call was first. Once it went out, its words are kept no longer. */
  private move(row: Row, from: AnswerState, to: AnswerState): boolean {
    return (
      this.hub.db.conn
        .query("UPDATE chat_inbox_answers SET state = ?, data = CASE WHEN ? IN ('sent', 'dismissed') THEN '{}' ELSE data END WHERE machine_id = ? AND project_id = ? AND item = ? AND person_id = ? AND request = ? AND state = ?")
        .run(to, to, row.machine_id, row.project_id, row.item, row.person_id, row.request, from).changes > 0
    );
  }

  /** Sends a `sending` answer. One that can't be sent waits in the inbox again. */
  private async deliver(row: Row): Promise<void> {
    const r = refOf(row);
    let went = true;
    const { caller, ...answer } = storedOf(row);
    try {
      await this.apply(r, caller, row, answer);
    } catch (error) {
      went = this.gone(r, row);
      if (!went) console.warn(`inbox: ${row.item} not answered:`, error);
    }
    this.move(row, "sending", !went ? "undone" : answer.dismiss ? "dismissed" : "sent");
    this.changedIn(r);
  }

  /** Whether an answer whose sending threw is done all the same: its message is in the chat, or what it dismissed waits no more. */
  private gone(r: ProjectRef, row: Row): boolean {
    const { caller, dismiss } = storedOf(row);
    if (!store(this.hub).projectGet(r)) return true;
    return dismiss ? !this.waiting(r, row.person_id).some((i) => i.id === row.item) : chat(this.hub).byRequest(r, `${caller.keyId}:${row.request}`) !== undefined;
  }

  private async apply(r: ProjectRef, caller: Caller, row: Row, answer: Answer): Promise<void> {
    const replyTo = questionTarget(row.item);
    if (!replyTo) return this.dismiss(r, caller, row);
    const message = answer.dismiss ? chat(this.hub).byId(replyTo.messageId) : undefined;
    const part = message?.parts?.[replyTo.part];
    // A chat reply, even from an older server during the hold, answers a question but leaves Connect open.
    const replied = this.hub.db.conn.query(`SELECT 1 FROM chat_messages WHERE machine_id = ? AND project_id = ?
        AND json_extract(data, '$.replyTo.messageId') = ? AND json_extract(data, '$.replyTo.part') = ?
        AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL`)
      .get(r.machineId, r.projectId, replyTo.messageId, replyTo.part);
    if (replied && !(part && offersConnect(part))) return;
    if (answer.dismiss) {
      if (message && chat(this.hub).dismissAsk(message, replyTo.part, true)) state(this.hub, r);
      return;
    }
    await send(
      this.hub,
      caller,
      {
        projectRef: r,
        text: answer.text ?? "",
        clientRequestId: row.request,
        replyTo,
        ...(answer.attachments ? { attachments: answer.attachments.map((a) => a.attachmentId) } : {}),
        ...(answer.tz === undefined ? {} : { tz: answer.tz }),
        ...(answer.client === undefined ? {} : { client: answer.client }),
      },
      true,
    );
  }

  /** Dismisses the way each kind has. A failure has none: its row alone keeps it away. */
  private async dismiss(r: ProjectRef, caller: Caller, row: Row): Promise<void> {
    const item = this.waiting(r, row.person_id).find((i) => i.id === row.item);
    if (!item || item.kind === "failure") return;
    if (item.sessionId !== undefined) return dismissTakeover(this.hub, caller, item.sessionId);
    const message = chat(this.hub).byId(item.messageId ?? "");
    if (!message) return;
    if (message.item?.kind === "secret_request") await approvals(this.hub).dismissSecret(who(caller), message.item.requestId);
    else if (message.item) await approvals(this.hub).answer(who(caller), message.item.requestId, false);
    else if (message.vaultImport) {
      await vault(this.hub).load();
      await importItems(this.hub, vault(this.hub).viewer(caller), { proposalId: message.vaultImport.proposalId, dismiss: true });
    } else if (message.remembered) answerHeld(this.hub, caller, { projectRef: r, messageId: message.messageId, keep: false });
  }

  /** Everything that waits for `person` in the bot, whatever was answered here. */
  private waiting(r: ProjectRef, person: PersonId): InboxItem[] {
    const hub = this.hub;
    const mine = (id: string) => id === person || !chat(hub).onHub(id);
    const admin = isAdminPerson(hub, person);
    const cards = chat(hub).pendingCards(r).flatMap((m) => {
      if (m.vaultImport) {
        if (!hub.db.conn.query("SELECT 1 FROM vault_imports WHERE proposal_id = ? AND person_id = ? AND state = 'open'").get(m.vaultImport.proposalId, person)) return [];
      } else if ((m.for && !mine(m.for.personId)) || (m.remembered && !admin)) return [];
      const request = m.item ? approvals(hub).get(m.item.requestId) : undefined;
      if (m.item && request?.state !== "open") return [];
      return cardItem(m, request?.text, this.job(r, request?.workstreamId)) ?? [];
    });
    const screens = hub.db
      .all<{ data: string }>("SELECT data FROM browser_sessions WHERE machine_id = ? AND project_id = ? AND state = 'live'", [r.machineId, r.projectId])
      .map((row) => JSON.parse(row.data) as BrowserSession)
      .filter((s) => s.control === "agent" && s.takeoverReason !== undefined)
      .map((s) => screenItem(s, this.job(r, s.taskId === undefined ? undefined : TaskRecords.get(hub.db.conn, s.taskId)?.task.workstreamId)));
    const notice = chatState(hub, r).waitEndedNotice;
    const failed = notice?.tone === "danger" && this.theirs(r, person, admin, notice.stop) ? [failureItem(notice)] : [];
    return [...chat(hub).staying(r, person).flatMap(questionItems), ...cards, ...screens, ...failed];
  }

  /** Whether a failure is `person`'s to act on: a stop is whoever's sign-in it is, else an admin's; a failed turn is whoever wrote last. */
  private theirs(r: ProjectRef, person: PersonId, admin: boolean, stop: { person?: PersonId } | undefined): boolean {
    if (stop) return stop.person === undefined ? admin : stop.person === person;
    const wrote = chat(this.hub).lastHuman(r)?.person?.personId;
    return wrote === undefined || wrote === person || !chat(this.hub).onHub(wrote);
  }

  private job(r: ProjectRef, id: string | undefined) {
    const order = id === undefined ? undefined : workstreamGet(this.hub.db.conn, id);
    return order && same(order.projectRef, r) ? { title: order.title, workstreamId: order.workstreamId } : undefined;
  }

  private changedIn(r: ProjectRef): void {
    for (const { personId } of chat(this.hub).inboxes()) this.changed(personId, r);
  }

  private changed(personId: PersonId, projectRef?: ProjectRef): void {
    try {
      events(this.hub).append({ at: isoMs(this.hub.clock.now()), type: "inbox.changed", summary: "Inbox changed", ...projectRef, data: { personId, ...(projectRef ? { projectRef } : {}) } });
    } catch (error) {
      console.warn(`inbox.changed not recorded for ${personId}:`, error);
    }
  }
}

export const unknownBot = (r: ProjectRef) => new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, "Pick a bot from fleetd_status.");
