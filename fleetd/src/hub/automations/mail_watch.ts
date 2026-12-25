// New mail on a self-hosted hub: hears that mail came (the service posts to `/hooks/google` where the internet reaches
// this hub), looks for it (a minute later, and by itself on a timer), has a session with no tools read it, and opens an
// order for the bot's lead when a mail is one to act on. mail.ts has the rules, automations' index.ts the rows and runs.
//
// A delivery only says that mail came: what is read is what Gmail answers to one search since the last look, so a missed
// delivery, one sent twice and a hub no delivery reaches go the same way. A mail's text is in memory and in the reader's
// session, never in the hub's database.
import type { Automation, AutomationRun, HubEvent, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import { publicName } from "../../shared/public_name.ts";
import type { Hub } from "../api/hub.ts";
import { ComposioError } from "../google/composio.ts";
import { type Mail, verifyDelivery } from "../google/deliveries.ts";
import { forgetMailSecret, mailSecret, mailServer, mailSince, unwatchMail, watchMail } from "../google/index.ts";
import { ended } from "../memory/refresh.ts";
import { pause } from "../serve/every.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { END_EVENTS, watchers } from "../watchers/index.ts";
import { automations } from "./index.ts";
import { CROWDED_NOTE, DAY_LIMIT, LOOK_MS, lookFrom, mailQuery, MISSED_LOOK_MS, nextLook, READ_MAX, readerFindings, readerPrompt, runMail } from "./mail.ts";

const TICK_MS = 15_000;
const DAY_MS = 24 * 60 * 60_000;
/** Ids of mails read are kept this long: far longer than a look goes back. */
const HANDLED_MS = 30 * DAY_MS;
/** A reader still going after this is stopped. */
const READ_LIMIT_MS = 10 * 60_000;
/** Mail found this long after it came, with no delivery of it: deliveries don't reach the hub. */
const MISSED_MS = 5 * 60_000;
const CUT_OFF = "The workspace stopped while it read.";
const UNREADABLE = "The reader couldn't make sense of this mail.";

type Row = {
  automation_id: string;
  account: string;
  account_id: string;
  address: string;
  query: string;
  started_ms: number;
  last_look_ms: number;
  told_ms: number | null;
  look_after_ms: number;
  fails: number;
  trigger_id: string | null;
  url: string | null;
  pushed: number;
  watch_after_ms: number;
};

const NOT_READ = "Gmail couldn't be read: ";

export class MailWatch {
  /** The looks under way, by automation. */
  private readonly looking = new Map<string, Promise<void>>();
  /** The readers under way, by thread. */
  private readonly readers = new Map<string, { thread: ThreadRef; startedMs: number; done: (completed: boolean) => void }>();
  private ticking: Promise<void> | undefined;
  private wakeUp: (() => void) | undefined;
  private started = false;

  constructor(private readonly hub: Hub) {}

  private now(): number {
    return this.hub.clock.now();
  }

  private rows(where = "1", ...params: (string | number)[]): Row[] {
    return this.hub.db.all<Row>(`SELECT * FROM mail_watches WHERE ${where}`, params);
  }

  private set(id: string, values: Partial<Row>): void {
    const keys = Object.keys(values) as (keyof Row)[];
    this.hub.db.conn.query(`UPDATE mail_watches SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE automation_id = ?`).run(...keys.map((k) => values[k] ?? null), id);
  }

  /** `row` as it was when its look began, unless it was switched off or changed meanwhile. */
  private same(row: Row): boolean {
    const now = this.rows("automation_id = ?", row.automation_id)[0];
    return now !== undefined && now.started_ms === row.started_ms && now.query === row.query && now.address === row.address;
  }

  // ---- what is watched -------------------------------------------------------------------------------------------------

  /** An automation, a bot, or a connection changed: what is watched follows now, and the service hears of it next. */
  changed(): void {
    this.settle();
    this.wakeUp?.();
  }

  /**
   * Makes the watches what the automations ask for. One switched off, deleted, or of an archived bot is watched no more;
   * one whose account the bot can't use any more is switched off, and says why. A new or changed one hears of mail from
   * now on, and one whose account was signed in again from where it was.
   */
  private settle(): void {
    const now = this.now();
    // The hub moved to fleetd cloud: what it watched ends here.
    const moved = this.hub.peek<{ hold(): string | undefined }>("hub_move")?.hold() !== undefined;
    const kept = new Set<string>();
    for (const a of automations(this.hub).ofMail()) {
      const project = store(this.hub).projectGet(a.projectRef);
      if (moved || a.paused || a.mail === undefined || project === undefined || project.archivedAt !== undefined) continue;
      const account = a.mail.account ?? "";
      const at = mailServer(this.hub, a.projectRef, account);
      const row = this.rows("automation_id = ?", a.automationId)[0];
      const other = typeof at !== "string" && row !== undefined && row.account === account && row.address !== at.address;
      if (typeof at === "string" || other) {
        automations(this.hub).endMail(a.automationId, typeof at === "string" ? at : `Its connection is ${at.address} now, no longer ${row?.address}. Switch it on to hear about that mail.`);
        continue;
      }
      kept.add(a.automationId);
      const query = mailQuery(a.mail);
      // The same search as fleetd wrote it before mail to oneself counted: what this watch heard and read still holds.
      const older = row?.query === `(${a.mail.search}) -in:drafts -in:sent`;
      if (row === undefined || row.account !== account || (row.query !== query && !older)) {
        this.drop(row);
        this.hub.db.conn
          .query("INSERT INTO mail_watches (automation_id, account, account_id, address, query, started_ms, last_look_ms) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(a.automationId, account, at.account.accountId, at.address, query, now, now);
      } else if (row.account_id !== at.account.accountId || older) {
        this.leaving(row.trigger_id);
        this.set(row.automation_id, { account_id: at.account.accountId, query, trigger_id: null, watch_after_ms: 0, look_after_ms: 0 });
      }
    }
    for (const row of this.rows()) if (!kept.has(row.automation_id)) this.drop(row);
  }

  private drop(row: Row | undefined): void {
    if (row === undefined) return;
    this.leaving(row.trigger_id);
    this.hub.db.conn.query("DELETE FROM mail_watches WHERE automation_id = ?").run(row.automation_id);
  }

  private leaving(triggerId: string | null): void {
    if (triggerId !== null) this.hub.db.conn.query("INSERT OR IGNORE INTO mail_leaving (trigger_id) VALUES (?)").run(triggerId);
  }

  /** Ends at the service what nothing here holds any more. The same account and search share one watch there. */
  private async leave(): Promise<void> {
    this.hub.db.conn.query("DELETE FROM mail_leaving WHERE trigger_id IN (SELECT trigger_id FROM mail_watches)").run();
    for (const { trigger_id } of this.hub.db.all<{ trigger_id: string }>("SELECT trigger_id FROM mail_leaving")) {
      if (this.rows("trigger_id = ?", trigger_id).length > 0) continue;
      try {
        await unwatchMail(this.hub, trigger_id);
      } catch (error) {
        console.warn("new mail: a watch hasn't ended yet:", (error as Error).message);
        // Without a working key none of the rest ends either.
        if (error instanceof ComposioError && error.kind === "bad_key") return;
        continue;
      }
      this.hub.db.conn.query("DELETE FROM mail_leaving WHERE trigger_id = ?").run(trigger_id);
    }
  }

  /** Where the service can post to this hub; undefined where the internet can't reach it. */
  private address(): string | undefined {
    try {
      const url = new URL(this.hub.url());
      return url.protocol === "https:" && publicName(url.hostname) ? `${url.toString().replace(/\/+$/, "")}/hooks/google` : undefined;
    } catch {
      return undefined;
    }
  }

  /** Has the service tell of new mail wherever it can. What it can't tell of is found by looking. */
  private async watch(): Promise<void> {
    const url = this.address();
    for (const row of this.rows("trigger_id IS NULL OR url IS NOT ?", url ?? "")) {
      if (url === undefined) {
        this.leaving(row.trigger_id);
        if (row.trigger_id !== null) this.set(row.automation_id, { trigger_id: null, url: null, pushed: 0 });
        continue;
      }
      if (this.now() < row.watch_after_ms) continue;
      try {
        const { triggerId } = await watchMail(this.hub, row.account, row.query, url);
        if (this.same(row)) {
          if (row.trigger_id !== triggerId) this.leaving(row.trigger_id);
          this.set(row.automation_id, { trigger_id: triggerId, url });
        } else this.leaving(triggerId);
      } catch (error) {
        console.info("new mail is looked for on a timer:", (error as Error).message);
        const wait = error instanceof ComposioError && error.kind === "refused" ? DAY_MS : LOOK_MS;
        this.set(row.automation_id, { watch_after_ms: this.now() + wait });
      }
    }
  }

  /** Whether deliveries can come at all. */
  expects(): boolean {
    return mailSecret(this.hub) !== undefined;
  }

  /** A post to `/hooks/google`: false unless the service signed it. */
  delivered(headers: Headers, raw: string): boolean {
    const secret = mailSecret(this.hub);
    const d = secret === undefined ? undefined : verifyDelivery(secret, headers, raw, this.now());
    if (d === undefined) return false;
    for (const row of this.rows("trigger_id = ?", d.triggerId)) {
      if (d.kind === "ended") this.set(row.automation_id, { trigger_id: null, watch_after_ms: this.now() + LOOK_MS });
      else if (d.kind === "mail") {
        const known = this.handled(row.automation_id, [d.mail.messageId]).size > 0;
        this.set(row.automation_id, { pushed: 1, ...(known ? {} : { told_ms: row.told_ms ?? this.now() }) });
      }
    }
    return true;
  }

  // ---- looks -----------------------------------------------------------------------------------------------------------

  private handled(id: string, messageIds: string[]): Set<string> {
    const rows = this.hub.db.all<{ m: string }>("SELECT message_id AS m FROM mail_handled WHERE automation_id = ? AND message_id IN (SELECT value FROM json_each(?))", [id, JSON.stringify(messageIds)]);
    return new Set(rows.map((r) => r.m));
  }

  /** Whether the bot read more than DAY_LIMIT mails in 24 hours, whichever of its automations did. */
  private crowded(r: ProjectRef): boolean {
    const n = this.hub.db.all<{ n: number }>(
      `SELECT COUNT(DISTINCT h.message_id) AS n FROM mail_handled h JOIN automations a ON a.automation_id = h.automation_id
       WHERE a.machine_id = ? AND a.project_id = ? AND h.at_ms > ?`,
      [r.machineId, r.projectId, this.now() - DAY_MS],
    )[0]?.n;
    return (n ?? 0) > DAY_LIMIT;
  }

  /** Starts every look that is due. While an automation's last order is open its mail waits, and goes in the next one. */
  private look(): void {
    for (const row of this.rows("look_after_ms <= ?", this.now())) {
      const id = row.automation_id;
      const a = automations(this.hub).get(id);
      if (a === undefined || this.looking.has(id)) continue;
      const due = nextLook({
        startedMs: row.started_ms,
        lastLookMs: row.last_look_ms,
        ...(row.told_ms === null ? {} : { toldMs: row.told_ms }),
        pushed: row.pushed === 1,
        crowded: this.crowded(a.projectRef),
      });
      if (due > this.now() || automations(this.hub).active(id) !== undefined) continue;
      this.begin(row);
    }
  }

  /** Run now: `run` is open, and its look starts once the one under way, if any, is over. */
  later(a: Automation, run: AutomationRun): void {
    const before = this.looking.get(a.automationId) ?? Promise.resolve();
    void before.then(() => {
      this.settle();
      const row = this.rows("automation_id = ?", a.automationId)[0];
      if (row === undefined) automations(this.hub).endRun(run, "failed", { why: automations(this.hub).get(a.automationId)?.note ?? "It is switched off." });
      else return this.begin(row, run);
    });
  }

  private begin(row: Row, run?: AutomationRun): Promise<void> {
    const id = row.automation_id;
    const look = this.one(row, run)
      .catch((error) => console.warn("new mail: a look failed:", (error as Error).message))
      .finally(() => {
        if (this.looking.get(id) === look) this.looking.delete(id);
      });
    this.looking.set(id, look);
    return look;
  }

  /**
   * The mails since the last look that no look read, oldest first; `more` when there are others still. Gmail gives the
   * newest first, so it goes past every page read before, however many, to the older ones. Stops when the row is
   * switched off or changed, or its connection is another account by now: the next page would be that one's mail.
   */
  private async unread(row: Row): Promise<{ mails: Mail[]; more: boolean }> {
    const mails = new Map<string, Mail>();
    const since = lookFrom({ startedMs: row.started_ms, lastLookMs: row.last_look_ms });
    let page: string | undefined;
    while (mails.size < DAY_LIMIT) {
      const got = await mailSince(this.hub, row.account, row.query, since, page);
      const known = this.handled(row.automation_id, got.mails.map((m) => m.messageId));
      for (const m of got.mails) if (!known.has(m.messageId)) mails.set(m.messageId, m);
      // The same page again would never end.
      const last = got.page === undefined || got.page === page;
      page = got.page;
      if (last) break;
      this.settle();
      if (!this.same(row)) break;
    }
    return { mails: [...mails.values()].sort((x, y) => x.atMs - y.atMs), more: page !== undefined };
  }

  /** One look, with `run` when someone pressed Run now: another makes a run of its own only when there is mail to read. */
  private async one(row: Row, run?: AutomationRun): Promise<void> {
    const id = row.automation_id;
    const all = automations(this.hub);
    const at = this.now();
    // Mail told of from here on is the next look's.
    this.set(id, { told_ms: null });
    let found: { mails: Mail[]; more: boolean };
    try {
      found = await this.unread(row);
    } catch (error) {
      const said = (error as Error).message;
      if (run) all.endRun(run, "failed", { why: `${NOT_READ}${said}` });
      if (!this.same(row)) return;
      this.again(row, error);
      // An account that signed out ends its watch, with words of its own.
      this.settle();
      if (this.same(row)) all.noteMail(id, `${NOT_READ}${said}`);
      return;
    }
    const changed = () => {
      if (this.same(row)) return false;
      if (run) all.endRun(run, "stopped", { why: "It was switched off or changed while it looked." });
      return true;
    };
    if (changed()) return;
    const { mails, more } = found;
    if (row.pushed === 1 && row.told_ms === null && mails.some((m) => m.atMs > 0 && m.atMs < at - MISSED_MS)) {
      forgetMailSecret(this.hub);
      this.set(id, { pushed: 0, url: null });
    }
    const looked: Partial<Row> = { fails: 0, look_after_ms: 0, ...(more ? {} : { last_look_ms: at }) };
    if (mails.length === 0) {
      this.set(id, looked);
      this.noted(id);
      if (run) all.endRun(run, "done", { why: "No new mail since the last look." });
      return;
    }
    if (run === undefined) {
      // Run now came first: its look finds the same.
      if (all.active(id) !== undefined) return this.toldAgain(row);
      run = all.open(id, { kind: "mail" })[1];
      if (run.state !== "running") return this.toldAgain(row);
    }
    run = all.keepRun({ ...run, mails: mails.map((m) => runMail(m)) });
    const spent: { costUsd?: number; noPrice?: true } = {};
    let findings: Map<string, string | undefined>;
    try {
      findings = await this.read(all.get(id) as Automation, run, row.address, mails, spent);
    } catch (error) {
      all.endRun(run, "failed", { why: (error as Error).message, ...spent });
      if (this.same(row)) this.again(row, error);
      return;
    }
    if (changed()) return;
    const newest = mails.at(-1) as Mail;
    const kept = mails.map((m) => runMail(m, findings.get(m.messageId)));
    const acts = kept.filter((m) => m.finding !== undefined).length;
    // Once kept as read, a stop of the hub loses nothing: the order opens as it comes back (`Automations.recover`).
    this.hub.db.transaction((c) => {
      for (const m of mails) c.query("INSERT OR IGNORE INTO mail_handled (automation_id, message_id, at_ms) VALUES (?, ?, ?)").run(id, m.messageId, at);
      // Older mail left keeps `last_look_ms` where it is: past the day's limit, the next look is still an hour from this one.
      this.set(id, more && this.crowded((all.get(id) as Automation).projectRef) ? { ...looked, look_after_ms: at + MISSED_LOOK_MS } : looked);
      all.lastMail(id, { at: isoMs(newest.atMs || at), from: runMail(newest).from, subject: runMail(newest).subject });
      run = all.keepRun({ ...(run as AutomationRun), mails: kept, ...spent }, "read");
    });
    this.noted(id);
    if (acts === 0) all.endRun(run, "done", { why: mails.length === 1 ? "It needed nothing from you." : `None of the ${mails.length} mails needed you.` });
    else await all.actOnMail(id, run);
  }

  /** The row says what goes for it now: that so much mail comes, or nothing. */
  private noted(id: string): void {
    const a = automations(this.hub).get(id);
    if (a) automations(this.hub).noteMail(id, this.crowded(a.projectRef) ? CROWDED_NOTE : undefined);
  }

  /** A look that failed is done again later, each time a little later; what told of the mail still counts. */
  private again(row: Row, error: unknown): void {
    const wait = Math.min(LOOK_MS * 2 ** row.fails, MISSED_LOOK_MS);
    const asked = error instanceof ComposioError ? (error.retryAfterSec ?? 0) * 1000 : 0;
    this.set(row.automation_id, { fails: row.fails + 1, look_after_ms: this.now() + Math.max(wait, asked) });
    this.toldAgain(row);
  }

  /** What a look took as told and didn't read is told still. */
  private toldAgain(row: Row): void {
    if (row.told_ms !== null) this.set(row.automation_id, { told_ms: row.told_ms });
  }

  // ---- the reader ------------------------------------------------------------------------------------------------------

  /** What the reader says of each mail, by id. Throws why there is no answer. */
  private async read(a: Automation, run: AutomationRun, address: string, mails: Mail[], spent: { costUsd?: number; noPrice?: true }): Promise<Map<string, string | undefined>> {
    const found = new Map<string, string | undefined>();
    for (let i = 0; i < mails.length; i += READ_MAX) {
      for (const [id, finding] of await this.chunk(a, run, address, mails.slice(i, i + READ_MAX), spent)) found.set(id, finding);
    }
    return found;
  }

  /** One mail can't keep the rest from being read: an answer that can't be used is asked for again in halves, and a mail
   * the reader never makes sense of goes to the lead as just that. */
  private async chunk(a: Automation, run: AutomationRun, address: string, mails: Mail[], spent: { costUsd?: number; noPrice?: true }): Promise<Map<string, string | undefined>> {
    const got = readerFindings(await this.session(a, run, readerPrompt(a.prompt, mails, address), mails[0]!.messageId, mails.length, spent), mails);
    if (typeof got !== "string") return got;
    if (mails.length === 1) return new Map([[mails[0]!.messageId, UNREADABLE]]);
    const half = Math.ceil(mails.length / 2);
    return new Map([...(await this.chunk(a, run, address, mails.slice(0, half), spent)), ...(await this.chunk(a, run, address, mails.slice(half), spent))]);
  }

  private async session(a: Automation, run: AutomationRun, prompt: string, first: string, n: number, spent: { costUsd?: number; noPrice?: true }): Promise<string | undefined> {
    const w = watchers(this.hub);
    let threadId: string;
    try {
      threadId = await w.session(
        a.projectRef,
        { role: "plain", mcp: { userServers: false, servers: [] }, onlyTools: [] },
        { prompt, title: `fleetd new mail: ${a.name}`, clientRequestId: `fleetd-mail:${run.runId}:${first}:${n}` },
      );
    } catch (error) {
      throw new Error(`Its reader didn't start: ${(error as Error).message}`);
    }
    const thread = { machineId: a.projectRef.machineId, threadId };
    const startedMs = this.now();
    this.hub.db.conn.query("UPDATE automation_runs SET thread_id = ?, started_ms = ? WHERE run_id = ?").run(threadId, startedMs, run.runId);
    const key = `${thread.machineId}/${threadId}`;
    const completed = await new Promise<boolean>((done) => {
      this.readers.set(key, { thread, startedMs, done });
      this.checkReaders();
    }).finally(() => this.readers.delete(key));
    const cost = await w.costOf(thread);
    if (cost.costUsd !== undefined) spent.costUsd = Math.round(((spent.costUsd ?? 0) + cost.costUsd) * 10_000) / 10_000;
    if (cost.noPrice) spent.noPrice = true;
    if (!completed) throw new Error("Its reader failed or was stopped before it answered.");
    try {
      return await w.port.text(thread);
    } catch (error) {
      throw new Error(`Its reader's answer couldn't be read: ${(error as Error).message}`);
    }
  }

  /** Readers whose end wasn't heard, and ones that take too long. */
  private checkReaders(): void {
    for (const { thread, startedMs, done } of this.readers.values()) {
      const end = ended(this.hub, thread, startedMs);
      if (end !== undefined) done(end);
      else if (this.now() - startedMs > READ_LIMIT_MS) {
        void watchers(this.hub).port.stop(thread).catch(() => {});
        done(false);
      }
    }
  }

  private threadEvent(event: HubEvent): void {
    if (!END_EVENTS.has(event.type) || this.readers.size === 0) return;
    const threadId = event.threadId ?? (event.data as { threadId?: unknown } | undefined)?.threadId;
    this.readers.get(`${event.machineId}/${String(threadId)}`)?.done(event.type === "thread.completed");
  }

  // ---- the loop --------------------------------------------------------------------------------------------------------

  /** Everything due now, one pass at a time. The looks it starts go on by themselves (`looked`). */
  tick(): Promise<void> {
    this.ticking ??= (async () => {
      this.settle();
      this.checkReaders();
      this.look();
      await this.leave();
      await this.watch();
      this.hub.db.conn.query("DELETE FROM mail_handled WHERE at_ms < ? OR automation_id NOT IN (SELECT automation_id FROM automations)").run(this.now() - HANDLED_MS);
    })().finally(() => (this.ticking = undefined));
    return this.ticking;
  }

  /** Waits for the looks under way (tests). */
  async looked(): Promise<void> {
    while (this.looking.size > 0) await Promise.all(this.looking.values());
  }

  /** The runs a stop cut off while they read: failed, and their mail read again. */
  private cutOff(): void {
    const rows = this.hub.db.all<{ data: string; thread_id: string | null; machine: string }>(
      `SELECT r.data, r.thread_id, a.machine_id AS machine FROM automation_runs r JOIN automations a ON a.automation_id = r.automation_id
       WHERE r.state = 'running' AND r.workstream_id IS NULL AND r.seen IS NULL AND json_extract(a.data, '$.mail') IS NOT NULL`,
    );
    for (const row of rows) {
      const run = automations(this.hub).endRun(JSON.parse(row.data) as AutomationRun, "failed", { why: CUT_OFF });
      this.set(run.automationId, { told_ms: this.now() });
      if (row.thread_id !== null) void watchers(this.hub).port.stop({ machineId: row.machine, threadId: row.thread_id }).catch(() => {});
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const signal = this.hub.shutdown.signal;
    this.cutOff();
    const unsubscribe = events(this.hub).subscribe((event) => this.threadEvent(event));
    signal.addEventListener("abort", unsubscribe, { once: true });
    void (async () => {
      while (!signal.aborted) {
        try {
          await this.tick();
        } catch (error) {
          console.error("new mail: a pass failed:", error);
        }
        await Promise.race([pause(TICK_MS, signal), new Promise<void>((done) => (this.wakeUp = done))]);
      }
    })();
  }
}

/** The hub's watches for new mail, `hub.area("mail_watch")`. */
export const mailWatch = (hub: Hub) => hub.area("mail_watch", (h) => new MailWatch(h));

