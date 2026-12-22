// Agents' browser sessions (table `browser_sessions`, one row per session with it as JSON) and their recordings,
// under `<home>/browser/<sessionId>/` as the node uploaded them, already scrubbed.
// An hourly prune expires recordings past the retention (`browser_settings`): each one after its days, and a
// project's oldest while its recordings together are over its size.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserRetention, BrowserSession, BrowserSessionEventData, ProjectRef } from "../../shared/contracts.ts";
import {
  CAP_BROWSER_POLICY,
  CAP_SESSION_END,
  DEFAULT_MAX_GB_PER_PROJECT,
  DEFAULT_RETENTION_DAYS,
  RECORDING_FILES,
  type RecordingFileName,
} from "../../shared/screens_wire.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs } from "../auth/index.ts";
import { runnerOf, taskEnded, TURN_WAIT_MS } from "../machine_roles/places.ts";
import { isRecordingFile, isSessionId } from "./check.ts";
import { live, runsOn } from "./live.ts";
import { events } from "../store/events.ts";
import { link } from "../link/index.ts";

const DAY_MS = 86_400_000;
const GB = 2 ** 30;
const RETENTION_DAYS_KEY = "retention_days";
const MAX_GB_KEY = "max_gb_per_project";
/** What a lost recording's folder is renamed to on its way out: `.{id}.lost-<ms>`, beside the recordings. */
const ASIDE = ".lost-";
/** What a session the hub ended with its task says. */
export const OUTLIVED_NOTE = "its task ended with it still open, so the workspace ended it";
export const LEAD_ENDED_NOTE = "its lead session ended with it still open, so the workspace ended it";
/** What a session says that its machine no longer had open, its end never reported (`browser_gone`). */
export const GONE_NOTE = "its machine no longer had it open, likely because fleetd there restarted";
/** How long the hub keeps telling a node of a screen it ended. */
const TELL_MS = DAY_MS;
/** A session still live or uploading this long after it started is a partial upload its node never finished. */
export const STALE_MS = DAY_MS;

/** Where a session's recording lives on the hub. Only a session id names one: never a path of its own. */
export function dirOf(hub: Hub, sessionId: string): string {
  if (!isSessionId(sessionId)) throw new Error(`not a browser session id: ${JSON.stringify(sessionId)}`);
  return join(hub.config.home, "browser", sessionId);
}
export const filePath = (hub: Hub, sessionId: string, file: RecordingFileName) =>
  join(dirOf(hub, sessionId), RECORDING_FILES[file].name);

/** The bytes a stored file holds now. */
export function storedBytes(hub: Hub, sessionId: string, file: RecordingFileName): number {
  if (!isRecordingFile(file)) return 0;
  try {
    return statSync(filePath(hub, sessionId, file)).size;
  } catch {
    return 0;
  }
}

const parseMs = (text: string) => {
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
};

/** Moves a session's recording out of its place, to delete once the database is free again. */
export function setAside(hub: Hub, id: string): string | undefined {
  const from = dirOf(hub, id);
  const to = join(hub.config.home, "browser", `.${id}${ASIDE}${hub.clock.now()}`);
  try {
    renameSync(from, to);
    return to;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    console.warn(`lost recording of ${id} not moved aside; deleting it in place:`, e);
    rmSync(from, { recursive: true, force: true });
    return undefined;
  }
}

export const deleteAside = (aside: string) => rm(aside, { recursive: true, force: true });

/**
 * Removes the recording folders no session keeps: those set aside that a stopped hub never deleted, and the folder of
 * a session that ended lost, which a late upload piece can make again. Returns how many it removed.
 */
export function sweepLost(hub: Hub): number {
  const root = join(hub.config.home, "browser");
  if (!existsSync(root)) return 0;
  const lost = new Set(hub.db.all<{ session_id: string }>("SELECT session_id FROM browser_sessions WHERE state = 'lost'").map((row) => row.session_id));
  const gone: string[] = [];
  for (const name of readdirSync(root)) {
    if (name.startsWith(".") && name.includes(ASIDE)) {
      gone.push(join(root, name));
      continue;
    }
    // Anything else there is no session's: left alone.
    if (!isSessionId(name) || !lost.has(name)) continue;
    const aside = hub.db.transaction((c) => (getOn(c, name)?.state === "lost" ? setAside(hub, name) : undefined));
    if (aside) gone.push(aside);
  }
  for (const path of gone) rmSync(path, { recursive: true, force: true });
  return gone.length;
}

