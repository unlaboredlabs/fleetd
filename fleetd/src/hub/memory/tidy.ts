// The tidy of a person's own memory: once a night per person, after the night's per-bot refreshes (refresh.ts), and
// soon after a write leaves their memory past a cap (index.ts asks, tidy_store `askTidy`). A fresh session reads their
// whole memory and, from each bot, what they said there since its last tidy (tidy_rules `tidyChatLine`), and may merge,
// correct, tighten and move detail into topics with `memory_read`, `remember` and `forget` on their memory alone
// (lead_calls/policy.ts holds a `memory_refresh` caller with a person to scope user). It runs on the machine of the bot
// they wrote in last, held like a refresh (allowed_only, the lead not mid-turn, RUN_LIMIT_MS), on their own Claude
// choice. Its changes are posted at its end as one "Memory refreshed: +a ~b −c" line in that bot's chat, with Undo;
// the line keeps their files as the tidy found and left them, so Undo all puts them back exactly (tools.ts).
import type { AutomationTrigger, ChatMessage, PersonId, ProjectRef } from "../../shared/contracts.ts";
import { CAP_ALLOWED_ONLY } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { ClaudeAccountStore, isRefusal, launchAccount } from "../claude_accounts/index.ts";
import { chat } from "../chat/index.ts";
import type { LaunchInput, LaunchOptions } from "../executor/sessions.ts";
import { pickProfile } from "../projects/picks.ts";
import { prompts } from "../prompts/store.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { getMemoryChange, putMemoryChange } from "./changes_store.ts";
import { activePeople, charCount, Memory } from "./index.ts";
import { ended, held, type Launcher, launchOptions, nightDue, nodeAccounts, outcome, refreshPorts, RUN_LIMIT_MS, schedule } from "./refresh.ts";
import { refreshedSummary } from "./refresh_rules.ts";
import { listed, putLineItems } from "./refresh_store.ts";
import {
  ownWords,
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
} from "./tidy_rules.ts";
import { botKey, getTidy, listActiveOrDueTidies, listTidies, putLineSnapshot, putTidy, reserveMessageId, type Tidy } from "./tidy_store.ts";

/** The chat rows of one bot a tidy looks at. */
const CHAT_ROWS = 2_000;
const QUIET = "Nothing new since the last tidy.";

type Bot = { r: ProjectRef; title: string };

const liveBots = (hub: Hub): Bot[] =>
  store(hub)
    .projectsList()
    .filter((p) => p.archivedAt === undefined)
    .map((p) => ({ r: { machineId: p.machineId, projectId: p.projectId }, title: p.title }));

const nameOf = (hub: Hub, person: PersonId) =>
  hub.db.all<{ name: string }>("SELECT name FROM people WHERE person_id = ?", [person])[0]?.name || "the person";

/**
 * Finishes the tidies whose session ended or ran too long, then starts at most one: a person's night once the night's
 * per-bot refreshes are done (or TIDY_LATEST_MS after its hour), or one a write past a cap asked for.
 */
