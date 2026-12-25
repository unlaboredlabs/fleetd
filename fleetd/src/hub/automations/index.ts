// Automations: a project's stored prompt with its triggers, a schedule in an
// IANA time zone (a cron, or one exact time for a reminder or follow-up, D288), an incoming webhook and Run now. Each
// run opens an order for the project's lead (channel `automation`), which starts the work without a person's message.
// One run at a time per automation: a schedule or Run now while its order is open is skipped and recorded; a webhook
// call is kept with its body (D279), and every call kept meanwhile goes in one follow-up order once the open run ends.
// A run closes its order by itself once the lead's turn for it ends with nothing of it in flight (D277, D491); else the
// lead closes it. The scheduler sleeps until the earliest schedule is due; one missed while the hub was down runs once,
// late, on its return. A one-time schedule runs once and its automation is done (`doneAt`); one that comes due while another run is open waits (`fireWaiting`).
//
// A webhook URL is `<hub url>/hooks/<automationId>/<secret>`. The hub keeps the secret's SHA-256 only, compares in
// constant time, and never logs the secret or the body; the body is kept with its run and given to the lead.
//
// Runs are checked and recorded synchronously (`open`), so two triggers at once start one run without the Rust lock.
// Orders open and close through the leads area's intake (`intake(hub)`), and a lead starts with `leads(hub).autoStart`.
import type {
  Automation,
  AutomationMail,
  AutomationRun,
  AutomationRunState,
  AutomationSchedule,
  AutomationTrigger,
  AutomationWatch,
  ChatMessage,
  HubEvent,
  KnownHubEventType,
  PersonRef,
  ProjectRef,
  ThreadRef,
  Workstream,
} from "../../shared/contracts.ts";
import { diskFull, ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { hubZone } from "../attention/index.ts";
import { uuidFrom } from "../executor/index.ts";
import { leads } from "../leads/index.ts";
import { threadMachineOf, threadOf } from "../leads/stored.ts";
import { chat } from "../chat/index.ts";
import { chatPerson } from "../leads/zone.ts";
import { mailAccounts, mailServer } from "../google/index.ts";
import { unknownProject } from "../leads/seams.ts";
import { intake, type IntakeInput } from "../leads/workstreams.ts";
import { clip } from "../leads/text.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { keepRunning } from "../serve/every.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { LATE_AFTER_MS } from "../wakes/index.ts";
import { checkWatch, cronOf, isCheckIn, lastDay, named, PRESETS, watchers } from "../watchers/index.ts";
import { checkMail, CROWDED_NOTE, mailOrderText } from "./mail.ts";
import { mailWatch } from "./mail_watch.ts";
import {
  atMs,
  AUTOMATIONS_PER_PROJECT,
  firstLine,
  hex,
  invalid,
  kept,
  newSecret,
  nextAfter,
  orderText,
  QUEUED_MAX,
  queuedOrderText,
  randomId,
  RUNS_KEPT,
  sameHash,
  secretHash,
  stored,
  storedRun,
  unhex,
  why,
} from "./model.ts";

export {
  AUTOMATIONS_PER_PROJECT,
  firstLine,
  fromCall,
  nextAfter,
  orderText,
  QUEUED_MAX,
  queuedOrderText,
  RUNS_KEPT,
  WEBHOOK_BODY_MAX,
  webhookUrl,
} from "./model.ts";

/** Runs per lead thread `leadTurns` remembers seeing: more than one turn's wakes, steers and chat messages. */
const RUNS_SEEN = 32;

/** How long after a run's order closed the lead's message still counts as the run's. */
const MESSAGE_AFTER_MS = 60_000;

/** A new automation: the app's automation_create or the lead's. */
export type NewAutomation = {
  projectRef: ProjectRef;
  name: string;
  prompt: string;
  schedule?: AutomationSchedule;
  webhook: boolean;
  /** A keyId, "human" or "lead:<machineId>/<projectId>". */
  by: string;
  /** The person who made it, or asked the lead for it: the log names them, and its orders are theirs (`askedBy`). */
  person?: PersonRef;
  /** The person wrote it or said yes to it (`Automation.confirmed`). */
  confirmed: boolean;
  /** Makes a retry return the automation the first call made. */
  clientRequestId?: string;
  /** A watcher (hub/watchers): its schedule comes from `every`, in `schedule`'s zone; it has no webhook. */
  watch?: AutomationWatch;
  /** New mail starts it (mail_watch.ts), and nothing else does. */
  mail?: AutomationMail;
};

/** An edit: only the fields given change. */
export type Edit = {
  name?: string;
  prompt?: string;
  /** null takes the schedule off. */
  schedule?: AutomationSchedule | null;
  /** true adds a webhook URL (an existing one stays), false removes it. */
  webhook?: boolean;
  /** Whether the person stands behind it after this edit; undefined leaves it as it was. */
  confirmed?: boolean;
  /** A watcher's new frequency or profile; its kind stays. */
  watch?: AutomationWatch;
  /** Which mail New mail hears about from now on, whole. */
  mail?: AutomationMail;
};

/** What starts a run. */
export type Start =
  /** Run now, by a keyId, "human" or "lead:<machineId>/<projectId>". */
  | { kind: "manual"; by: string }
  /** The webhook, with its body. */
  | { kind: "webhook"; payload: string }
  /** The schedule, due at `dueMs`. */
  | { kind: "schedule"; dueMs: number }
  /** New mail that a look found (mail_watch.ts). */
  | { kind: "mail" };

const decode = (data: string) => JSON.parse(data) as Automation;
const decodeRun = (data: string) => JSON.parse(data) as AutomationRun;

/** Bind the confirmed fields to the order at intake. A rename or a later confirmation of the same version is fine. */
const revision = (a: Automation) => new Bun.CryptoHasher("sha256")
  .update(JSON.stringify([a.automationId, a.prompt, a.schedule?.cron, a.schedule?.at, a.schedule?.tz, ...(a.mail === undefined ? [] : [a.mail])]))
  .digest("hex");

const notFound = (id: string) => new ToolError("not_found", `There is no automation ${id}.`, "automation_list shows the bot's automations.");

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** The thread statuses a turn is going or queued in. */
const BUSY_THREAD = new Set(["running", "waiting"]);

/**
 * Whether anything of a run's order is still in flight: an agent of it (not a reviewer) queued, running or waiting,
 * one of its done agents still waiting on CI or a merge or on a Monitor of its own that may wake it (its thread's
 * `watchingUntil`, which a done task between two of its Monitor's wakes has), an approval or secret request of it
 * open, or a PR of it on the train.
 */
export function inFlight(hub: Hub, r: ProjectRef, w: string): boolean {
  const [m, p] = [r.machineId, r.projectId];
  const any = (sql: string, params: (string | number)[]) => hub.db.all(sql, params).length > 0;
  return (
    any(
      `SELECT 1 FROM tasks WHERE machine_id = ? AND project_id = ? AND workstream_id = ?
         AND state IN ('queued', 'running', 'idle') AND ('T' || n) NOT IN (SELECT task_id FROM review_tasks) LIMIT 1`,
      [m, p, w],
    ) ||
    any(
      `SELECT 1 FROM ci_waits c JOIN tasks t ON ('T' || t.n) = c.task_id
         WHERE t.machine_id = ? AND t.project_id = ? AND t.workstream_id = ? LIMIT 1`,
      [m, p, w],
    ) ||
    any(
      `SELECT 1 FROM tasks t JOIN threads th ON th.machine_id = json_extract(t.data, '$.threadRef.machineId') AND th.thread_id = t.thread_id
         WHERE t.machine_id = ? AND t.project_id = ? AND t.workstream_id = ? AND t.state = 'done'
           AND json_extract(th.data, '$.watchingUntil') > ? LIMIT 1`,
      [m, p, w, isoMs(hub.clock.now())],
    ) ||
    any(
      `SELECT 1 FROM requests WHERE project_key = ? AND state IN ('open', 'approved')
         AND json_extract(data, '$.workstreamId') = ? LIMIT 1`,
      [`${m}/${p}`, w],
    ) ||
    any(
      `SELECT 1 FROM changes WHERE machine_id = ? AND project_id = ? AND json_extract(data, '$.workstreamId') = ?
         AND state NOT IN ('merged', 'refused', 'abandoned') LIMIT 1`,
      [m, p, w],
    )
  );
}

/** A wake's request id, which names its run on the node (leads/wakes.rs `wake_request_id`). */
export const wakeRequestId = (r: ProjectRef, generation: number, at: string) => `fleetd-wake:${r.machineId}/${r.projectId}:${generation}:${at}`;

/** The run a send with `clientRequestId` starts on `thread` (executor `Executors::send_run_id`). */
export const sendRunId = (thread: ThreadRef, clientRequestId: string) => uuidFrom(`send\n${thread.machineId}\n${thread.threadId}\n${clientRequestId}`);

export class Automations {
  private wakeUp: (() => void) | undefined;
  private started = false;
  /** Event follow-ups, one at a time in order. */
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly hub: Hub) {}

  private now(): number {
    return this.hub.clock.now();
  }

  /** Wakes the scheduler: an automation changed, or a test moved its clock. */
  signal(): void {
    this.wakeUp?.();
  }

  private event(a: Automation, type: KnownHubEventType, summary: string, data: Record<string, unknown>): void {
    try {
      events(this.hub).append({
        at: isoMs(this.now()),
        type,
        machineId: a.projectRef.machineId,
        projectId: a.projectRef.projectId,
        summary,
        data: { ...data, projectRef: a.projectRef, automationId: a.automationId },
      });
    } catch (error) {
      console.error("automation event not appended:", error);
    }
  }

  private changedEvent(a: Automation, change: string, by: string, person?: PersonRef): void {
    const who = person === undefined ? "" : `, by ${person.name}`;
    this.event(a, "automation.changed", `Automation “${a.name}” ${change}${who}`, { change, by, ...(person ? { person } : {}) });
  }

  // ---- storage -------------------------------------------------------------------------------------------------------

  private row(id: string): Automation | undefined {
    const data = this.hub.db.all<{ data: string }>("SELECT data FROM automations WHERE automation_id = ?", [id])[0]?.data;
    return data === undefined ? undefined : decode(data);
  }

  private put(a: Automation): void {
    const next = a.nextRunAt === undefined ? null : (parseMs(a.nextRunAt) ?? null);
    const { lastRun: _, ...rest } = a;
    this.hub.db.conn
      .query("UPDATE automations SET paused = ?, next_run_ms = ?, data = ? WHERE automation_id = ?")
      .run(a.paused ? 1 : 0, next, JSON.stringify(stored(rest)), a.automationId);
  }

  private putRun(run: AutomationRun): void {
    this.hub.db.conn
      .query("UPDATE automation_runs SET state = ?, workstream_id = ?, data = ? WHERE run_id = ?")
      .run(run.state, run.workstreamId ?? null, JSON.stringify(storedRun(run)), run.runId);
  }

  private runsOf(id: string, limit: number): AutomationRun[] {
    return this.hub.db
      .all<{ data: string }>("SELECT data FROM automation_runs WHERE automation_id = ? ORDER BY at_ms DESC, rowid DESC LIMIT ?", [id, limit])
      .map((r) => decodeRun(r.data));
  }

  private workstream(w: string): Workstream | undefined {
    return workstreamGet(this.hub.db.conn, w);
  }

  /** A running run whose order has closed since is over: done or stopped as its order was. An ended one finds its message. */
  private settle(run: AutomationRun): AutomationRun {
    if (run.state !== "running" || run.workstreamId === undefined) return this.withMessage(run);
    const ws = this.workstream(run.workstreamId);
    if (ws?.state === "open") return run;
    const out: AutomationRun = ws
      ? { ...run, state: ws.state === "done" ? "done" : "stopped", endedAt: ws.updatedAt }
      : { ...run, state: "stopped", endedAt: isoMs(this.now()) };
    const found = this.withMessage(out);
    if (found === out) this.putRun(out);
    return found;
  }

  /**
   * An ended run's message in the bot's chat, kept on the run with its first line once found: the lead's first final
   * message from when its order opened until a minute after it closed (a lead may close the order, then say so).
   */
  private withMessage(run: AutomationRun): AutomationRun {
    if (run.state === "skipped") return this.skippedFor(run);
    if (run.messageId !== undefined || run.workstreamId === undefined || run.endedAt === undefined) return run;
    if (run.state !== "done" && run.state !== "stopped") return run;
    const a = this.row(run.automationId);
    const [from, until] = [parseMs(run.at), parseMs(run.endedAt)];
    if (!a || from === undefined || until === undefined) return run;
    const rows = this.hub.db.all<{ data: string }>(
      `SELECT data FROM chat_messages WHERE machine_id = ? AND project_id = ? AND created_ms >= ? AND created_ms <= ?
         AND json_valid(data) AND json_extract(data, '$.author') = 'lead' ORDER BY seq LIMIT 50`,
      [a.projectRef.machineId, a.projectRef.projectId, from, until + MESSAGE_AFTER_MS],
    );
    for (const { data } of rows) {
      const m = JSON.parse(data) as ChatMessage;
      if (m.state !== "final" || m.item !== undefined || m.history !== undefined) continue;
      const line = firstLine(m.text);
      if (line === "") continue;
      const out = storedRun({ ...run, messageId: m.messageId, said: line });
      this.putRun(out);
      return out;
    }
    return run;
  }

  /**
   * A run skipped while an earlier one's order was open links that run's message once it has one, so its row opens
   * what the run it waited on said. A skip for another reason (paused) finds no run open then and links nothing.
   */
  private skippedFor(run: AutomationRun): AutomationRun {
    if (run.messageId !== undefined) return run;
    const at = parseMs(run.at);
    if (at === undefined) return run;
    const row = this.hub.db.all<{ data: string }>(
      `SELECT data FROM automation_runs WHERE automation_id = ? AND workstream_id IS NOT NULL AND at_ms <= ? AND run_id <> ?
       ORDER BY at_ms DESC, rowid DESC LIMIT 1`,
      [run.automationId, at, run.runId],
    )[0];
    if (!row) return run;
    const before = this.settle(decodeRun(row.data));
    const ended = before.endedAt === undefined ? undefined : parseMs(before.endedAt);
    if (before.messageId === undefined || (ended !== undefined && ended < at)) return run;
    const out = storedRun({ ...run, messageId: before.messageId });
    this.putRun(out);
    return out;
  }

  /** An order closed: a run of it still recorded as running ends with it now, and says so, so the apps redraw it. */
  orderEnded(workstreamId: string): void {
    const rows = this.hub.db.all<{ data: string }>("SELECT data FROM automation_runs WHERE workstream_id = ? AND state = 'running'", [workstreamId]);
    for (const { data } of rows) {
      const run = this.settle(decodeRun(data));
      if (run.state === "running") continue;
      const a = this.row(run.automationId);
      if (a) this.runEvent(a, run, `${run.state} with ${workstreamId}`);
    }
  }

  /** The run whose order is still open, or that looks or reads now, if any: any of its runs, since a skipped trigger is newer than the one it skipped for. */
  active(id: string): AutomationRun | undefined {
    const rows = this.hub.db.all<{ data: string }>(
      "SELECT data FROM automation_runs WHERE automation_id = ? AND state = 'running' ORDER BY at_ms DESC",
      [id],
    );
    for (const { data } of rows) {
      const run = this.settle(this.recover(decodeRun(data)));
      if (run.state === "running") return run;
    }
    return undefined;
  }

  private withLastRun(a: Automation): Automation {
    const runs = this.runsOf(a.automationId, a.watch === undefined ? 1 : RUNS_KEPT);
    const last = runs[0];
    const { lastRun: _, lastDay: __, ...rest } = a;
    const day = a.watch === undefined ? {} : { lastDay: lastDay(runs, this.now()) };
    return stored(last ? { ...rest, lastRun: this.settle(last), ...day } : { ...rest, ...day });
  }

  /** A watcher's watch as given, checked: a known kind and frequency. A profile from an app from before Settings › AI is dropped: it runs on the bot's Agents pick. */
  private watchOf(_r: ProjectRef, w: AutomationWatch): AutomationWatch {
    const { profile: _, ...out } = checkWatch(w);
    return out;
  }

  /**
   * Which mail, checked, with its account by name: the one it had (`before`) or the bot's one when none is named. Refused
   * for an account the bot wasn't given.
   */
  private mailOf(r: ProjectRef, m: AutomationMail, before?: string): AutomationMail {
    const { account, ...which } = checkMail(m);
    const has = mailAccounts(this.hub, r).map((x) => x.name);
    if (has.length === 0) throw invalid("This bot has no Google account whose mail it can read.", "A person connects Google in Connections, with Gmail ticked, and gives it to this bot.");
    const name = account ?? (before !== undefined && has.includes(before) ? before : has.length === 1 ? has[0] : undefined);
    if (name === undefined) throw invalid("This bot has more than one Google account.", `Name one as mail.account: ${has.join(", ")}.`);
    if (!has.includes(name)) throw invalid(`This bot can't read mail through '${name}'.`, `It can through ${has.join(", ")}.`);
    return { account: name, ...which };
  }

  get(id: string): Automation | undefined {
    const a = this.row(id);
    return a ? this.withLastRun(a) : undefined;
  }

  /** The automation, refused unless it is `project`'s. */
  own(project: ProjectRef, id: string): Automation {
    const a = this.get(id);
    if (!a) throw notFound(id);
    if (!sameRef(a.projectRef, project)) {
      throw new ToolError("forbidden", `${id} belongs to another bot.`, "Use an automation of this bot; automation_list shows them.");
    }
    return a;
  }

  /** The project's automations, oldest first, each with its last run (batched in two queries). */
  list(r: ProjectRef): Automation[] {
    const list = this.hub.db
      .all<{ data: string }>("SELECT data FROM automations WHERE machine_id = ? AND project_id = ? ORDER BY rowid", [r.machineId, r.projectId])
      .map((row) => decode(row.data));
    if (list.length === 0) return [];
    const ids = list.map((a) => a.automationId);
    const placeholders = ids.map(() => "?").join(", ");
    const limits = new Map(list.map((a) => [a.automationId, a.watch === undefined ? 1 : RUNS_KEPT]));
    const runsById = new Map<string, AutomationRun[]>();
    const rows = this.hub.db.conn
      .query<{ automation_id: string; data: string }, string[]>(
        `SELECT automation_id, data FROM automation_runs WHERE automation_id IN (${placeholders}) ORDER BY at_ms DESC, rowid DESC`,
      )
      .all(...ids);
    for (const row of rows) {
      const cap = limits.get(row.automation_id) ?? 1;
      let arr = runsById.get(row.automation_id);
      if (!arr) runsById.set(row.automation_id, (arr = []));
      if (arr.length < cap) arr.push(decodeRun(row.data));
    }
    const now = this.now();
    return list.map((a) => {
      const runs = runsById.get(a.automationId) ?? [];
      const last = runs[0];
      const { lastRun: _, lastDay: __, ...rest } = a;
      const day = a.watch === undefined ? {} : { lastDay: lastDay(runs, now) };
      return stored(last ? { ...rest, lastRun: this.settle(last), ...day } : { ...rest, ...day });
    });
  }

  /** The project's automations with a run whose order is open now. */
  running(r: ProjectRef, workstreamId?: string): Automation[] {
    const dispatched = workstreamId === undefined ? undefined : this.hub.db.all<{ automation_revision: string | null }>(
      "SELECT automation_revision FROM workstreams WHERE n = ? AND machine_id = ? AND project_id = ?",
      [Number(workstreamId.slice(1)), r.machineId, r.projectId],
    )[0]?.automation_revision;
    return this.list(r).filter((a) => {
      if (workstreamId !== undefined && dispatched !== revision(a)) return false;
      const run = this.active(a.automationId);
      return run !== undefined && (workstreamId === undefined || run.workstreamId === workstreamId);
    });
  }

  /** Newest first, at most `limit`. */
  runs(id: string, limit: number): AutomationRun[] {
    return this.runsOf(id, limit).map((r) => this.settle(r));
  }

  /** One run of `id` with its webhook body, if it had one. */
  runWithPayload(id: string, runId: string): [AutomationRun, string | null] | undefined {
    const row = this.hub.db.all<{ data: string; payload: string | null }>(
      "SELECT data, payload FROM automation_runs WHERE automation_id = ? AND run_id = ?",
      [id, runId],
    )[0];
    return row ? [this.settle(decodeRun(row.data)), row.payload] : undefined;
  }

  /** Makes the automation; with `webhook`, also its secret, which is returned here once and never kept. */
  create(input: NewAutomation): [Automation, string | undefined] {
    const db = this.hub.db;
    if (input.clientRequestId !== undefined) {
      const existing = db.all<{ data: string }>("SELECT data FROM automations WHERE created_by = ? AND client_request_id = ?", [
        input.by,
        input.clientRequestId,
      ])[0];
      if (existing) return [this.withLastRun(decode(existing.data)), undefined];
    }
    const r = input.projectRef;
    if (!store(this.hub).projectGet(r)) throw unknownProject(r);
    const count = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM automations WHERE machine_id = ? AND project_id = ?", [r.machineId, r.projectId])[0]?.n ?? 0;
    const watch = input.watch === undefined ? undefined : this.watchOf(r, input.watch);
    if (watch !== undefined) {
      // A preset is one per bot; "Something else" as many as the person writes.
      if ((PRESETS.includes(watch.kind as never) || isCheckIn(watch)) && this.list(r).some((x) => x.watch?.kind === watch.kind)) {
        throw invalid(`The bot already has a ${named(watch, "").name} watcher.`, "Change that one's frequency instead.");
      }
      const preset = named(watch, input.prompt);
      input = {
        ...input,
        name: watch.kind === "other" && input.name.trim() !== "" ? input.name : preset.name,
        prompt: preset.prompt,
        schedule: { cron: cronOf(watch), tz: input.schedule?.tz ?? hubZone() },
        webhook: false,
      };
    }
    if (input.mail !== undefined && (input.schedule !== undefined || input.webhook || watch !== undefined)) {
      throw invalid("New mail starts this automation, so it has no schedule, webhook or watch.", "Leave them out, or make a second automation for them.");
    }
    const mail = input.mail === undefined ? undefined : this.mailOf(r, input.mail);
    const schedule = input.schedule === undefined ? undefined : kept(input.schedule);
    const now = this.now();
    const next = schedule === undefined ? undefined : nextAfter(schedule, now);
    if (count >= AUTOMATIONS_PER_PROJECT) {
      // The oldest one-time automation that has run makes room.
      const done = db.all<{ id: string }>(
        `SELECT automation_id AS id FROM automations WHERE machine_id = ? AND project_id = ?
           AND json_extract(data, '$.doneAt') IS NOT NULL ORDER BY rowid LIMIT 1`,
        [r.machineId, r.projectId],
      )[0]?.id;
      if (done === undefined) {
        throw invalid(`The bot has ${AUTOMATIONS_PER_PROJECT} automations, the most it keeps.`, "Delete one it no longer needs, or fold two into one prompt.");
      }
      this.delete(done, "hub");
    }
    const at = isoMs(now);
    const a = stored({
      automationId: randomId("au_"),
      projectRef: { machineId: r.machineId, projectId: r.projectId },
      name: input.name,
      prompt: input.prompt,
      ...(schedule === undefined ? {} : { schedule }),
      webhook: input.webhook,
      paused: false,
      ...(next === undefined ? {} : { nextRunAt: isoMs(next) }),
      ...(watch === undefined ? {} : { watch }),
      ...(mail === undefined ? {} : { mail }),
      createdBy: input.by,
      ...(input.person ? { askedBy: input.person } : {}),
      confirmed: input.confirmed,
      createdAt: at,
      updatedAt: at,
    });
    const secret = input.webhook ? newSecret() : undefined;
    db.conn
      .query(
        `INSERT INTO automations (automation_id, machine_id, project_id, created_by, client_request_id, paused,
           next_run_ms, webhook_hash, data)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        a.automationId,
        r.machineId,
        r.projectId,
        input.by,
        input.clientRequestId ?? null,
        next ?? null,
        secret === undefined ? null : hex(secretHash(secret)),
        JSON.stringify(a),
      );
    if (mail !== undefined) mailWatch(this.hub).changed();
    this.changedEvent(a, "created", input.by, input.person);
    this.signal();
    return [a, secret];
  }

  /** Applies `edit`; a new webhook's secret is returned once. */
  update(id: string, edit: Edit, by: string, person?: PersonRef): [Automation, string | undefined] {
    let a = this.row(id);
    if (!a) throw notFound(id);
    a = { ...a };
    if (a.watch !== undefined) edit = this.watchEdit(a, edit);
    else if (edit.watch !== undefined) throw invalid(`${a.name} is an automation, not a watcher.`, "Make a watcher of its own instead.");
    if (a.mail !== undefined) {
      if (edit.schedule || edit.webhook === true) throw invalid(`New mail starts ${a.name}, so it has no schedule or webhook.`, "Change which mail it hears about with mail, or make a second automation.");
      if (edit.mail !== undefined) a.mail = this.mailOf(a.projectRef, edit.mail, a.mail.account);
    } else if (edit.mail !== undefined) throw invalid(`New mail doesn't start ${a.name}.`, "Make an automation of its own for new mail instead.");
    if (edit.name !== undefined) a.name = edit.name;
    if (edit.prompt !== undefined) a.prompt = edit.prompt;
    if (edit.watch !== undefined) a.watch = edit.watch;
    if (edit.schedule !== undefined) {
      // A new schedule starts over, a one-time one that has run included.
      if (edit.schedule === null) delete a.schedule;
      else a.schedule = kept(edit.schedule);
      delete a.doneAt;
    }
    if (edit.confirmed !== undefined) a.confirmed = edit.confirmed;
    const now = this.now();
    const next = a.schedule !== undefined && !a.paused && a.doneAt === undefined ? nextAfter(a.schedule, now) : undefined;
    if (next === undefined) delete a.nextRunAt;
    else a.nextRunAt = isoMs(next);
    const secret = edit.webhook === true && !a.webhook ? newSecret() : undefined;
    if (edit.webhook !== undefined) a.webhook = edit.webhook;
    a.updatedAt = isoMs(now);
    this.put(a);
    if (edit.webhook === false || secret !== undefined) this.setHash(id, secret);
    if (edit.mail !== undefined) mailWatch(this.hub).changed();
    this.changedEvent(a, "edited", by, person);
    this.signal();
    return [this.withLastRun(a), secret];
  }

  /**
   * An edit of a watcher as it applies: a new watch (same kind) moves its schedule to the new frequency in the same
   * zone; a preset's name and prompt are fleetd's, and a watcher takes no schedule or webhook of its own.
   */
  private watchEdit(a: Automation, edit: Edit): Edit {
    const w = a.watch as AutomationWatch;
    if (edit.webhook === true) throw invalid("A watcher has no webhook.", "Leave webhook out.");
    if (edit.schedule !== undefined) throw invalid("A watcher's schedule follows how often it looks.", "Give watch with every 15m, hour or day.");
    const preset = PRESETS.includes(w.kind as never) || isCheckIn(w);
    if (preset && (edit.prompt !== undefined || edit.name !== undefined)) {
      throw invalid(`${a.name} is a preset: what it looks at is fleetd's.`, "Change how often it looks; for something else, add a watcher with one sentence.");
    }
    const out: Edit = { ...edit, ...(edit.prompt === undefined ? {} : { prompt: named(w, edit.prompt).prompt }) };
    if (edit.watch !== undefined) {
      const next = this.watchOf(a.projectRef, edit.watch);
      if (next.kind !== w.kind) throw invalid("A watcher keeps what it watches.", "Delete it and add the other one.");
      out.watch = next;
      if (next.every !== w.every) out.schedule = { cron: cronOf(next), tz: a.schedule?.tz ?? hubZone() };
    }
    return out;
  }

  private setHash(id: string, secret: string | undefined): void {
    this.hub.db.conn
      .query("UPDATE automations SET webhook_hash = ? WHERE automation_id = ?")
      .run(secret === undefined ? null : hex(secretHash(secret)), id);
  }

  /**
   * The person let it run on its own (`automation_confirm`'s card): marked `confirmed`, unless what it runs or when
   * changed since the card showed it (`shown`: its `prompt` and `schedule` as the card's JSON has them). Whether it is
   * marked now.
   */
  confirm(id: string, shown: unknown, by: string, person?: PersonRef): boolean {
    const a = this.row(id);
    if (!a) throw notFound(id);
    const o = shown !== null && typeof shown === "object" && !Array.isArray(shown) ? (shown as Record<string, unknown>) : {};
    const same = o.prompt === a.prompt && Bun.deepEquals(o.schedule ?? null, a.schedule ?? null) && Bun.deepEquals(o.mail ?? null, a.mail ?? null);
    if (!same) return a.confirmed === true;
    if (a.confirmed !== true) {
      const marked = { ...a, confirmed: true, updatedAt: isoMs(this.now()) };
      this.put(marked);
      this.changedEvent(marked, "was let run on its own", by, person);
    }
    return true;
  }

  /**
   * Paused: its schedule and webhook start nothing. Resumed: the schedule goes on from now; what it missed while
   * paused doesn't run, and a one-time schedule whose time passed meanwhile is refused until it has a new one. New mail
   * hears of what comes from now on, and is refused while the bot can't read its account.
   */
  pause(id: string, paused: boolean, by: string, person?: PersonRef): Automation {
    const found = this.row(id);
    if (!found) throw notFound(id);
    if (found.paused === paused) return this.withLastRun(found);
    if (found.mail !== undefined && !paused) {
      const at = mailServer(this.hub, found.projectRef, found.mail.account ?? "");
      if (typeof at === "string") throw invalid(at, "Its account can be changed as well.");
    }
    const now = this.now();
    const a: Automation = { ...found, paused };
    delete a.note;
    if (a.schedule !== undefined && !paused && a.doneAt === undefined) a.nextRunAt = isoMs(nextAfter(a.schedule, now));
    else delete a.nextRunAt;
    a.updatedAt = isoMs(now);
    this.put(a);
    if (a.mail !== undefined) mailWatch(this.hub).changed();
    this.changedEvent(a, paused ? "paused" : "resumed", by, person);
    this.signal();
    return this.withLastRun(a);
  }

  /** A new webhook secret; the old URL stops working at once. */
  rotate(id: string, by: string, person?: PersonRef): [Automation, string] {
    const found = this.row(id);
    if (!found) throw notFound(id);
    if (found.mail !== undefined) throw invalid(`${found.name} has no webhook.`, "Make a second automation for one.");
    const secret = newSecret();
    const a = { ...found, webhook: true, updatedAt: isoMs(this.now()) };
    this.put(a);
    this.setHash(id, secret);
    this.changedEvent(a, "has a new webhook URL", by, person);
    return [this.withLastRun(a), secret];
  }

  /** Deletes it and its runs; an order a run opened stays an order. */
  delete(id: string, by: string, person?: PersonRef): void {
    const a = this.row(id);
    if (!a) throw notFound(id);
    this.hub.db.transaction((c) => {
      c.query("DELETE FROM automation_runs WHERE automation_id = ?").run(id);
      c.query("DELETE FROM automations WHERE automation_id = ?").run(id);
    });
    if (a.mail !== undefined) mailWatch(this.hub).changed();
    this.changedEvent(a, "deleted", by, person);
    this.signal();
  }

  /** The automation whose webhook `secret` opens, else undefined: an unknown id and a wrong secret look the same. */
  webhookTarget(id: string, secret: string): Automation | undefined {
    const stored = this.hub.db.all<{ h: string | null }>("SELECT webhook_hash AS h FROM automations WHERE automation_id = ?", [id])[0]?.h;
    const given = secretHash(secret);
    // A missing automation still costs a comparison.
    const expected = stored == null ? undefined : unhex(stored);
    const ok = sameHash(given, expected ?? new Uint8Array(32)) && expected !== undefined;
    if (!ok) return undefined;
    const a = this.get(id);
    if (a && this.pruneIfRemoved(a)) return undefined;
    return a;
  }

  // ---- new mail (mail_watch.ts) --------------------------------------------------------------------------------------

  /** Every automation new mail starts, switched on or not. */
  ofMail(): Automation[] {
    return this.hub.db.all<{ data: string }>("SELECT data FROM automations WHERE json_extract(data, '$.mail') IS NOT NULL ORDER BY rowid").map((x) => decode(x.data));
  }

  /** Switched off by itself, saying why on its row; a person switches it on again. */
  endMail(id: string, note: string): void {
    const a = this.row(id);
    if (!a || a.paused) return;
    const out: Automation = { ...a, paused: true, note, updatedAt: isoMs(this.now()) };
    this.put(out);
    this.changedEvent(out, `stopped hearing about new mail: ${note}`, "hub");
  }

  /** What its row says beside the rest while it is on; undefined takes it off. */
  noteMail(id: string, note: string | undefined): void {
    const a = this.row(id);
    if (!a || a.paused || a.note === note) return;
    const { note: _, ...rest } = a;
    const out: Automation = { ...rest, ...(note === undefined ? {} : { note }) };
    this.put(out);
    this.changedEvent(out, note === undefined ? "hears about new mail as usual" : `says: ${note}`, "hub");
  }

  /** The last mail that came, of those read: a look at much mail reads the newest first and the older ones later. */
  lastMail(id: string, lastMail: NonNullable<Automation["lastMail"]>): void {
    const a = this.row(id);
    if (a && !(a.lastMail && a.lastMail.at > lastMail.at)) this.put({ ...a, lastMail });
  }

  /** A run of new mail as it stands; `seen` "read" once its reader's word is on it. */
  keepRun(run: AutomationRun, seen?: "read"): AutomationRun {
    const out = storedRun(run);
    this.putRun(out);
    if (seen !== undefined) this.hub.db.conn.query("UPDATE automation_runs SET seen = ? WHERE run_id = ?").run(seen, run.runId);
    return out;
  }

  /** Ends a run that opened no order. */
  endRun(run: AutomationRun, state: "done" | "failed" | "stopped", extra: { why: string; costUsd?: number; noPrice?: true }): AutomationRun {
    const out = storedRun({ ...run, ...extra, why: why(extra.why), state, endedAt: isoMs(this.now()) });
    this.putRun(out);
    const a = this.row(run.automationId);
    if (a) this.runEvent(a, out, state === "done" ? extra.why : `${state}: ${extra.why}`);
    return out;
  }

  /** Opens the order for the mails of `run` the reader picked, and starts the lead with it. */
  async actOnMail(id: string, run: AutomationRun): Promise<void> {
    const a = this.row(id);
    if (!a) return;
    const out = this.openOrder(a, run, undefined);
    if (out.workstreamId === undefined) this.runEvent(a, out, "failed: its order could not be opened");
    else await this.wakeLead(a, out);
  }

  // ---- runs ----------------------------------------------------------------------------------------------------------

  /**
   * A run: skipped (and recorded) while the automation is paused (schedule and webhook only) or another run's order
   * is open, but a webhook call then is kept (`deliverQueued`); else it opens the order and starts the project's lead.
   */
  async run(id: string, start: Start): Promise<AutomationRun> {
    const [a, run] = this.open(id, start);
    // A watcher's look runs in a session of its own, which watchers start; the run is running until it ends.
    if (a.watch !== undefined) {
      if (run.state === "running") watchers(this.hub).later(a, run);
      return run;
    }
    // Run now on New mail looks now; the look of a mail that came is under way already.
    if (a.mail !== undefined) {
      if (run.state === "running" && start.kind === "manual") mailWatch(this.hub).later(a, run);
      return run;
    }
    await this.wakeLead(a, run);
    return run;
  }

  /** `run` up to its order: recorded, and the order opened, without waiting for a lead to start; then `wakeLead`. */
  open(id: string, start: Start): [Automation, AutomationRun] {
    const a = this.get(id);
    if (!a) throw notFound(id);
    if (this.pruneIfRemoved(a)) throw notFound(id);
    if (a.mail !== undefined && a.paused && start.kind === "manual") throw invalid(`${a.name} is switched off.`, "Switch it on first; it then hears about mail from that moment on.");
    const now = this.now();
    const trigger: AutomationTrigger = start.kind;
    const busy = this.active(id);
    // In words a person reads beside the run (no run or order ids); the lead's automation_run names the open order.
    const going =
      busy === undefined
        ? undefined
        : busy.workstreamId !== undefined
          ? "the last run's order is still open"
          : a.watch !== undefined || a.mail !== undefined
            ? "the last look is still going"
            : "the last run is still starting";
    const webhook = start.kind === "webhook";
    const waiting = webhook ? this.queuedCount(id) : 0;
    const openNow = going !== undefined;
    // A webhook call's body is data, so one that comes while a run is open is kept (D279), up to QUEUED_MAX; one that
    // comes while calls kept earlier still wait for their order (the open run just ended) joins them, oldest first.
    let keptWhy: string | undefined;
    if (webhook && !a.paused) {
      if (going !== undefined && waiting < QUEUED_MAX) keptWhy = `Kept: ${going}; it goes once that ends.`;
      else if (going === undefined && waiting > 0) keptWhy = "Kept: it goes with the calls kept while the last run was open.";
    }
    let skipped: string | undefined;
    // The hub moved to fleetd cloud (hub/transfer/move.ts): its automations run there, never here as well.
    const moved = this.hub.peek<{ hold(): string | undefined }>("hub_move")?.hold();
    if (moved !== undefined) {
      keptWhy = undefined;
      skipped = moved;
    } else if (keptWhy === undefined) {
      if (start.kind !== "manual" && a.paused) skipped = "the automation is paused";
      else if (start.kind === "webhook" && going !== undefined) skipped = `${going}, and ${QUEUED_MAX} webhook calls already wait for it`;
      else if (start.kind === "schedule" && going !== undefined && a.schedule?.at !== undefined) {
        skipped = `${going}; this one-time run goes once that ends`;
      } else if (going !== undefined) skipped = going;
    }
    let scheduledAt: string | undefined;
    let lateMin: number | undefined;
    if (start.kind === "schedule") {
      const late = now - start.dueMs;
      scheduledAt = isoMs(start.dueMs);
      if (late >= LATE_AFTER_MS) lateMin = Math.round(late / 60_000);
    }
    const payload = start.kind === "webhook" ? start.payload : undefined;
    const state: AutomationRunState = skipped !== undefined ? "skipped" : keptWhy !== undefined ? "queued" : "running";
    const reason = keptWhy ?? skipped;
    let run: AutomationRun = storedRun({
      runId: randomId("ar_"),
      automationId: a.automationId,
      trigger,
      at: isoMs(now),
      state,
      ...(scheduledAt === undefined ? {} : { scheduledAt }),
      ...(lateMin === undefined ? {} : { lateMin }),
      ...(payload === undefined ? {} : { payloadBytes: Buffer.byteLength(payload) }),
      ...(reason === undefined ? {} : { why: why(reason) }),
      ...(start.kind === "manual" ? { by: start.by } : {}),
      ...(skipped !== undefined ? { endedAt: isoMs(now) } : {}),
    });
    this.hub.db.transaction((c) => {
      c.query(
        `INSERT INTO automation_runs (run_id, automation_id, at_ms, state, workstream_id, payload, data)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      ).run(run.runId, id, now, run.state, payload ?? null, JSON.stringify(run));
      // The newest RUNS_KEPT stay, and every run still open or kept: a kept call's row is its body's only copy, and the
      // open run is what makes later triggers wait.
      c.query(
        `DELETE FROM automation_runs WHERE automation_id = ?1 AND state NOT IN ('running', 'queued') AND run_id NOT IN
           (SELECT run_id FROM automation_runs WHERE automation_id = ?1 ORDER BY at_ms DESC, rowid DESC LIMIT ?2)`,
      ).run(id, RUNS_KEPT);
    });
    if (skipped !== undefined) {
      this.runEvent(a, run, `skipped: ${skipped}`);
      return [a, run];
    }
    if (keptWhy !== undefined) {
      if (!openNow) {
        // No run is open: the batch it joined goes now, with it.
        this.deliverQueued(id);
        const delivered = this.runWithPayload(id, run.runId);
        if (delivered) run = delivered[0];
      } else this.runEvent(a, run, `kept for later: ${keptWhy}`);
      return [a, run];
    }
    // A watcher's run opens no order: watchers start its look. New mail's opens one once its reader picked a mail.
    if (a.watch !== undefined || a.mail !== undefined) {
      this.runEvent(a, run, "looking");
      return [a, run];
    }
    run = this.openOrder(a, run, payload);
    if (run.workstreamId === undefined) this.runEvent(a, run, "failed: its order could not be opened");
    return [a, run];
  }

  /** Opens an order through the leads' intake; a refusal's message when it can't. */
  private intake(input: IntakeInput): { workstreamId: string } | { error: string } {
    try {
      return { workstreamId: intake(this.hub).intake(input).workstreamId };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  /**
   * Opens the run's order, or marks the run failed when it can't. Idempotent per run: the order's request id is the
   * run's, so a run opened again after a crash finds the order the first try made.
   */
  private openOrder(a: Automation, run: AutomationRun, payload: string | undefined): AutomationRun {
    const opened = this.intake({
      projectRef: a.projectRef,
      text: a.mail === undefined ? orderText(a, run, payload) : this.mailText(a, run),
      clientRequestId: run.runId,
      channel: "automation",
      automationRevision: revision(a),
      by: `automation:${a.automationId}`,
      ...(a.askedBy ? { startedBy: a.askedBy } : {}),
      ...(a.mail === undefined ? {} : { fromMail: true as const }),
    });
    const out: AutomationRun =
      "workstreamId" in opened
        ? storedRun({ ...run, workstreamId: opened.workstreamId })
        : storedRun({ ...run, state: "failed", why: why(opened.error), endedAt: isoMs(this.now()) });
    this.putRun(out);
    return out;
  }

  private mailText(a: Automation, run: AutomationRun): string {
    const account = a.mail?.account ?? "google";
    const at = mailServer(this.hub, a.projectRef, account);
    return mailOrderText({
      automation: a,
      runId: run.runId,
      account,
      ...(typeof at === "string" ? {} : { address: at.address }),
      mails: (run.mails ?? []).filter((m) => m.finding !== undefined),
      ...(a.note === CROWDED_NOTE ? { crowded: true } : {}),
    });
  }

  /**
   * A run recorded as running without its order: the hub stopped between the two. Its order is opened now (or found,
   * if it was made), or the run fails when its automation is gone.
   */
  private recover(run: AutomationRun): AutomationRun {
    if (run.state !== "running" || run.workstreamId !== undefined) return run;
    const a = this.row(run.automationId);
    // A watcher's run has no order to open; watchers' sweep ends one whose look a stop cut off.
    if (a?.watch !== undefined) return run;
    // New mail's has one to open once its reader's word is kept; until then its look goes on, or `MailWatch` ended it.
    if (a?.mail !== undefined) {
      const seen = this.hub.db.all<{ seen: string | null }>("SELECT seen FROM automation_runs WHERE run_id = ?", [run.runId])[0]?.seen;
      if (seen !== "read") return run;
      if (!run.mails?.some((m) => m.finding !== undefined)) return this.endRun(run, "done", { why: "None of its mail needed you." });
    }
    const payload = this.hub.db.all<{ payload: string | null }>("SELECT payload FROM automation_runs WHERE run_id = ?", [run.runId])[0]?.payload;
    if (!a) {
      const failed = storedRun({
        ...run,
        state: "failed",
        why: why("the workspace stopped before its order opened, and the automation is gone"),
        endedAt: isoMs(this.now()),
      });
      this.putRun(failed);
      return failed;
    }
    const out = this.openOrder(a, run, payload ?? undefined);
    this.runEvent(
      a,
      out,
      out.workstreamId !== undefined ? `opened ${out.workstreamId} after a workspace restart` : "failed: its order could not be opened after a workspace restart",
    );
    return out;
  }

  /** At hub start: every run a stop left without its order, recovered, and the leads of the orders opened told. */
  async recoverAll(): Promise<void> {
    const rows = this.hub.db.all<{ data: string }>("SELECT data FROM automation_runs WHERE state = 'running' AND workstream_id IS NULL ORDER BY at_ms");
    const opened: AutomationRun[] = [];
    for (const { data } of rows) {
      try {
        const run = this.recover(decodeRun(data));
        if (run.workstreamId !== undefined) opened.push(run);
      } catch (error) {
        console.warn("automation run not recovered:", (error as Error).message);
      }
    }
    for (const run of opened) {
      const a = this.row(run.automationId);
      if (a) await this.wakeLead(a, run);
    }
  }

  // ---- a person's zone moving ---------------------------------------------------------------------------------------

  /**
   * Person `personId` moved from zone `from` to `to` (their device sent another, `chat_send`'s tz): every schedule on
   * `from` of the bots whose schedules follow them (they wrote last in its chat, `chatPerson`; `writing`, where they
   * write now, counts) moves to `to`, so all their schedules keep one zone. A repeating one keeps its wall-clock time (08:00
   * stays 08:00 on the new clock); a one-time one keeps its instant. Each bot's chat says what moved. A schedule on
   * another zone was named on purpose and stays; a one-time one that has run stays as it ran. How many moved.
   */
  followZone(personId: string, from: string, to: string, writing?: ProjectRef): number {
    const rows = this.hub.db.all<{ data: string }>(
      "SELECT data FROM automations WHERE json_extract(data, '$.schedule.tz') = ? AND json_extract(data, '$.doneAt') IS NULL ORDER BY rowid",
      [from],
    );
    const moved = new Map<string, { r: ProjectRef; n: number }>();
    const follows = new Map<string, boolean>();
    for (const { data } of rows) {
      const a = decode(data);
      const key = `${a.projectRef.machineId}/${a.projectRef.projectId}`;
      let theirs = follows.get(key);
      if (theirs === undefined) {
        theirs = (writing !== undefined && sameRef(writing, a.projectRef)) || chatPerson(this.hub.db, a.projectRef) === personId;
        follows.set(key, theirs);
      }
      if (!theirs) continue;
      const s = a.schedule as AutomationSchedule;
      let next: AutomationSchedule;
      try {
        next = s.at === undefined ? kept({ ...s, tz: to }) : kept({ at: isoMs(atMs(s.at, s)), tz: to });
      } catch (error) {
        console.warn(`automation ${a.automationId} kept its zone:`, (error as Error).message);
        continue;
      }
      const out: Automation = { ...a, schedule: next, updatedAt: isoMs(this.now()) };
      if (!a.paused) {
        try {
          out.nextRunAt = isoMs(nextAfter(next, this.now()));
        } catch {
          delete out.nextRunAt;
        }
      }
      this.put(out);
      this.changedEvent(out, `moved to ${to} with its person's zone`, "hub");
      moved.set(key, { r: a.projectRef, n: (moved.get(key)?.n ?? 0) + 1 });
    }
    let n = 0;
    for (const { r, n: count } of moved.values()) {
      n += count;
      const what = count === 1 ? "Your automation now runs" : `Your ${String(count)} automations now run`;
      try {
        chat(this.hub).activity(r, {
          kind: "automation",
          label: `${count === 1 ? "Automation" : `${String(count)} automations`} moved to ${to}`,
          detail: `${what} on ${to} time, the zone of the device you last wrote from. ${count === 1 ? "It was" : "They were"} on ${from}.`,
        });
      } catch (error) {
        console.warn("a zone move's activity was not recorded:", (error as Error).message);
      }
    }
    if (n > 0) this.signal();
    return n;
  }

  // ---- removed projects ----------------------------------------------------------------------------------------------

  /** Deletes the automations of `r` with their runs: the project is gone, so they start nothing. */
  private deleteProject(r: ProjectRef): Automation[] {
    const gone = this.list(r);
    this.hub.db.transaction((c) => {
      c.query(
        `DELETE FROM automation_runs WHERE automation_id IN
           (SELECT automation_id FROM automations WHERE machine_id = ? AND project_id = ?)`,
      ).run(r.machineId, r.projectId);
      c.query("DELETE FROM automations WHERE machine_id = ? AND project_id = ?").run(r.machineId, r.projectId);
    });
    if (gone.some((a) => a.mail !== undefined)) mailWatch(this.hub).changed();
    for (const a of gone) this.changedEvent(a, "deleted with its bot", "hub");
    if (gone.length > 0) this.signal();
    return gone;
  }

  /** True (and its project's automations deleted) when the hub no longer has `a`'s project. */
  private pruneIfRemoved(a: Automation): boolean {
    if (store(this.hub).projectGet(a.projectRef)) return false;
    this.deleteProject(a.projectRef);
    return true;
  }

  /** Every project with automations that the hub's cache no longer has: their automations deleted. */
  pruneRemoved(): number {
    const projects = this.hub.db.all<{ machine_id: string; project_id: string }>("SELECT DISTINCT machine_id, project_id FROM automations");
    let n = 0;
    for (const p of projects) {
      const r = { machineId: p.machine_id, projectId: p.project_id };
      if (!store(this.hub).projectGet(r)) n += this.deleteProject(r).length;
    }
    return n;
  }

  // ---- webhook calls kept while a run was open ---------------------------------------------------------------------

  private queuedCount(id: string): number {
    return this.hub.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE automation_id = ? AND state = 'queued'", [id])[0]?.n ?? 0;
  }

  /**
   * The webhook calls kept while the automation's last run was open, once it no longer is: one order for them all, and
   * each call's run running with it. Undefined while a run is open or none wait. Idempotent: the order's request id is
   * the oldest call's run id.
   */
  deliverQueued(id: string): [Automation, AutomationRun] | undefined {
    const a = this.row(id);
    if (!a || this.active(id) !== undefined) return undefined;
    const runs = this.hub.db
      .all<{ data: string; payload: string | null }>(
        "SELECT data, payload FROM automation_runs WHERE automation_id = ? AND state = 'queued' ORDER BY at_ms, rowid",
        [id],
      )
      .map((r): [AutomationRun, string | null] => [decodeRun(r.data), r.payload]);
    const first = runs[0]?.[0];
    if (!first) return undefined;
    const opened = this.intake({
      projectRef: a.projectRef,
      text: queuedOrderText(a, runs),
      clientRequestId: first.runId,
      channel: "automation",
      automationRevision: revision(a),
      by: `automation:${a.automationId}`,
      ...(a.askedBy ? { startedBy: a.askedBy } : {}),
    });
    const n = runs.length;
    const delivered = runs.map(([run]) => {
      const out: AutomationRun =
        "workstreamId" in opened
          ? storedRun({
              ...run,
              state: "running",
              workstreamId: opened.workstreamId,
              why: why(`Kept while an earlier run was open; went in one order with ${n} webhook call${n === 1 ? "" : "s"}.`),
            })
          : storedRun({ ...run, state: "failed", why: why(opened.error), endedAt: isoMs(this.now()) });
      this.putRun(out);
      return out;
    });
    const head = delivered[0] as AutomationRun;
    if (head.workstreamId === undefined) this.runEvent(a, head, `failed: the order for ${n} kept webhook calls could not be opened`);
    return [a, head];
  }

  /** Delivers every automation's kept webhook calls whose open run has ended, and starts the leads that get them. */
  async deliverAll(): Promise<void> {
    const ids = this.hub.db.all<{ id: string }>("SELECT DISTINCT automation_id AS id FROM automation_runs WHERE state = 'queued'");
    for (const { id } of ids) {
      try {
        const got = this.deliverQueued(id);
        if (got) await this.wakeLead(got[0], got[1]);
      } catch (error) {
        console.warn("kept webhook calls not delivered:", (error as Error).message);
      }
    }
  }

  // ---- runs that close themselves ------------------------------------------------------------------------------------

  /** Runs each lead thread was seen running, by `<machine>/<thread>` (bounded LRU so old lead threads don't accumulate). */
  private readonly ran = new Map<string, string[]>();
  private static readonly RAN_THREADS_MAX = 128;

  /** One followed thread event: the run it names remembered, and at a turn's end the runs it dealt with closed. */
  async threadEvent(event: HubEvent): Promise<void> {
    const data = (event.data ?? undefined) as Record<string, unknown> | undefined;
    const thread = event.threadId ?? (typeof data?.threadId === "string" ? data.threadId : undefined);
    if (event.machineId === undefined || thread === undefined) return;
    const lead = leads(this.hub).records.leadByThread(event.machineId, thread);
    if (!lead) return;
    const key = `${threadMachineOf(lead)}/${lead.threadId}`;
    let seen = this.ran.get(key);
    if (seen === undefined) {
      seen = [];
      if (this.ran.size >= Automations.RAN_THREADS_MAX) {
        const oldest = this.ran.keys().next().value;
        if (oldest !== undefined) this.ran.delete(oldest);
      }
    } else {
      this.ran.delete(key);
    }
    this.ran.set(key, seen);
    const run = data?.runId;
    if (typeof run === "string" && !seen.includes(run)) {
      seen.push(run);
      if (seen.length > RUNS_SEEN) seen.shift();
    }
    if (event.type !== "thread.started" && event.type !== "thread.waiting") await this.closeRuns(lead.projectRef, [...seen]);
  }

  /**
   * An automation's run closes itself (D277, in every project since D491), so one its lead never closed can't skip
   * every later run. Once the lead's thread has no turn going or queued, a run closes whose order the lead was given in
   * a message whose own run has been seen (`ran`, or the thread's latest run): its first message for an order opened by
   * then, else its latest wake for one opened by that wake. A run whose order still has anything in flight (`inFlight`)
   * stays open: the lead closes it, or a later turn end does once nothing is left.
   */
  async closeRuns(r: ProjectRef, ran: string[]): Promise<void> {
    const hub = this.hub;
    const lead = leads(hub).records.leadGet(r);
    if (!lead) return;
    const thread = threadOf(lead);
    const t = store(hub).threadGet(thread);
    if (!t || BUSY_THREAD.has(t.thread.status)) return;
    const latest = t.lastRunId;
    let sent = lead.startedAt;
    const w = lead.lastWakeAt;
    if (w !== undefined && w > lead.startedAt) {
      const run = sendRunId(thread, wakeRequestId(r, lead.sessionGeneration, w));
      if (latest === run || ran.includes(run)) sent = w;
    }
    const rows = hub.db.all<{ data: string }>(
      `SELECT r.data FROM automation_runs r JOIN automations a ON a.automation_id = r.automation_id
       WHERE a.machine_id = ? AND a.project_id = ? AND r.state = 'running' AND r.workstream_id IS NOT NULL
       ORDER BY r.at_ms`,
      [r.machineId, r.projectId],
    );
    for (const { data } of rows) {
      const run = decodeRun(data);
      const ws = run.workstreamId;
      if (ws === undefined) continue;
      // One opened after the last message is the next turn's. The same millisecond counts as before.
      const order = this.workstream(ws);
      const seen = order?.state === "open" && order.createdAt <= sent;
      if (!seen || inFlight(hub, r, ws)) continue;
      try {
        await intake(hub).close(r, ws, "the lead's turn for this run ended", `automation:${run.automationId}`);
      } catch (error) {
        console.info(`automation run left open (${ws}): ${(error as Error).message}`);
        continue;
      }
      try {
        const settled = this.settle(run);
        const a = this.row(settled.automationId);
        if (a) this.runEvent(a, settled, `closed ${ws} once the lead's turn ended`);
      } catch (error) {
        console.warn("automation run not settled:", (error as Error).message);
      }
    }
  }

  /**
   * Starts the project's lead if it has none; its first message carries the waiting orders in full. A running lead was
   * woken by the order itself; one that can't start now starts once it can.
   */
  async wakeLead(a: Automation, run: AutomationRun): Promise<void> {
    const w = run.workstreamId;
    if (w === undefined) return;
    let lead: string;
    try {
      const started = await leads(this.hub).autoStart(a.projectRef, undefined, { kind: "order", workstreamId: w });
      lead =
        started.kind === "running" ? "the lead has it" : started.kind === "started" ? "the lead started with it" : `it waits for the lead: ${started.message}`;
    } catch (error) {
      lead = `it waits for the lead: ${(error as Error).message}`;
    }
    this.runEvent(a, run, `opened ${w}; ${lead}`);
  }

  private runEvent(a: Automation, run: AutomationRun, what: string): void {
    const by = run.trigger === "schedule" ? "on schedule" : run.trigger === "webhook" ? "from its webhook" : run.trigger === "mail" ? "for new mail" : "by Run now";
    this.event(a, "automation.run", clip(`Automation “${a.name}” ran ${by}: ${what}`, 200), {
      runId: run.runId,
      trigger: run.trigger,
      state: run.state,
      workstreamId: run.workstreamId ?? null,
    });
  }

  // ---- the schedule --------------------------------------------------------------------------------------------------

  /**
   * A due schedule: its next run moves on first, from now, so runs missed while the hub was down collapse into this
   * one (a one-time schedule is done instead); then the run. A one-time run skipped for an open run isn't done: it
   * waits for that run to end (`fireWaiting`).
   */
  async fire(id: string, dueMs: number): Promise<void> {
    const found = this.row(id);
    if (!found) return;
    const now = this.now();
    const once = found.schedule?.at !== undefined;
    const a: Automation = { ...found };
    let next: number | undefined;
    if (once) a.doneAt = isoMs(now);
    else if (a.schedule !== undefined && !a.paused) {
      try {
        next = nextAfter(a.schedule, now);
      } catch {
        next = undefined;
      }
    }
    if (next === undefined) delete a.nextRunAt;
    else a.nextRunAt = isoMs(next);
    this.put(a);
    const run = await this.run(id, { kind: "schedule", dueMs });
    if (once && run.state === "skipped") {
      const waiting = this.row(id);
      if (waiting && !waiting.paused) {
        delete waiting.doneAt;
        this.put(waiting);
      }
    }
  }

  /** Runs each one-time schedule that came due while another run of its automation was open, once none is. */
  async fireWaiting(): Promise<void> {
    const rows = this.hub.db.all<{ data: string }>(
      `SELECT data FROM automations WHERE next_run_ms IS NULL AND paused = 0
         AND json_extract(data, '$.schedule.at') IS NOT NULL AND json_extract(data, '$.doneAt') IS NULL
       ORDER BY rowid`,
    );
    const now = this.now();
    for (const { data } of rows) {
      let a: Automation;
      let due: number;
      try {
        a = decode(data);
        const s = a.schedule as AutomationSchedule;
        due = atMs(s.at as string, s);
      } catch {
        continue;
      }
      if (due > now) continue;
      const id = a.automationId;
      try {
        if (this.active(id) !== undefined) continue;
      } catch {
        continue;
      }
      try {
        await this.fire(id, due);
      } catch (error) {
        console.warn(`waiting one-time run of ${id} not started:`, (error as Error).message);
      }
    }
  }

  /** Sleeps until the earliest schedule is due, or until an automation changes. */
  private scheduler(): Promise<void> {
    const stop = this.hub.shutdown.signal;
    return keepRunning("the automations' scheduler", stop, async () => {
      const row = this.hub.db.all<{ id: string; due: number }>(
        "SELECT automation_id AS id, next_run_ms AS due FROM automations WHERE next_run_ms IS NOT NULL ORDER BY next_run_ms LIMIT 1",
      )[0];
      const wait = row ? row.due - this.now() : undefined;
      if (!row || (wait as number) > 0) {
        await new Promise<void>((resolve) => {
          const timer = wait === undefined ? undefined : setTimeout(done, Math.min(wait, 2 ** 31 - 1));
          const wakeUp = () => done();
          function done() {
            clearTimeout(timer);
            stop.removeEventListener("abort", done);
            resolve();
          }
          this.wakeUp = wakeUp;
          stop.addEventListener("abort", done);
        });
        this.wakeUp = undefined;
        return;
      }
      try {
        await this.fire(row.id, row.due);
      } catch (error) {
        if (diskFull(error)) throw error;
        // Its next run was moved on before the run, so one failure doesn't spin the loop.
        console.error(`automation ${row.id} run failed:`, (error as Error).message);
        this.hub.db.conn.query("UPDATE automations SET next_run_ms = NULL WHERE automation_id = ? AND next_run_ms = ?").run(row.id, row.due);
      }
    });
  }

  /** Runs `fn` after the follow-ups queued before it, its failure logged. */
  private then(what: string, fn: () => Promise<unknown> | unknown): Promise<void> {
    this.chain = this.chain.then(async () => {
      try {
        await fn();
      } catch (error) {
        console.warn(`automations: ${what} failed:`, (error as Error).message);
      }
    });
    return this.chain;
  }

  /** Waits for the event follow-ups queued so far (tests). */
  settled(): Promise<void> {
    return this.chain;
  }

  /**
   * Deletes the automations of projects removed while the hub was down, recovers runs a stop left without their order,
   * then runs the scheduler and follows project removals, leads' turn ends and closed orders, until the hub stops.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    const log = events(this.hub);
    const unsubscribe = log.subscribe((event) => {
      switch (event.type) {
        case "project.removed":
          void this.then("pruning a removed bot", () => this.pruneRemoved());
          break;
        case "workstream.done":
        case "workstream.state": {
          const data = event.data as { workstreamId?: unknown; state?: unknown } | undefined;
          if (event.type === "workstream.state" && data?.state === "open") break;
          void this.then("an order's end", async () => {
            if (typeof data?.workstreamId === "string") this.orderEnded(data.workstreamId);
            await this.deliverAll();
            await this.fireWaiting();
          });
          break;
        }
        case "thread.started":
        case "thread.waiting":
        case "thread.completed":
        case "thread.failed":
        case "thread.interrupted":
        case "thread.usage_limited":
          void this.then("a lead's turn", () => this.threadEvent(event));
          break;
      }
    });
    this.hub.shutdown.signal.addEventListener("abort", unsubscribe, { once: true });
    void this.then("the catch-up at start", async () => {
      try {
        this.pruneRemoved();
      } catch (error) {
        console.warn("automations of removed projects not deleted:", (error as Error).message);
      }
      await this.recoverAll();
      await this.deliverAll();
      await this.fireWaiting();
      for (const lead of leads(this.hub).records.leadsList()) await this.closeRuns(lead.projectRef, []);
    }).then(() => this.scheduler());
  }
}

/** The hub's automations, `hub.area("automations")`: `automations(hub).list(r)`, `.running(r)`. */
export const automations = (hub: Hub) => hub.area("automations", (h) => new Automations(h));