function settingOn(c: Database, key: string, fallback: number): number {
  return c.query<{ value: number }, [string]>("SELECT value FROM browser_settings WHERE key = ?").get(key)?.value ?? fallback;
}

export function retentionOn(c: Database): BrowserRetention {
  return {
    retentionDays: settingOn(c, RETENTION_DAYS_KEY, DEFAULT_RETENTION_DAYS),
    maxGbPerProject: settingOn(c, MAX_GB_KEY, DEFAULT_MAX_GB_PER_PROJECT),
  };
}

export function setRetention(c: Database, r: BrowserRetention): void {
  for (const [key, value] of [
    [RETENTION_DAYS_KEY, r.retentionDays],
    [MAX_GB_KEY, r.maxGbPerProject],
  ] as const) {
    c.query(
      `INSERT INTO browser_settings (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value);
  }
}

export function getOn(c: Database, id: string): BrowserSession | undefined {
  const row = c.query<{ data: string }, [string]>("SELECT data FROM browser_sessions WHERE session_id = ?").get(id);
  return row ? (JSON.parse(row.data) as BrowserSession) : undefined;
}

export const get = (hub: Hub, id: string) => getOn(hub.db.conn, id);

/**
 * Writes a session, unless its row is already final: nothing replaces an expired one, and only its expiry replaces a
 * recorded one. The check is the write's own, so a report that read the row before another made it final can't undo
 * it. Whether it wrote.
 */
export function putOn(c: Database, s: BrowserSession, startedMs: number): boolean {
  const bytes = (s.files ?? []).reduce((n, f) => n + f.bytes, 0);
  return (
    c
      .query(
        `INSERT INTO browser_sessions (session_id, machine_id, project_id, started_ms, state, bytes, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (session_id) DO UPDATE SET state = excluded.state, bytes = excluded.bytes, data = excluded.data
         WHERE browser_sessions.state NOT IN ('recorded', 'expired')
           OR (browser_sessions.state = 'recorded' AND excluded.state = 'expired')`,
      )
      .run(s.sessionId, s.projectRef.machineId, s.projectRef.projectId, startedMs, s.state, bytes, stringify(s)).changes > 0
  );
}

/**
 * Marks a screen that ended before the person took it over as asked again (`endedAsking.askedAgain`), once: true when
 * this call marked it. In place, as its recording may have come since and a recorded row takes no other write.
 * `askedAgain` undefined takes the mark off again (its agent couldn't be told).
 */
export function markAskedAgain(c: Database, id: string, askedAgain: string | undefined): boolean {
  const q =
    askedAgain === undefined
      ? c.query("UPDATE browser_sessions SET data = json_remove(data, '$.endedAsking.askedAgain') WHERE session_id = ?1")
      : c.query(
          `UPDATE browser_sessions SET data = json_set(data, '$.endedAsking.askedAgain', ?2)
           WHERE session_id = ?1 AND json_extract(data, '$.endedAsking') IS NOT NULL AND json_extract(data, '$.endedAsking.askedAgain') IS NULL`,
        );
  return (askedAgain === undefined ? q.run(id) : q.run(id, askedAgain)).changes > 0;
}

/** A session as the Rust hub writes it: absent fields left out, none written as null. */
export const stringify = (s: BrowserSession) => JSON.stringify(s, (_, v) => (v === null ? undefined : v));

/** Writes a stored session back after a change, and tells the app; nothing when it became final meanwhile. */
export function save(hub: Hub, s: BrowserSession): void {
  const startedMs = parseMs(s.startedAt) ?? 0;
  if (hub.db.transaction((c) => putOn(c, s, startedMs))) announce(hub, s);
}

/**
 * Writes a session whose agent just asked for a person (`request_takeover`), and tells the app with a loud event: the
 * desktop's notification and the person's phone's push, which opens its live view.
 */
export function saveAsking(hub: Hub, s: BrowserSession): void {
  const startedMs = parseMs(s.startedAt) ?? 0;
  if (hub.db.transaction((c) => putOn(c, s, startedMs))) {
    announceAs(hub, s, `Needs you on its screen: ${s.takeoverReason ?? ""}`, "loud");
  }
}

const rows = (c: Database, sql: string, ...params: (string | number)[]): BrowserSession[] =>
  c
    .query<{ data: string }, (string | number)[]>(sql)
    .all(...params)
    .map((r) => JSON.parse(r.data) as BrowserSession);

/** A project's live sessions whose agent asked for a person and has no one yet. */
export const waiting = (hub: Hub, r: ProjectRef) =>
  rows(
    hub.db.conn,
    "SELECT data FROM browser_sessions WHERE machine_id = ?1 AND project_id = ?2 AND state = 'live'",
    r.machineId,
    r.projectId,
  ).filter((s) => s.takeoverReason !== undefined);

/** A project's sessions, newest first. */
export const list = (hub: Hub, r: ProjectRef, limit: number, waitingFirst = false) =>
  rows(
    hub.db.conn,
    waitingFirst
      ? `WITH asking AS (
           SELECT session_id, data FROM browser_sessions WHERE machine_id = ?1 AND project_id = ?2 AND state = 'live'
             AND json_extract(data, '$.takeoverReason') IS NOT NULL AND json_extract(data, '$.control') NOT IN ('human', 'handing_back')
           ORDER BY started_ms DESC LIMIT ?3
         ), recent AS (
           SELECT data FROM browser_sessions WHERE machine_id = ?1 AND project_id = ?2
             AND session_id NOT IN (SELECT session_id FROM asking) ORDER BY started_ms DESC LIMIT ?3
         )
         SELECT data FROM asking UNION ALL SELECT data FROM recent LIMIT ?3`
      : "SELECT data FROM browser_sessions WHERE machine_id = ?1 AND project_id = ?2 ORDER BY started_ms DESC LIMIT ?3",
    r.machineId,
    r.projectId,
    limit,
  );

/** Every live screen. */
export const liveSessions = (hub: Hub) => rows(hub.db.conn, "SELECT data FROM browser_sessions WHERE state = 'live'");

/**
 * When a live session of task `taskId` ends because its task finished (`endOutlived`): its task done or failed, the
 * wait after; undefined while the task works (or is woken again) and for one the hub doesn't know.
 */
export function closesAtOn(c: Database, taskId: string): number | undefined {
  const t = c.query<{ state: string; ended_at: string | null }, [number]>("SELECT state, ended_at FROM tasks WHERE n = ?").get(Number(taskId.slice(1)));
  if (t === null || (t.state !== "done" && t.state !== "failed") || !t.ended_at) return undefined;
  const ended = Date.parse(t.ended_at);
  return Number.isNaN(ended) ? undefined : ended + TURN_WAIT_MS;
}

/**
 * Until when a live session of a done task stays open for the person who took it over, past the wait after its task
 * (`closesAtOn`): a screen's idle limit from their last input there (`lastInput`), else from its agent's ask. Undefined:
 * nothing holds it. One its agent still waits on needs no more: it asked before its task ended, so the wait after the
 * task outlasts an idle limit from the ask. A cancelled or failed task's screen is never held: its agent wouldn't hear
 * of a hand back.
 */
export function heldUntil(c: Database, s: BrowserSession, lastInput: number | undefined): number | undefined {
  if (s.taskId === undefined || s.control === "agent") return undefined;
  const task = c.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE n = ?").get(Number(s.taskId.slice(1)));
  if (task?.state !== "done") return undefined;
  const from = lastInput ?? (s.asked === undefined ? undefined : parseMs(s.asked.at));
  return from === undefined ? undefined : from + TURN_WAIT_MS;
}

/**
 * A live session's `endedAsking` as it ends at `now`: set while its agent still asked a person to take it over and
 * nobody had, for its card to say it ended before they did and offer to ask again.
 */
export const endedAskingOf = (s: BrowserSession, now: number): Pick<BrowserSession, "endedAsking"> =>
  s.state === "live" && s.control === "agent" && s.takeoverReason !== undefined ? { endedAsking: { at: isoMs(now) } } : {};

const previousLeadBrowser = `json_extract(b.data, '$.taskId') IS NULL
  AND json_extract(b.data, '$.openedBy') IS NULL AND coalesce(json_extract(b.data, '$.kind'), 'browser') = 'browser'
  AND json_extract(b.data, '$.control') != 'human'
  AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.machine_id = b.machine_id AND l.project_id = b.project_id
    AND l.thread_id = json_extract(b.data, '$.threadId') AND l.switch_due < 3)`;

function endScreen(hub: Hub, session: BrowserSession, now: number): boolean {
  if (session.taskId === undefined && live(hub).awaiting(session.sessionId)) return false;
  const { takeoverReason: _, ...rest } = session;
  if (session.taskId === undefined) rest.machineId = runsOn(hub, session);
  const note = session.taskId === undefined ? LEAD_ENDED_NOTE : OUTLIVED_NOTE;
  save(hub, { ...rest, state: "lost", endedAt: isoMs(now), note, ...endedAskingOf(session, now) });
  return true;
}

export function endPreviousLeadBrowser(hub: Hub, project: ProjectRef, thread: string): string | undefined {
  const [session] = rows(
    hub.db.conn,
    `SELECT data FROM browser_sessions b WHERE b.machine_id = ?1 AND b.project_id = ?2 AND b.state = 'live'
       AND json_extract(b.data, '$.threadId') != ?3 AND ${previousLeadBrowser} ORDER BY started_ms DESC LIMIT 1`,
    project.machineId,
    project.projectId,
    thread,
  );
  return session && endScreen(hub, session, hub.clock.now()) ? session.sessionId : undefined;
}

/**
 * Ends live browsers whose lead is gone and sessions whose task ended (cancelled, or done or failed past a screen's
 * idle limit) that no person holds open: lost on the hub, for `tellNodes` to have its node close it.
 * Returns how many it ended.
 */
export function endOutlived(hub: Hub, lastInput: (sessionId: string) => number | undefined = () => undefined): number {
  const now = hub.clock.now();
  const sessions = rows(
    hub.db.conn,
    `SELECT data FROM browser_sessions b WHERE b.state = 'live'
       AND (${taskEnded("json_extract(b.data, '$.taskId')", now)} OR (${previousLeadBrowser}))`,
  );
  let ended = 0;
  for (const s of sessions) {
    const held = heldUntil(hub.db.conn, s, lastInput(s.sessionId));
    if (held !== undefined && held > now) continue;
    if (endScreen(hub, s, now)) ended += 1;
  }
  return ended;
}

/** Each session told of, by id: the link of its node's it went out on. */
export type Told = Map<string, number>;

/**
 * Tells the agent's node of each session `endOutlived` ended, to close it and kill its processes: once per link, so
 * a node that was offline then, or reconnected since, hears of it when it links. Returns how many it told.
 */
export function tellNodes(hub: Hub, told: Told): number {
  const now = hub.clock.now();
  const sessions = rows(
    hub.db.conn,
    `SELECT data FROM browser_sessions WHERE state = 'lost' AND json_extract(data, '$.note') IN (?1, ?2)
       AND json_extract(data, '$.endedAt') >= ?3`,
    OUTLIVED_NOTE,
    LEAD_ENDED_NOTE,
    isoMs(now - TELL_MS),
  );
  for (const id of told.keys()) if (!sessions.some((s) => s.sessionId === id)) told.delete(id);
  const nodes = link(hub);
  let sent = 0;
  for (const s of sessions) {
    const machine = s.machineId ?? s.projectRef.machineId;
    const linkId = nodes.linkId(machine);
    if (linkId === undefined || told.get(s.sessionId) === linkId || !nodes.can(machine, CAP_SESSION_END)) continue;
    const hosted = s.taskId === undefined ? hub.db.conn.query<{ place_id: string }, [string, string]>(
      "SELECT place_id FROM session_places WHERE session_id = ? AND runner_id = ? AND hosted = 1 ORDER BY started_ms DESC LIMIT 1",
    ).get(s.sessionId, machine) : undefined;
    if (nodes.send(machine, { t: "session_end", threadId: hosted?.place_id ?? s.threadId, sessionId: s.sessionId })) {
      told.set(s.sessionId, linkId);
      sent += 1;
    }
  }
  return sent;
}

/** A runner may have filled or ended a browser while its agent's machine was offline. Send just the relays
 * still open (as in placeByRelay), so even an end whose recording was pruned reaches the agent. */
export function relinkBrowserPolicies(hub: Hub, origin: string): void {
  const nodes = link(hub);
  if (!nodes.can(origin, CAP_BROWSER_POLICY)) return;
  const active = hub.db.all<{ sessionId: string; sealed: number | null }>(
    `SELECT p.session_id AS sessionId, json_extract(b.data, '$.credentialsFilled') > 0 AS sealed
       FROM session_places p LEFT JOIN browser_sessions b ON b.session_id = p.session_id
      WHERE p.origin_machine = ? AND p.hosted = 1 AND p.relay_hash IS NOT NULL AND p.ended_ms IS NULL
        AND (b.state IS NULL OR b.state = 'live')`,
    [origin],
  );
  nodes.send(origin, { t: "browser_policy", active });
}

/** `browser.session`, which tells the app to read the session again. */
export function announce(hub: Hub, s: BrowserSession): void {
  // The agent's CLI runs on its own machine even when a runner fills or idles out its browser.
  const origin = s.projectRef.machineId;
  if (s.kind === "browser" && (s.state !== "live" || s.credentialsFilled) && link(hub).can(origin, CAP_BROWSER_POLICY) && runnerOf(hub.db.conn, s.sessionId)) {
    link(hub).send(origin, { t: "browser_policy", threadId: s.threadId, sessionId: s.sessionId, state: s.state === "live" ? "sealed" : "closed" });
  }
  announceAs(hub, s, `screen of ${s.taskId ?? "the lead"}: ${s.state}`, undefined);
}

function announceAs(hub: Hub, s: BrowserSession, summary: string, attention: "loud" | undefined): void {
  const data: BrowserSessionEventData = {
    projectRef: s.projectRef,
    sessionId: s.sessionId,
    state: s.state,
    control: s.control,
    ...(s.taskId === undefined ? {} : { taskId: s.taskId }),
  };
  events(hub).append({
    at: isoMs(hub.clock.now()),
    type: "browser.session",
    machineId: s.projectRef.machineId,
    projectId: s.projectRef.projectId,
    threadId: s.threadId,
    summary,
    data,
    ...(attention ? { attention } : {}),
  });
}

/** Deletes a session's recording and marks it expired; its row stays, so the app can say it was there. */
function expire(hub: Hub, s: BrowserSession, startedMs: number): void {
  try {
    rmSync(dirOf(hub, s.sessionId), { recursive: true, force: true });
  } catch (e) {
    console.warn(`browser recording of ${s.sessionId} not deleted:`, e);
    return;
  }
  const { note: _, ...rest } = s;
  const next: BrowserSession = { ...rest, state: "expired", files: [] };
  if (hub.db.transaction((c) => putOn(c, next, startedMs))) announce(hub, next);
}

/** The bytes a session holds on the hub's disk now, whatever its row says. */
const onDisk = (hub: Hub, id: string) =>
  (Object.keys(RECORDING_FILES) as RecordingFileName[]).reduce((n, f) => n + storedBytes(hub, id, f), 0);

/**
 * The recordings past the retention, oldest first: those older than its days, then each project's oldest while its
 * recordings together are over its size. A partial upload counts toward the size by what it holds on disk; once it is
 * stale it goes as a recording does, before that never. Returns how many it expired.
 */
export function prune(hub: Hub): number {
  const now = hub.clock.now();
  const retention = retentionOn(hub.db.conn);
  const found = hub.db.all<{ machine_id: string; project_id: string; started_ms: number; bytes: number; session_id: string; state: string }>(
    `SELECT machine_id, project_id, started_ms, bytes, session_id, state FROM browser_sessions
     WHERE state IN ('recorded', 'uploading', 'live') ORDER BY started_ms ASC`,
  );
  const cutoff = now - retention.retentionDays * DAY_MS;
  const maxBytes = retention.maxGbPerProject * GB;
  const totals = new Map<string, number>();
  const sessions = found.map((row) => {
    const partial = row.state !== "recorded";
    const bytes = partial ? onDisk(hub, row.session_id) : row.bytes;
    const project = `${row.machine_id}\u0000${row.project_id}`;
    totals.set(project, (totals.get(project) ?? 0) + bytes);
    return { project, startedMs: row.started_ms, bytes, partial, sessionId: row.session_id };
  });
  let expired = 0;
  for (const s of sessions) {
    // An upload still going is never cut short.
    if (s.partial && s.startedMs >= now - STALE_MS) continue;
    const total = totals.get(s.project) ?? 0;
    if (s.startedMs >= cutoff && total <= maxBytes) continue;
    totals.set(s.project, total - s.bytes);
    const session = get(hub, s.sessionId);
    if (!session) continue;
    expire(hub, session, s.startedMs);
    expired += 1;
  }
  return expired;
}