export async function tick(hub: Hub, launcher: Launcher = refreshPorts(hub).launcher): Promise<void> {
  const now = hub.clock.now();
  const [tz, at] = schedule(hub);
  const night = nightDue(now, tz, at);
  // Outside the night window, avoid loading people, bots, and every tidy row when nothing is running or cap-due.
  const initialTidies = night === undefined ? listActiveOrDueTidies(hub.db) : listTidies(hub.db);
  if (night === undefined && initialTidies.size === 0) return;

  const people = activePeople(hub.db).map((p) => p.personId);
  let finishedAny = false;
  for (const person of people) {
    const t = initialTidies.get(person);
    if (!t || t.threadId === undefined || t.startedMs === undefined || t.host === undefined) continue;
    const thread = { machineId: t.host.machineId, threadId: t.threadId };
    let completed = ended(hub, thread, t.startedMs);
    if (completed === undefined) {
      if (now - t.startedMs <= RUN_LIMIT_MS) continue;
      completed = false;
    }
    if (!completed) {
      try {
        await launcher.stop(thread);
      } catch (error) {
        console.warn("memory tidy: session not stopped:", (error as Error).message);
      }
    }
    finish(hub, person, completed);
    finishedAny = true;
  }
  const tidies = finishedAny ? (night === undefined ? listActiveOrDueTidies(hub.db) : listTidies(hub.db)) : initialTidies;
  if (night === undefined && tidies.size === 0) return;

  const bots = liveBots(hub);
  let refreshesDone = false;
  if (night !== undefined) {
    if (now - night >= TIDY_LATEST_MS) {
      refreshesDone = true;
    } else {
      const done = new Set(
        hub.db
          .all<{ machine_id: string; project_id: string }>(
            "SELECT machine_id, project_id FROM memory_refreshes WHERE thread_id IS NULL AND night_ms IS NOT NULL AND night_ms >= ?",
            [night],
          )
          .map((row) => `${row.machine_id}\0${row.project_id}`),
      );
      refreshesDone = bots.every(({ r }) => done.has(`${r.machineId}\0${r.projectId}`));
    }
  }
  const only = people.length === 1;
  let cachedStats: Map<string, BotChatStats> | undefined;
  const stats = () => (cachedStats ??= loadChatStats(hub));
  for (const person of people) {
    const t = tidies.get(person) ?? { watermarks: {}, items: [] };
    if (t.threadId !== undefined) continue;
    if (refreshesDone && night !== undefined && (t.nightMs === undefined || t.nightMs < night)) {
      if (quiet(hub, person, t, bots, only)) {
        t.nightMs = night;
        t.lastRun = outcome(night, "schedule", "skipped", [], QUIET);
        putTidy(hub.db, person, t);
        continue;
      }
      if (await start(hub, launcher, person, t, bots, "schedule", night, only, stats)) return;
      continue;
    }
    if (t.dueMs !== undefined) {
      // Only a tidy that started counts: tries that couldn't (no machine up) don't push the next one out.
      const last = t.lastStartedMs;
      if (now < t.dueMs + TIDY_DEBOUNCE_MS || (last !== undefined && now < last + TIDY_GAP_MS)) continue;
      if (!Memory.of(hub).overCap(person)) {
        delete t.dueMs;
        putTidy(hub.db, person, t);
        continue;
      }
      if (await start(hub, launcher, person, t, bots, "cap", now, only, stats)) return;
    }
  }
}

/** Whether `person` said nothing in any bot since its last tidy, and their memory is empty or as the last tidy left it. */
function quiet(hub: Hub, person: PersonId, t: Tidy, bots: Bot[], only: boolean): boolean {
  const files = Memory.of(hub).snapshot(person);
  if (Object.keys(files).length > 0 && snapshotKey(files) !== t.seen) return false;
  const stmt = hub.db.conn.query<{ has: number }, [string, string, number, number, string, number]>(
    `SELECT EXISTS (
       SELECT 1 FROM (
         SELECT data FROM chat_messages
          WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND held = 0
            AND instr(data, '"human"') > 0 AND json_extract(data, '$.author') = 'human'
          ORDER BY seq DESC LIMIT ?4
       )
       WHERE json_extract(data, '$.person.personId') = ?5
          OR (?6 = 1 AND json_extract(data, '$.person') IS NULL)
     ) AS has`,
  );
  const onlyInt = only ? 1 : 0;
  for (const { r } of bots) {
    if (stmt.get(r.machineId, r.projectId, t.watermarks[botKey(r)] ?? 0, CHAT_ROWS, person, onlyInt)?.has) return false;
  }
  return true;
}

/**
 * What `person` said in bot `r` after `watermark`, as lines, oldest first, within TIDY_CHAT_CHARS (newest kept), and
 * the newest `seq` there is.
 */
