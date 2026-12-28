// A person's own memory's tidy (the hub's hub/memory/tidy.ts and tidy_store.ts): once a night per
// person, after the night's per-bot refreshes (./refresh.ts), and once soon after a write leaves their memory past a cap
// (./memory.ts `askTidy`). It reads the person's whole memory (the core `user.md` and its topics) and each bot's chat
// since its last run, only that person's own words (and the lead's where nobody else wrote), and may merge
// duplicates, apply newer corrections, tighten wording and move detail into topics, with `memory_read`, `remember` and
// `forget` on that person's memory alone (the policy holds a tidy's session to user scope). At its end one "Memory
// refreshed: +a ~b −c" line with Undo in the bot that hosted it, which Undo all puts back exactly from the files it
// found (`memory_refresh_lines.snapshot`). A night with nothing new from the person and their memory as the last tidy
// left it is skipped.
//
// What the hub runs under its one lock, and what does here: its pass is the refresh's (./refresh.ts TICK calls
// `tidyPass` after the per-bot part), which starts at most one tidy a pass; a start is a claim on the person's
// `memory_tidies` row and the job LAUNCH, as a refresh's is.
import type { AutomationTrigger, ChatMessage, MemoryRefreshRun, PersonId, ProjectRef, RememberedItem } from "fleetd/contracts";
import { launchAccount } from "fleetd/hub/claude_accounts/setup";
import type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";
import { listed, refreshedSummary, RUN_LIMIT_MS } from "fleetd/hub/memory/refresh_rules";
import {
  type Snapshot,
  snapshotKey,
  TIDY_CHAT_CHARS,
  TIDY_DEBOUNCE_MS,
  TIDY_GAP_MS,
  TIDY_LATEST_MS,
  TIDY_PROMPT_ID,
  tidyChatLine,
  tidyMemory,
  tidyPrompt,
} from "fleetd/hub/memory/tidy_rules";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { addJob, failure, type Job, outsideJob, projectExists, type Run as JobRun, seeing, type Service, type Tx } from "../area.ts";
import { recordActivity } from "../chat/area.ts";
import { prompts } from "../leads/prompts.ts";
import { pickProfile } from "../projects/picks.ts";
import { launch } from "../tasks/executor/sessions.ts";
import { STOP } from "../tasks/follow.ts";
import { isRefusal, nodeAccounts, setup } from "../vault/claude_accounts.ts";
import { Memory, putLineItems } from "./memory.ts";
import { held, launchOptions, node, outcome } from "./refresh.ts";
import { markMemorySession } from "./memory_sessions.ts";
import { ended, threadOf } from "./turn.ts";
import { everyBot } from "../seeing.ts";

/** A claimed tidy's launch on its host's machine. */
export const TIDY_LAUNCH = "artifacts.memory_tidy_launch";
/** A chat's rows a tidy reads at most, newest first. */
const CHAT_ROWS = 2_000;
/** Why a person's night is skipped. */
const QUIET = "Nothing new since the last tidy.";
/** A write past a cap asked for it. */
const CAP_TRIGGER: AutomationTrigger = "cap";

// ---- the person's row (the hub's tidy_store.ts) -----------------------------------------------------------------------

/** A bot's key in `watermarks`. */
const botKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

type Tidy = {
  watermarks: Record<string, number>;
  nightMs?: number;
  dueMs?: number;
  host?: ProjectRef;
  threadId?: string;
  startedMs?: number;
  /** When the last tidy whose session started started: TIDY_GAP_MS counts from it. */
  lastStartedMs?: number;
  trigger?: string;
  readTo?: Record<string, number>;
  items: RememberedItem[];
  /** Whether anything but the running tidy wrote the person's memory while it ran: Undo all then can't restore `before`. */
  outside?: boolean;
  before?: Snapshot;
  seen?: string;
  lastRun?: MemoryRefreshRun;
  messageId?: string;
  /** That line when only the person's Memory page shows it (no bot of their own to post it in). */
  line?: ChatMessage;
};

type Row = {
  watermarks: string;
  night_ms: string | null;
  due_ms: string | null;
  host_machine: string | null;
  host_project: string | null;
  thread_id: string | null;
  started_ms: string | null;
  last_started_ms: string | null;
  trigger: string | null;
  read_to: string | null;
  items: string;
  outside: string;
  before: string | null;
  seen: string | null;
  last_run: string | null;
  message_id: string | null;
  line: string | null;
};

