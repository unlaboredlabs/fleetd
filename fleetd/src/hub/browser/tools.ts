// browser_sessions, browser_recording_get, browser_control, browser_ask_again, browser_download_send,
// browser_retention_set and screens_count: the app's Sessions view, its replay, its takeover (and asking its agent
// again for one that ended first) and a download put in the chat.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { BrowserControl, BrowserControlTo, BrowserSession } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_BROWSER_RTC } from "../../shared/node_link.ts";
import { CAP_BROWSER, RECORDING_FILES, RECORDING_PART_BYTES, type RecordingFileName } from "../../shared/screens_wire.ts";
import type { Hub } from "../api/hub.ts";
import { isHuman, requireRole } from "../api/grants.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allows, isoMs } from "../auth/index.ts";
import { runnerOf } from "../machine_roles/places.ts";
import { waitsOf } from "../machine_roles/screens.ts";
import { live, runsOn } from "./live.ts";
import { state } from "../chat/flow.ts";
import { link } from "../link/index.ts";
import { writeQueue } from "../queue/index.ts";
import { steerTasks } from "../steer/index.ts";
import { store } from "../store/hub_store.ts";
import { TaskRecords } from "../tasks/records.ts";
import { announce, closesAtOn, get, heldUntil, list, liveSessions, filePath, markAskedAgain, retentionOn, save, setRetention } from "./store.ts";
import { browserDownloadSend } from "./downloads.ts";
import { adminEverywhereFix, allowsEverywhere, unknownMachine, unknownProject } from "../api/refusals.ts";
export { adminEverywhereFix, allowsEverywhere, unknownMachine, unknownProject };

/** How long browser_control waits for the node to say it acted. */
const CONTROL_WAIT = 5_000;

export function register(tools: Registry): void {
  tools.add("browser_sessions", browserSessions);
  tools.add("browser_recording_get", browserRecordingGet);
  tools.add("browser_control", browserControl);
  tools.add("browser_ask_again", browserAskAgain);
  tools.add("browser_download_send", browserDownloadSend);
  tools.add("browser_retention_set", browserRetentionSet);
  tools.add("screens_count", screensCount);
}

/** "human:<device>", as the action log names a person's step. */
export const person = (caller: Caller) => `human:${caller.name}`;

const notFound = (id: string) =>
  new ToolError("not_found", `No screen ${id}.`, "Call browser_sessions for the bot's screens.");

async function browserControl(hub: Hub, caller: Caller, input: { sessionId: string; control: BrowserControlTo }) {
  const id = input.sessionId;
  let session: BrowserSession | undefined = personsScreen(hub, caller, id, "takes a browser over or hands it back");
  if (session.state !== "live") throw notLive(session);
  if (session.openedBy !== undefined && input.control === "agent") {
    throw new ToolError(
      "invalid",
      `Screen ${id} is a person's own: it has no agent to hand it to.`,
      "End it with screen_end when you're done.",
    );
  }
  const next: BrowserControl =
    input.control === "human" ? "human" : session.control === "human" ? "handing_back" : session.control;
  if (next !== session.control) {
    await changeControl(hub, session, runsOn(hub, session), input.control, next, person(caller));
    session = get(hub, id);
    if (!session) throw notFound(id);
    if (next === "handing_back") void tellHandedBack(hub, session, person(caller));
  }
  return {
    // As browser_sessions reads it (its `rtc` too): the app writes it over its list, and keeps its peer with it.
    session: asRead(hub, session),
    next:
      next === "human"
        ? "You have control: send browser_input; hand it back with control agent."
        : "The agent is told now and drives again from its next command; it sees the page as you left it.",
  };
}

/** A Take over or hand back of a screen that ended: plainly, the words a person reads in the app. */
const notLive = (s: BrowserSession) =>
  s.endedAsking !== undefined
    ? new ToolError("invalid", ENDED_ASKING, s.endedAsking.askedAgain === undefined ? "Ask its agent again with browser_ask_again." : undefined)
    : new ToolError("invalid", "This screen has ended.", "Watch its recording instead.");

export const ENDED_ASKING = "This browser session ended before you took over.";

/** A person's device with operate on screen `id`'s machine: the session, else what refuses it. */
function personsScreen(hub: Hub, caller: Caller, id: string, what: string): BrowserSession {
  const session = get(hub, id);
  if (!session) throw notFound(id);
  const machine = session.projectRef.machineId;
  if (!allows(caller, "read", machine)) throw notFound(id);
  if (!isHuman(caller)) throw new ToolError("forbidden", `Only a person's device ${what}.`, "Use the fleetd app, on a computer or a phone.");
  requireRole(caller, "operate", machine);
  return session;
}