function chatOf(hub: Hub, r: ProjectRef, person: PersonId, only: boolean, watermark: number): [string, number] {
  const rows = hub.db.all<{ seq: number; data: string }>(
    `SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND held = 0
     ORDER BY seq DESC LIMIT ?4`,
    [r.machineId, r.projectId, watermark, CHAT_ROWS],
  );
  const readTo = rows[0]?.seq ?? watermark;
  const messages: ChatMessage[] = [];
  for (const { data } of rows) {
    try {
      messages.push(JSON.parse(data) as ChatMessage);
    } catch {}
  }
  // The lead's words count only where nobody else wrote: its answers to another person aren't this person's.
  const solo = !messages.some((m) => m.author === "human" && !ownWords(m, person, only));
  const lines: string[] = [];
  let used = 0;
  let cut = 0;
  for (const m of messages) {
    const line = tidyChatLine(m, person, only, solo);
    if (line === undefined) continue;
    const size = charCount(line);
    if (used + size > TIDY_CHAT_CHARS) {
      cut += 1;
      continue;
    }
    used += size;
    lines.push(line);
  }
  if (!lines.length) return ["", readTo];
  lines.reverse();
  return [`${cut > 0 ? `(${cut} older messages left out.)\n` : ""}${lines.join("\n")}`, readTo];
}

type BotChatStats = {
  byPerson: Map<string, number>;
  noPersonSeq?: number;
  otherNullPid: boolean;
};

/** Single-pass summary of which people wrote in each bot (and their newest `seq`), shared across a `tick()`. */
function loadChatStats(hub: Hub): Map<string, BotChatStats> {
  const out = new Map<string, BotChatStats>();
  const rows = hub.db.all<{ machine_id: string; project_id: string; pid: string | null; no_person: number; seq: number }>(
    `SELECT machine_id, project_id,
            json_extract(data, '$.person.personId') AS pid,
            CASE WHEN json_extract(data, '$.person') IS NULL THEN 1 ELSE 0 END AS no_person,
            MAX(seq) AS seq
       FROM chat_messages
      WHERE held = 0 AND instr(data, '"human"') > 0 AND json_extract(data, '$.author') = 'human'
      GROUP BY machine_id, project_id, pid, no_person`,
  );
  for (const row of rows) {
    const key = botKey({ machineId: row.machine_id, projectId: row.project_id });
    let s = out.get(key);
    if (!s) {
      s = { byPerson: new Map(), otherNullPid: false };
      out.set(key, s);
    }
    if (row.pid !== null) {
      const prev = s.byPerson.get(row.pid);
      if (prev === undefined || row.seq > prev) s.byPerson.set(row.pid, row.seq);
    } else if (row.no_person === 1) {
      if (s.noPersonSeq === undefined || row.seq > s.noPersonSeq) s.noPersonSeq = row.seq;
    } else {
      s.otherNullPid = true;
    }
  }
  return out;
}

/** Whether `r` is `person`'s own bot: they wrote in it and nobody else did, so its chat may show their entries (D212). */
function ownBot(hub: Hub, person: PersonId, r: ProjectRef, only: boolean): boolean {
  const onlyInt = only ? 1 : 0;
  const wrote = hub.db.conn
    .query<{ yes: number }, [string, string, string, number]>(
      `SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 0
         AND instr(data, '"human"') > 0 AND json_extract(data, '$.author') = 'human'
         AND (json_extract(data, '$.person.personId') = ?3 OR (?4 = 1 AND json_extract(data, '$.person') IS NULL))) AS yes`,
    )
    .get(r.machineId, r.projectId, person, onlyInt);
  if (!wrote?.yes) return false;
  const other = hub.db.conn
    .query<{ yes: number }, [string, string, string, number]>(
      `SELECT EXISTS (SELECT 1 FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND held = 0
         AND instr(data, '"human"') > 0 AND json_extract(data, '$.author') = 'human'
         AND json_extract(data, '$.person.personId') IS NOT ?3 AND NOT (?4 = 1 AND json_extract(data, '$.person') IS NULL)) AS yes`,
    )
    .get(r.machineId, r.projectId, person, onlyInt);
  return !other?.yes;
}

/**
 * The bot whose machine runs `person`'s tidy: their own bot they wrote in last, else any bot they wrote in, last
 * first, else any bot, that can hold the session now. Only their own bot's chat gets the line (`finish`).
 */