export const parseOr = <T>(text: string | null, fallback: T): T => {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

function tidyOf(row: Row | undefined): Tidy {
  if (!row) return { watermarks: {}, items: [] };
  const t: Tidy = { watermarks: parseOr<Record<string, number>>(row.watermarks, {}), items: parseOr<RememberedItem[]>(row.items, []) };
  if (row.night_ms !== null) t.nightMs = Number(row.night_ms);
  if (row.due_ms !== null) t.dueMs = Number(row.due_ms);
  if (row.host_machine !== null && row.host_project !== null) t.host = { machineId: row.host_machine, projectId: row.host_project };
  if (row.thread_id !== null) t.threadId = row.thread_id;
  if (row.started_ms !== null) t.startedMs = Number(row.started_ms);
  if (row.last_started_ms !== null) t.lastStartedMs = Number(row.last_started_ms);
  if (row.trigger !== null) t.trigger = row.trigger;
  const readTo = parseOr<Record<string, number> | undefined>(row.read_to, undefined);
  if (readTo) t.readTo = readTo;
  if (Number(row.outside) === 1) t.outside = true;
  const before = parseOr<Snapshot | undefined>(row.before, undefined);
  if (before) t.before = before;
  if (row.seen !== null) t.seen = row.seen;
  const last = parseOr<MemoryRefreshRun | undefined>(row.last_run, undefined);
  if (last) t.lastRun = last;
  if (row.message_id !== null) t.messageId = row.message_id;
  const line = parseOr<ChatMessage | undefined>(row.line, undefined);
  if (line) t.line = line;
  return t;
}

/** The person's row, held to the end of the transaction (made when there is none). */
async function getTidy(tx: Tx, person: PersonId): Promise<Tidy> {
  await tx`insert into memory_tidies (person_id) values (${person}) on conflict do nothing`;
  const [row] = await tx<Row[]>`
    select watermarks, night_ms, due_ms, host_machine, host_project, thread_id, started_ms, last_started_ms, trigger, read_to, items, outside, before, seen, last_run, message_id, line
    from memory_tidies where person_id = ${person} for update`;
  return tidyOf(row);
}

async function putTidy(tx: Tx, person: PersonId, t: Tidy): Promise<void> {
  const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
  await tx`
    insert into memory_tidies (person_id, watermarks, night_ms, due_ms, host_machine, host_project, thread_id, started_ms, last_started_ms, trigger, read_to, items, outside, before, seen, last_run, message_id, line)
    values (${person}, ${JSON.stringify(t.watermarks)}, ${t.nightMs ?? null}, ${t.dueMs ?? null}, ${t.host?.machineId ?? null}, ${t.host?.projectId ?? null},
      ${t.threadId ?? null}, ${t.startedMs ?? null}, ${t.lastStartedMs ?? null}, ${t.trigger ?? null}, ${json(t.readTo)}, ${JSON.stringify(t.items)}, ${t.outside === true ? 1 : 0}, ${json(t.before)}, ${t.seen ?? null},
      ${json(t.lastRun)}, ${t.messageId ?? null}, ${json(t.line)})
    on conflict (team_id, person_id) do update set watermarks = excluded.watermarks, night_ms = excluded.night_ms, due_ms = excluded.due_ms,
      host_machine = excluded.host_machine, host_project = excluded.host_project, thread_id = excluded.thread_id, started_ms = excluded.started_ms, last_started_ms = excluded.last_started_ms,
      trigger = excluded.trigger, read_to = excluded.read_to, items = excluded.items, outside = excluded.outside, before = excluded.before, seen = excluded.seen,
      last_run = excluded.last_run, message_id = excluded.message_id, line = excluded.line`;
}

// ---- what a tidy reads ------------------------------------------------------------------------------------------------

type Bot = { r: ProjectRef; title: string };

/** The team's bots, by machine and id. */
async function bots(tx: Tx): Promise<Bot[]> {
  const rows = await tx<{ machine_id: string; project_id: string; title: string | null }[]>`
    select machine_id, project_id, data ->> 'title' as title from projects order by machine_id, project_id`;
  return rows.map((p) => ({ r: { machineId: p.machine_id, projectId: p.project_id }, title: p.title ?? p.project_id }));
}

/** `person`'s words in bot `r` after `watermark`, as the tidy reads them (newest TIDY_CHAT_CHARS kept); undefined when there are none. */
async function chatOf(tx: Tx, r: ProjectRef, person: PersonId, only: boolean, watermark: number): Promise<{ text: string; readTo: number } | undefined> {
  const rows = await tx<{ seq: string; created_ms: string; data: ChatMessage }[]>`
    select seq, created_ms, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > ${watermark} and held = 0
    order by seq desc limit ${CHAT_ROWS}`;
  const theirs = (m: ChatMessage) => m.author === "human" && (m.person === undefined ? only : m.person.personId === person);
  const mine = rows.filter((row) => theirs(row.data));
  if (mine.length === 0) return undefined;
  // The lead's lines only where nobody else wrote in what it reads: its answers to another are theirs.
  const solo = !rows.some((row) => row.data.author === "human" && !theirs(row.data));
  const lines: string[] = [];
  let used = 0;
  let cut = 0;
  for (const { data } of rows) {
    const line = tidyChatLine(data, person, only, solo);
    if (line === undefined) continue;
    const bytes = Buffer.byteLength(line);
    if (used + bytes > TIDY_CHAT_CHARS) {
      cut += 1;
      continue;
    }
    used += bytes;
    lines.push(line);
  }
  lines.reverse();
  return {
    text: `${cut > 0 ? `(${cut} older messages left out.)\n` : ""}${lines.join("\n")}`,
    readTo: Number((rows[0] as { seq: string }).seq),
  };
}

/**
 * The bots `person` wrote in, last first, each with whether it is their own bot: they wrote in it and nobody else did,
 * so its chat may show their entries.
 */
async function wroteIn(tx: Tx, person: PersonId, only: boolean): Promise<{ r: ProjectRef; own: boolean }[]> {
  // A human line is theirs when it names them, or names nobody on a team of only them.
  const [p, alone] = [person, only];
  const rows = await tx<{ machine_id: string; project_id: string; own: boolean }[]>`
    select c.machine_id, c.project_id, bool_and(coalesce(c.data #>> '{person,personId}' = ${p}, ${alone})) as own from chat_messages c
    join projects j on j.team_id = c.team_id and j.machine_id = c.machine_id and j.project_id = c.project_id
    where c.held = 0 and c.data ->> 'author' = 'human'
    group by c.machine_id, c.project_id
    having bool_or(coalesce(c.data #>> '{person,personId}' = ${p}, ${alone}))
    order by max(c.created_ms) filter (where coalesce(c.data #>> '{person,personId}' = ${p}, ${alone})) desc, c.machine_id, c.project_id`;
  return rows.map((row) => ({ r: { machineId: row.machine_id, projectId: row.project_id }, own: row.own }));
}

/** Whether `r` is `person`'s own bot, as `wroteIn` says. */
async function ownBot(tx: Tx, person: PersonId, r: ProjectRef, only: boolean): Promise<boolean> {
  return (await wroteIn(tx, person, only)).some((b) => b.own && b.r.machineId === r.machineId && b.r.projectId === r.projectId);
}

/**
 * The bot whose machine runs `person`'s tidy: their own bot they wrote in last, else any bot they wrote in, last
 * first, else any bot, that can hold the session now. Only their own bot's chat gets the line (`finish`).
 */
async function hostOf(tx: Tx, service: Service, person: PersonId, only: boolean): Promise<ProjectRef | undefined> {
  const wrote = await wroteIn(tx, person, only);
  const key = (r: ProjectRef) => botKey(r);
  const ranked = [...wrote.filter((b) => b.own).map((b) => b.r), ...wrote.filter((b) => !b.own).map((b) => b.r)];
  const seen = new Set(ranked.map(key));
  for (const b of await bots(tx)) if (!seen.has(key(b.r))) ranked.push(b.r);
  for (const r of ranked) {
    if ((await node(tx, r.machineId)).can && (await held(tx, service, r)) === undefined) return r;
  }
  return undefined;
}

/** Whether the night's per-bot refreshes are done: none runs, and every bot's row has that night. */
async function refreshesDone(tx: Tx, night: number): Promise<boolean> {
  const [row] = await tx<{ waiting: boolean }[]>`
    select exists (select 1 from memory_refreshes where thread_id is not null)
      or exists (select 1 from projects p where not exists (select 1 from memory_refreshes r
        where r.team_id = p.team_id and r.machine_id = p.machine_id and r.project_id = p.project_id and r.night_ms >= ${night})) as waiting`;
  return row?.waiting !== true;
}

// ---- a tidy's start and end -------------------------------------------------------------------------------------------

type Launch = { team: string; person: PersonId; host: ProjectRef; threadId: string; input: LaunchInput; options: LaunchOptions };

/**
 * Starts `person`'s tidy if one is due: the night's (`night`, once the per-bot refreshes are done or TIDY_LATEST_MS
 * passed) or a write's past a cap. True when it claimed one, so the pass starts no other.
 */
async function startOne(tx: Tx, team: string, clock: Clock, service: Service, who: { personId: PersonId; name: string }, only: boolean, night: number | undefined, settled: boolean): Promise<boolean | "waiting"> {
  const person = who.personId;
  const now = clock.now();
  const t = await getTidy(tx, person);
  if (t.threadId !== undefined) return false;
  const nightly = night !== undefined && (t.nightMs === undefined || t.nightMs < night) && (settled || now >= night + TIDY_LATEST_MS);
  // A write's tidy comes at most once in TIDY_GAP_MS after the last one whose session started; a try that never
  // started delays nothing.
  const last = t.lastStartedMs;
  const asked = t.dueMs !== undefined && now >= t.dueMs + TIDY_DEBOUNCE_MS && (last === undefined || now >= last + TIDY_GAP_MS);
  if (!nightly && !asked) return false;
  const trigger: AutomationTrigger = nightly ? "schedule" : CAP_TRIGGER;
  const memory = await Memory.of(tx, team, clock);
  const before = await memory.snapshot(person);
  const chats: { title: string; text: string }[] = [];
  const readTo: Record<string, number> = {};
  for (const bot of await bots(tx)) {
    const read = await chatOf(tx, bot.r, person, only, t.watermarks[botKey(bot.r)] ?? 0);
    if (!read) continue;
    chats.push({ title: bot.title, text: read.text });
    readTo[botKey(bot.r)] = read.readTo;
  }
  // Quiet: nothing new from them, and no memory or the memory as the last tidy left it.
  if (nightly && !asked && chats.length === 0 && (Object.keys(before).length === 0 || t.seen === snapshotKey(before))) {
    t.nightMs = night;
    t.lastRun = outcome(night as number, "schedule", "skipped", [], QUIET);
    await putTidy(tx, person, t);
    return false;
  }
  const host = await hostOf(tx, service, person, only);
  if (!host) {
    // Tried again on the next pass; the Memory page says why meanwhile.
    t.lastRun = outcome(now, trigger, "failed", [], "No bot's machine can run it now: each is offline, too old or mid-turn.");
    await putTidy(tx, person, t);
    return "waiting";
  }
  if (nightly) t.nightMs = night;
  const set = await prompts(tx).current(host);
  const message = tidyPrompt(set.render(TIDY_PROMPT_ID, { person: who.name }), tidyMemory(before, memory.caps), chats);
  let profile = "legacy";
  try {
    await tx`savepoint tidy_profile`;
    profile = await pickProfile(tx, clock, host, "agents");
    await tx`release savepoint tidy_profile`;
  } catch {
    await tx`rollback to savepoint tidy_profile`;
  }
  const input: LaunchInput = {
    projectId: host.projectId,
    prompt: message,
    profile,
    // Its node asks for any tool not allowed, and refuses it.
    runtimeMode: "approval-required",
    title: "fleetd memory tidy",
    clientRequestId: `fleetd-memory-tidy:${team}:${person}:${nightly ? night : now}`,
  };
  // It runs on the person's own Claude choice, as their import does: never the team's lead login for their memory.
  const accounts = await nodeAccounts(tx, host.machineId);
  const account = launchAccount(await setup(tx), { person }, host.machineId, () => accounts);
  if (isRefusal(account)) {
    console.warn(`memory tidy of ${person}: not started: ${account.message}`);
    delete t.dueMs;
    t.lastRun = outcome(now, trigger, "failed", [], account.message);
    await putTidy(tx, person, t);
    return false;
  }
  const options: LaunchOptions = { ...launchOptions(), ...(account === undefined ? {} : { claudeAccount: account }) };
  const threadId = threadOf(host.machineId, input, options);
  delete t.dueMs;
  Object.assign(t, { host, threadId, startedMs: now, trigger, readTo, items: [], before, outside: false });
  t.lastRun = outcome(now, trigger, "running", []);
  await putTidy(tx, person, t);
  await markMemorySession(tx, clock, host, threadId);
  await addJob(tx, TIDY_LAUNCH, { team, person, host, threadId, input, options } satisfies Launch);
  return true;
}

/**
 * Ends `person`'s running tidy: its line in the host bot's chat when it changed anything, with the files before and
 * after for Undo all, and the chat it read marked read when it completed.
 */
async function finish(tx: Tx, team: string, clock: Clock, person: PersonId, completed: boolean, why?: string): Promise<void> {
  const t = await getTidy(tx, person);
  if (t.threadId === undefined) return;
  const items = t.items;
  const started = t.startedMs ?? clock.now();
  const trigger = t.trigger ?? "schedule";
  const after = await (await Memory.of(tx, team, clock)).snapshot(person);
  if (items.length > 0 && t.host) {
    // Their own bot's chat shows the line; else (a bot they share, one erased while it ran) only their Memory page does.
    const only = (await tx`select 1 from people where removed_ms is null`).length === 1;
    const own = (await projectExists(tx, t.host)) && (await ownBot(tx, person, t.host, only));
    const text = refreshedSummary(items);
    let id: string;
    if (own) {
      id = (await recordActivity(tx, clock, t.host, { kind: "memory_refreshed", label: text, text, memoryRefreshed: listed(items) })).message.messageId;
      delete t.line;
    } else {
      // An id from the chat's own sequence, with no chat row: it decodes as any message id, and no chat line gets it.
      const [next] = await tx<{ n: string }[]>`select fleetd_next('chat_messages') as n`;
      id = `m${next?.n}`;
      t.line = { messageId: id, projectRef: t.host, seq: 0, author: "system", text, createdAt: isoMs(clock.now()), state: "final", memoryRefreshed: listed(items) } as ChatMessage;
    }
    await putLineItems(tx, t.host, id, items);
    // Undo all restores the files exactly only when the tidy alone wrote them meanwhile; else it goes item by item.
    if (t.outside !== true) {
      const snapshot = { person, before: t.before ?? {}, after };
      await tx`update memory_refresh_lines set snapshot = ${JSON.stringify(snapshot)} where message_id = ${id}`;
    }
    t.messageId = id;
  }
  if (completed && t.readTo) for (const [k, seq] of Object.entries(t.readTo)) t.watermarks[k] = Math.max(t.watermarks[k] ?? 0, seq);
  t.seen = snapshotKey(after);
  t.lastRun = completed
    ? outcome(started, trigger, "done", items)
    : outcome(started, trigger, "failed", items, why ?? "It failed or ran past its hour, and was stopped; the next one reads the same chat again.");
  for (const k of ["host", "threadId", "startedMs", "trigger", "readTo", "before", "outside"] as const) delete t[k];
  t.items = [];
  await putTidy(tx, person, t);
}

/** `person`'s last tidy: its line for the top of their Memory page (a chat's, or the page's own), and how it went. */
export async function lastTidy(tx: Tx, person: PersonId, byId: (tx: Tx, id: string) => Promise<ChatMessage | undefined>): Promise<{ line?: ChatMessage; run?: MemoryRefreshRun }> {
  const [row] = await tx<Row[]>`
    select watermarks, night_ms, due_ms, host_machine, host_project, thread_id, started_ms, trigger, read_to, items, outside, before, seen, last_run, message_id, line
    from memory_tidies where person_id = ${person}`;
  const t = tidyOf(row);
  let line: ChatMessage | undefined;
  if (t.messageId !== undefined) line = t.line?.messageId === t.messageId ? t.line : await byId(tx, t.messageId);
  return { ...(line?.memoryRefreshed ? { line } : {}), ...(t.lastRun ? { run: t.lastRun } : {}) };
}

/** The line only `person`'s Memory page shows, by its id; undefined for any other. */
export async function pageLine(tx: Tx, id: string): Promise<{ person: PersonId; line: ChatMessage } | undefined> {
  const [row] = await tx<{ person_id: string; line: string }[]>`
    select person_id, line from memory_tidies where line is not null and line::jsonb ->> 'messageId' = ${id} limit 1`;
  const line = parseOr<ChatMessage | undefined>(row?.line ?? null, undefined);
  return row && line?.messageId === id ? { person: row.person_id, line } : undefined;
}

/** Keeps what Undo did to the page's line. */
export async function setPageLine(tx: Tx, person: PersonId, line: ChatMessage): Promise<void> {
  await tx`update memory_tidies set line = ${JSON.stringify(line)} where person_id = ${person}`;
}

/** The claimed tidy's launch, with no transaction held while the machine answers. */
async function launchClaimed({ service, team, clock }: Omit<JobRun, "tx">, job: Job): Promise<void> {
  const l = job.data as Launch;
  const ours = async (tx: Tx) => (await getTidy(tx, l.person)).threadId === l.threadId;
  if (!(await service.db.transaction(team, ours))) return;
  let threadId: string;
  try {
    threadId = (await launch(service, team, l.host.machineId, l.input, { ...l.options, usageTags: false })).threadId;
  } catch (error) {
    console.warn(`memory tidy of ${l.person}: not started: ${failure(error)}`);
    const why = `It didn't start: ${(error as Error).message}`;
    await service.db.transaction(team, async (tx) => {
      if (await ours(tx)) await finish(tx, team, clock, l.person, false, why);
    });
    return;
  }
  await service.db.transaction(team, async (tx) => {
    if (await ours(tx)) {
      // Taken once the session is known: a write while it launched is in it, not lost to Undo all. Not once the
      // session has changed anything itself: what it found is then what the claim took.
      const before = await (await Memory.of(tx, team, clock)).snapshot(l.person);
      await tx`update memory_tidies set thread_id = ${threadId}, last_started_ms = started_ms where person_id = ${l.person}`;
      await tx`update memory_tidies set before = ${JSON.stringify(before)}, outside = 0 where person_id = ${l.person} and items = '[]'`;
      return;
    }
    await addJob(tx, STOP, { thread: { machineId: l.host.machineId, threadId } });
  });
}

// ---- the pass ---------------------------------------------------------------------------------------------------------

/**
 * The refresh pass's tidy part: ends the tidies whose session ended or ran too long, then starts at most one person's
 * due tidy. Whether anything runs or waits, so the pass comes back in a minute.
 */
export async function tidyPass({ tx, team, clock, service }: JobRun, night: number | undefined): Promise<boolean> {
  const now = clock.now();
  let busy = false;
  await tx`select 1 from memory_tidies order by person_id for update`;
  for (const row of await tx<{ person_id: string; host_machine: string; thread_id: string; started_ms: string | null }[]>`
    select person_id, host_machine, thread_id, started_ms from memory_tidies where thread_id is not null and host_machine is not null`) {
    busy = true;
    const thread = { machineId: row.host_machine, threadId: row.thread_id };
    const startedMs = Number(row.started_ms ?? 0);
    let completed = await ended(tx, thread, startedMs);
    if (completed === undefined) {
      if (now - startedMs <= RUN_LIMIT_MS) continue;
      completed = false;
    }
    if (!completed) await addJob(tx, STOP, { thread });
    await finish(tx, team, clock, row.person_id, completed);
  }
  if ((await tx`select 1 from memory_tidies where due_ms is not null limit 1`).length > 0) busy = true;
  const people = await tx<{ personId: string; name: string }[]>`
    select person_id as "personId", name from people where removed_ms is null order by created_ms, person_id`;
  const settled = night === undefined ? false : await refreshesDone(tx, night);
  for (const p of people) {
    const started = await startOne(tx, team, clock, service, p, people.length === 1, night, settled);
    if (started === true) return true;
    if (started === "waiting") busy = true;
  }
  return busy || (night !== undefined && !settled);
}

export const TIDY_JOBS = {
  // One launch of a person's tidy at a time, on any instance.
  [TIDY_LAUNCH]: seeing(everyBot("a person's own memory is no bot's, and any of the bots they share it with may tidy it"), outsideJob((run, job) => launchClaimed(run, job), {
    key: (job) => {
      const { team, person } = job.data as Launch;
      return `memory-tidy:${team}:${person}`;
    },
  })),
};