/** The machine where a lead browser session's thread currently runs (resolves moved leads via `leads.thread_machine`). */
function leadThreadMachine(hub: Hub, s: BrowserSession): string {
  const byThread = hub.db.conn
    .query<{ m: string }, [string, string, string]>(
      "SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ? AND thread_id = ? LIMIT 1",
    )
    .get(s.projectRef.machineId, s.projectRef.projectId, s.threadId);
  if (byThread) return byThread.m;
  const byBot = hub.db.conn
    .query<{ m: string }, [string, string]>(
      "SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ? LIMIT 1",
    )
    .get(s.projectRef.machineId, s.projectRef.projectId);
  if (byBot) return byBot.m;
  const stored = hub.db.conn
    .query<{ machine_id: string }, [string]>("SELECT machine_id FROM threads WHERE thread_id = ? LIMIT 1")
    .get(s.threadId);
  return stored?.machine_id ?? s.projectRef.machineId;
}

/** What a screen's agent is told when a person asks it again for a screen that ended before they took it over. */
export const askAgainLine = (s: BrowserSession) =>
  `Your browser session ${s.sessionId} ended before the person took it over${s.asked ? ` (you asked: ${s.asked.reason})` : ""}. ` +
  "They ask you to try again: open a new one with session_start, get back to the same page, and call request_takeover there.";

/**
 * A person's Ask again on a screen that ended while its agent asked them to take it over (`endedAsking`): its agent is
 * told to open a new screen, get back to that page and ask again, as a hand back tells it (`tellHandedBack`); once
 * per screen. A task that failed or was cancelled isn't started again for it: refused.
 */
async function browserAskAgain(hub: Hub, caller: Caller, input: { sessionId: string }) {
  const id = input.sessionId;
  const session = personsScreen(hub, caller, id, "asks an agent again for a screen");
  const ended = session.endedAsking;
  if (session.state === "live" || ended === undefined) {
    throw new ToolError("invalid", "This screen didn't end while it waited for you: there is nothing to ask again.", "Read it again with browser_sessions.");
  }
  if (ended.askedAgain !== undefined) {
    return { session: asRead(hub, session), next: "Its agent was asked already: its new screen asks you here when it is ready." };
  }
  if (session.taskId !== undefined) {
    const state = TaskRecords.get(hub.db.conn, session.taskId)?.task.state;
    if (state !== "running" && state !== "idle" && state !== "done") {
      throw new ToolError(
        "invalid",
        `Its agent ${state === "cancelled" ? "was stopped" : "has stopped working"}, so it can't open a new one.`,
        "Ask the bot's lead in the chat to start the work again.",
      );
    }
  }
  // Marked first, so two presses at once tell its agent once; the mark comes off if it can't be told.
  if (!markAskedAgain(hub.db.conn, id, isoMs(hub.clock.now()))) {
    return { session: asRead(hub, get(hub, id) ?? session), next: "Its agent was asked already: its new screen asks you here when it is ready." };
  }
  const line = askAgainLine(session);
  try {
    if (session.taskId !== undefined) {
      await steerTasks(hub).message({ projectRef: session.projectRef, by: person(caller) }, session.taskId, line);
    } else {
      const thread = { machineId: leadThreadMachine(hub, session), threadId: session.threadId };
      await writeQueue(hub).send(thread, line, `askagain:${session.sessionId}:${crypto.randomUUID()}`, undefined, { mode: "boundary" });
    }
  } catch (e) {
    markAskedAgain(hub.db.conn, id, undefined);
    throw e;
  }
  const now = get(hub, id) ?? session;
  announce(hub, now);
  return { session: asRead(hub, now), next: "Its agent is told now: its new screen asks you here when it is ready." };
}

/** What a session's agent is told when the person hands its screen back. */
export const handedBackLine = (id: string) =>
  `The person handed screen ${id} back to you: carry on with it now. Your next command there sees it as they left it.`;

/**
 * Tells the agent of `session` at once that the person handed its screen back, rather than leaving the screen handed
 * back until the agent happens to send its next command: a running task at its next tool boundary, a task that ended
 * its turn waiting (on the person, a Monitor) continued with it, a lead straight in its thread as a steer is.
 */