function host(hub: Hub, person: PersonId, bots: Bot[], only: boolean, stats: ReadonlyMap<string, BotChatStats>): Bot | undefined {
  const ports = refreshPorts(hub);
  return bots
    .map((b) => {
      const s = stats.get(botKey(b.r));
      if (!s) return { b, rank: 0, seq: -1 };
      const s1 = s.byPerson.get(person);
      const s2 = only ? s.noPersonSeq : undefined;
      const lastSeq = s1 === undefined ? s2 : s2 === undefined ? s1 : Math.max(s1, s2);
      if (lastSeq === undefined) return { b, rank: 0, seq: -1 };
      const hasOther =
        s.otherNullPid ||
        s.byPerson.size > (s1 !== undefined ? 1 : 0) ||
        (!only && s.noPersonSeq !== undefined);
      return { b, rank: hasOther ? 1 : 2, seq: lastSeq };
    })
    .sort((x, y) => y.rank - x.rank || y.seq - x.seq)
    .map((x) => x.b)
    .find((b) => ports.can(b.r.machineId, CAP_ALLOWED_ONLY) && held(hub, b.r) === undefined);
}

/** Starts `person`'s tidy; whether it started (one that can't yet is tried on the next pass). */
async function start(
  hub: Hub,
  launcher: Launcher,
  person: PersonId,
  t: Tidy,
  bots: Bot[],
  trigger: AutomationTrigger,
  at: number,
  only: boolean,
  getStats: () => ReadonlyMap<string, BotChatStats>,
): Promise<boolean> {
  const now = hub.clock.now();
  const on = host(hub, person, bots, only, getStats());
  if (on === undefined) {
    // Tried again on the next pass; the Memory page says why meanwhile.
    t.lastRun = outcome(now, trigger, "failed", [], "No bot's machine can run it now: each is offline, runs an old fleetd or is busy with a turn.");
    putTidy(hub.db, person, t);
    return false;
  }
  const memory = Memory.of(hub);
  const shown = memory.snapshot(person);
  const readTo: Record<string, number> = {};
  const chats: { title: string; text: string }[] = [];
  for (const b of bots) {
    const [text, to] = chatOf(hub, b.r, person, only, t.watermarks[botKey(b.r)] ?? 0);
    readTo[botKey(b.r)] = to;
    chats.push({ title: b.title, text });
  }
  const name = nameOf(hub, person);
  const rules = prompts(hub.db).current().render(TIDY_PROMPT_ID, { person: name });
  let profile = "legacy";
  try {
    profile = pickProfile(hub, on.r, "agents");
  } catch {}
  const input: LaunchInput = {
    projectId: on.r.projectId,
    prompt: tidyPrompt(rules, tidyMemory(shown, memory.caps), chats),
    profile,
    runtimeMode: "approval-required",
    title: [...`fleetd memory tidy: ${name}`].slice(0, 80).join(""),
    clientRequestId: `fleetd-memory-tidy:${person}:${at}`,
  };
  if (trigger === "schedule") t.nightMs = at;
  delete t.dueMs;
  const failed = (why: string) => {
    t.lastRun = outcome(now, trigger, "failed", [], why);
    putTidy(hub.db, person, t);
    return true;
  };
  // It runs on the person's own Claude choice, as their import does.
  const account = launchAccount(new ClaudeAccountStore(hub.db).setup(), { person }, on.r.machineId, () => nodeAccounts(hub, on.r.machineId));
  if (isRefusal(account)) return failed(account.message);
  const options: LaunchOptions = { ...launchOptions(), ...(account === undefined ? {} : { claudeAccount: account }) };
  let threadId: string;
  try {
    threadId = await launcher.launch(on.r.machineId, input, options);
  } catch (error) {
    console.warn(`memory tidy of ${name}: not started:`, (error as Error).message);
    return failed(`It didn't start: ${(error as Error).message}`);
  }
  // Taken once the session is known, in the same step as its row: a write while it launched is in it, not lost to Undo.
  const before = memory.snapshot(person);
  Object.assign(t, { host: on.r, threadId, startedMs: now, lastStartedMs: now, trigger, readTo, items: [], before, outside: false });
  t.lastRun = outcome(now, trigger, "running", []);
  putTidy(hub.db, person, t);
  return true;
}