export const tellHandedBack = (hub: Hub, session: BrowserSession, by: string): Promise<void> => tellAgent(hub, session, by, "handback", handedBackLine(session.sessionId));

async function tellAgent(hub: Hub, session: BrowserSession, by: string, why: string, line: string): Promise<void> {
  try {
    if (session.taskId !== undefined) {
      // A failed or cancelled task isn't started again for it.
      const state = TaskRecords.get(hub.db.conn, session.taskId)?.task.state;
      if (state !== "running" && state !== "idle" && state !== "done") return;
      await steerTasks(hub).message({ projectRef: session.projectRef, by }, session.taskId, line);
    } else if (session.openedBy === undefined) {
      const thread = { machineId: leadThreadMachine(hub, session), threadId: session.threadId };
      await writeQueue(hub).send(thread, line, `${why}:${session.sessionId}:${crypto.randomUUID()}`, undefined, { mode: "boundary" });
    }
  } catch (e) {
    console.warn(`screen ${session.sessionId}: ${why}, its agent not told: ${(e as Error).message}`);
  }
}

/** What a session's agent is told when the person won't take its screen over. */
export const declinedLine = (id: string) =>
  `The person dismissed your request to take over screen ${id}: they won't do it now. Go on without it if you can, or say what is left undone.`;

/** A person dismisses the request to take screen `id` over: it stays its agent's, asks no more, and the agent is told. */
export function dismissTakeover(hub: Hub, caller: Caller, id: string): void {
  const session = personsScreen(hub, caller, id, "dismisses a request to take over");
  if (session.state !== "live" || session.control !== "agent" || session.takeoverReason === undefined) return;
  const { takeoverReason: _, ...rest } = session;
  save(hub, rest);
  state(hub, session.projectRef);
  void tellAgent(hub, session, person(caller), "declined", declinedLine(id));
}

/**
 * Sends a change of who drives `session` to `machine`, the one it runs on, and waits for its node to report it done:
 * `next`, the control it becomes. Nothing changes on the hub until the node reports.
 */
export async function changeControl(
  hub: Hub,
  session: BrowserSession,
  machine: string,
  control: BrowserControlTo,
  next: BrowserControl,
  by: string,
): Promise<void> {
  const id = session.sessionId;
  const nodes = link(hub);
  if (!nodes.can(machine, CAP_BROWSER)) {
    throw new ToolError(
      "machine_offline",
      `${machine}'s node isn't connected, or is too old for takeover.`,
      "Try again once the machine is online on the current fleetd.",
    );
  }
  // The node says who drives once it acted; the session changes only then.
  let stop: () => void = () => {};
  const confirmed = new Promise<"done" | "ended" | "timeout">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), CONTROL_WAIT);
    stop = live(hub).awaitControl(id, (reported, ended) => {
      // The agent may have taken it back already.
      const done = next === "human" ? reported === "human" : reported !== "human";
      if (done || ended) {
        clearTimeout(timer);
        resolve(ended ? "ended" : "done");
      }
    });
  });
  try {
    if (!nodes.send(machine, { t: "browser_control", sessionId: id, control, by })) {
      throw new ToolError("machine_offline", `${machine} isn't connected to the workspace.`);
    }
    const outcome = await confirmed;
    if (outcome === "ended") throw notLive(get(hub, id) ?? session);
    if (outcome === "timeout") {
      throw new ToolError(
        "failed",
        `${machine} didn't answer in time, so nothing changed.`,
        "Try again in a moment.",
      );
    }
  } finally {
    stop();
  }
}

/**
 * A session as browser_sessions answers it: where it runs, and, live, what its agent did last there, whether its
 * machine answers an app's peer (`rtc`), and when it closes once its task finished (`closesAt`). Any answer that hands an app a session row it shows gives it this, or the
 * app's view drops its peer for relayed frames until its next read.
 */
export function asRead(hub: Hub, s: BrowserSession): BrowserSession {
  s.machineId = runnerOf(hub.db.conn, s.sessionId) ?? s.projectRef.machineId;
  if (s.state === "live") {
    const step = live(hub).step(s.sessionId);
    if (step) s.step = step;
    // An app offers a peer only to a node that answers one: none builds one, nor asks STUN, for nothing.
    if (link(hub).can(s.machineId, CAP_BROWSER_RTC)) s.rtc = true;
    // Its task finished: when the hub ends it, which the apps say rather than call it live; later while a person who
    // took it over still works in it (`endOutlived`).
    const closes = s.taskId === undefined ? undefined : closesAtOn(hub.db.conn, s.taskId);
    const held = closes === undefined ? undefined : heldUntil(hub.db.conn, s, live(hub).lastInput(s.sessionId));
    if (closes !== undefined) s.closesAt = isoMs(Math.max(closes, held ?? 0));
  }
  return s;
}