/** Ends `person`'s running tidy: its line when it changed anything, and the chat it read marked read when it completed. */
export function finish(hub: Hub, person: PersonId, completed: boolean): void {
  const t = getTidy(hub.db, person);
  if (t.threadId === undefined || t.host === undefined) return;
  const items = t.items;
  const started = t.startedMs ?? hub.clock.now();
  const trigger = t.trigger ?? "schedule";
  const after: Snapshot = Memory.of(hub).snapshot(person);
  if (items.length > 0) {
    // Store the tidy summary outside chat; emit transient status + Activity on their own bot when they have one.
    const only = activePeople(hub.db).length === 1;
    const own = store(hub).projectGet(t.host) !== undefined && ownBot(hub, person, t.host, only);
    const text = refreshedSummary(items);
    const id = reserveMessageId(hub.db);
    const now = hub.clock.now();
    const at = isoMs(now);
    const refreshed = listed(items);
    t.line = { messageId: id, projectRef: t.host, seq: 0, author: "system", text, createdAt: at, state: "final", memoryRefreshed: refreshed } as ChatMessage;
    putMemoryChange(hub.db, { messageId: id, projectRef: t.host, createdAt: at, text, memoryRefreshed: refreshed }, now, person);
    putLineItems(hub.db, t.host, id, items);
    // Undo all restores the files exactly only when the tidy alone wrote them meanwhile; else it goes item by item.
    if (t.outside !== true) putLineSnapshot(hub.db, id, { person, before: t.before ?? {}, after });
    if (own) chat(hub).activity(t.host, { kind: "memory_refreshed", label: text, memoryId: id });
    t.messageId = id;
  }
  if (completed && t.readTo !== undefined) {
    for (const [k, seq] of Object.entries(t.readTo)) t.watermarks[k] = Math.max(t.watermarks[k] ?? 0, seq);
  }
  t.seen = snapshotKey(after);
  t.lastRun = completed
    ? outcome(started, trigger, "done", items)
    : outcome(started, trigger, "failed", items, "It failed or ran past its hour, and was stopped; the next one reads the same chat again.");
  for (const k of ["host", "threadId", "startedMs", "trigger", "readTo", "before", "outside"] as const) delete t[k];
  t.items = [];
  putTidy(hub.db, person, t);
}

/** `person`'s last tidy's line, for the top of their Memory page: stored on tidy, memory_changes, or legacy chat. */
export function lastTidied(hub: Hub, person: PersonId, cached?: Tidy): ChatMessage | undefined {
  const t = cached ?? getTidy(hub.db, person);
  if (t.messageId === undefined) return undefined;
  if (t.line?.messageId === t.messageId) return t.line;
  const stored = getMemoryChange(hub.db, t.messageId)?.change;
  if (stored?.memoryRefreshed) {
    return {
      messageId: stored.messageId,
      projectRef: stored.projectRef,
      seq: 0,
      author: "system",
      text: stored.text,
      createdAt: stored.createdAt,
      state: "final",
      memoryRefreshed: stored.memoryRefreshed,
    } as ChatMessage;
  }
  return chat(hub).byId(t.messageId);
}

/** The line only `person`'s Memory page shows, by its id; undefined for any other. */
export function pageLine(hub: Hub, id: string): { person: PersonId; line: ChatMessage } | undefined {
  const person = hub.db.all<{ person_id: string }>("SELECT person_id FROM memory_tidies WHERE json_extract(line, '$.messageId') = ?", [id])[0]?.person_id;
  if (person === undefined) return undefined;
  const line = getTidy(hub.db, person).line;
  return line?.messageId === id ? { person, line } : undefined;
}

/** Keeps what Undo did to the page's line. */
export function setPageLine(hub: Hub, person: PersonId, line: ChatMessage): void {
  const t = getTidy(hub.db, person);
  t.line = line;
  putTidy(hub.db, person, t);
}