async function browserSessions(hub: Hub, caller: Caller, input: { projectRef: { machineId: string; projectId: string }; sessionId?: string; limit?: number }) {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const project = store(hub).projectGet(r);
  if (!project) throw unknownProject(r);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ToolError("invalid", "limit: 1 to 100.");
  let sessions: BrowserSession[];
  if (input.sessionId !== undefined) {
    const s = get(hub, input.sessionId);
    sessions = s && s.projectRef.machineId === r.machineId && s.projectRef.projectId === r.projectId ? [s] : [];
  } else {
    sessions = list(hub, r, limit, project.simpleMode);
  }
  for (const s of sessions) asRead(hub, s);
  return {
    sessions,
    waits: waitsOf(hub, caller, r),
    retention: retentionOn(hub.db.conn),
    ...(sessions.length === 0
      ? { next: "No screens yet: an agent opens one with session_start, a person with screen_open." }
      : {}),
  };
}

/** One read for the whole hub: every live screen, counted for the projects the caller reads, a project's for its owner. */
function screensCount(hub: Hub, caller: Caller) {
  const seen = new Map<string, boolean>();
  let count = 0;
  let asking = 0;
  for (const s of liveSessions(hub)) {
    const key = `${s.projectRef.machineId}\u0000${s.projectRef.projectId}`;
    let sees = seen.get(key);
    if (sees === undefined) {
      sees = allows(caller, "read", s.projectRef.machineId);
      seen.set(key, sees);
    }
    if (!sees) continue;
    count += 1;
    if (s.takeoverReason !== undefined && s.control === "agent") asking += 1;
  }
  return { live: count, asking };
}

function browserRecordingGet(hub: Hub, caller: Caller, input: { sessionId: string; file: string; offset?: number }) {
  const id = input.sessionId;
  const session = get(hub, id);
  // Knowing an id gives nothing on a machine the key can't read.
  if (!session || !allows(caller, "read", session.projectRef.machineId)) throw notFound(id);
  const file = input.file as RecordingFileName;
  if (!(file in RECORDING_FILES) || !(session.files ?? []).some((f) => f.file === file)) {
    throw new ToolError(
      "not_found",
      `Screen ${id} has no ${input.file} recording (${session.state}).`,
      "browser_sessions lists the files each screen has.",
    );
  }
  const offset = input.offset ?? 0;
  let data: Buffer;
  let bytes: number;
  try {
    const fd = openSync(filePath(hub, id, file), "r");
    try {
      bytes = fstatSync(fd).size;
      data = Buffer.alloc(offset < bytes ? Math.min(RECORDING_PART_BYTES, bytes - offset) : 0);
      if (data.length > 0) readSync(fd, data, 0, data.length, offset);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    console.warn(`browser recording of ${id} not read:`, e);
    throw new ToolError("failed", `The workspace could not read ${id}'s recording.`);
  }
  const done = offset + data.length >= bytes;
  return {
    sessionId: id,
    file,
    mime: RECORDING_FILES[file].mime,
    offset,
    dataB64: data.toString("base64"),
    bytes,
    done,
    ...(done ? {} : { next: `Read the next piece from offset ${offset + data.length}.` }),
  };
}

function browserRetentionSet(hub: Hub, caller: Caller, input: { retentionDays: number; maxGbPerProject: number }) {
  // Retention prunes every project's recordings, so Admin on one machine is not enough.
  if (!allowsEverywhere(caller, "admin")) {
    throw new ToolError(
      "forbidden",
      "Browser recording retention is fleet-wide: it needs Admin on every machine.",
      adminEverywhereFix(caller),
    );
  }
  const { retentionDays, maxGbPerProject } = input;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
    throw new ToolError("invalid", "retentionDays: 1 to 365.");
  }
  if (!Number.isInteger(maxGbPerProject) || maxGbPerProject < 1 || maxGbPerProject > 10_000) {
    throw new ToolError("invalid", "maxGbPerProject: 1 to 10000.");
  }
  hub.db.transaction((c) => setRetention(c, { retentionDays, maxGbPerProject }));
  return { retention: { retentionDays, maxGbPerProject }, next: "Recordings past it go at the next hourly prune." };
}
