// browser_sessions, browser_recording_get, browser_control, browser_ask_again, browser_retention_set and screens_count
// (the hub's hub/browser/tools.ts): the app's Sessions view, its replay and its takeover (and asking its agent again
// for one that ended first); and screen_control (the hub's machine_roles/phone.ts), a person's device controls on a
// phone screen they took over. browser_control waits on the machine
// for its node's report, so it holds no transaction: the report comes in on whichever instance holds the machine's
// link, and the call reads the session's row again on each of the team's events until it sees it.
import type {
  BrowserAskAgainInput,
  BrowserAskAgainOutput,
  BrowserControl,
  BrowserControlInput,
  BrowserControlOutput,
  BrowserControlTo,
  BrowserRecordingGetInput,
  BrowserRecordingGetOutput,
  BrowserRetentionSetInput,
  BrowserRetentionSetOutput,
  BrowserSession,
  BrowserSessionsInput,
  BrowserSessionsOutput,
  ScreenControlInput,
  ScreenControlOutput,
  ScreensCountOutput,
} from "fleetd/contracts";
import { BrowserBroker } from "fleetd/browser/broker";
import { newKey } from "fleetd/hub/machine_roles/placement";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { ToolError } from "fleetd/shared/errors";
import { isoMs } from "fleetd/hub/store/time";
import { CAP_BROWSER, CAP_SCREEN_CONTROL, RECORDING_FILES, type RecordingFileName, type ScreenControlResult } from "fleetd/shared/screens_wire";
import { CAP_BROWSER_RTC } from "fleetd/shared/node_link";
import { randomUUID } from "node:crypto";
import { afterCommit, allows, allowsEverywhere, type Call, type Caller, failure, isHuman, numberOf, projectExists, requireRole, type Service, type Tx, unknownProject } from "../area.ts";
import { can, live, stepOf } from "./live.ts";
import { objects } from "../artifacts/objects.ts";
import { OURS } from "../machines/ours.ts";
import { waitsOf } from "./screens.ts";
import { seams } from "./seams.ts";
import { announce, CONTROL_WAIT, getOn, heldUntilOn, list, liveSessions, markAskedAgain, outlivesMs, MAX_GB, pieceAt, readPiece, retentionOn, runsOn, runsOnMany, save, setRetention } from "./store.ts";
import { retell } from "../chat/messages.ts";
import { leadGet } from "../leads/lead_wakes.ts";
import { starts } from "../tasks/launch.ts";
import { send } from "../tasks/queue/index.ts";
import { locked, message, taskDoneAt } from "../tasks/tasks.ts";
import { requestId } from "fleetd/hub/tasks/launch";

/** How long browser_control waits for the node to say it acted. */
export { CONTROL_WAIT };
/** How long a person's device control waits for its machine: a fold or a screenshot takes seconds. */
export const DEVICE_CONTROL_WAIT = 45_000;

/** "human:<device>", as the action log names a person's step. */
export const person = (caller: Caller) => `human:${caller.name}`;

const notFound = (id: string) => new ToolError("not_found", `No screen ${id}.`, "Call browser_sessions for the bot's screens.");

const adminEverywhereFix = (caller: Caller) =>
  isHuman(caller) ? "Ask an owner of the workspace to make you an admin, then sign in again." : "Use an Admin key for all machines (`--machines '*'`).";

export async function browserControl(call: Omit<Call, "tx">, input: BrowserControlInput): Promise<BrowserControlOutput> {
  const { service, team, caller } = call;
  const id = input.sessionId;
  const found = await service.db.transaction(team, async (tx) => {
    const session = await personsScreen(tx, caller, id, "takes a browser over or hands it back", input.control === "human");
    if (session.state !== "live") throw notLive(session);
    if (session.openedBy !== undefined && input.control === "agent") {
      throw new ToolError("invalid", `Screen ${id} is a person's own: it has no agent to hand it to.`, "End it with screen_end when you're done.");
    }
    if (input.control === "human" && session.control !== "human" && session.taskId === undefined && session.openedBy === undefined && session.kind === "browser") {
      await tx`update browser_sessions set person_ms = ${service.clock.now()} where session_id = ${id}`;
    }
    return { session, runner: await runsOn(tx, session) };
  });
  let session = found.session;
  const next: BrowserControl = input.control === "human" ? "human" : session.control === "human" ? "handing_back" : session.control;
  let unconfirmed = false;
  if (next !== session.control) {
    try {
      await changeControl(service, team, session, found.runner, input.control, next, person(caller));
    } catch (error) {
      // A hand back always resolves: the person lets go whether or not the machine says so, so nobody waits on them.
      // The machine's next report of the screen says how it is there.
      if (input.control !== "agent" || !(error instanceof ToolError) || (error.code !== "failed" && error.code !== "machine_offline")) throw error;
      unconfirmed = true;
      await service.db.transaction(team, async (tx) => {
        const now = await getOn(tx, id, true);
        if (now?.state === "live" && now.control !== "agent") await save(tx, service, { ...now, control: "agent" });
      });
    }
    session = (await service.db.transaction(team, (tx) => getOn(tx, id))) ?? session;
    if (next === "handing_back") await tellHandedBack(service, team, session, person(caller));
  }
  // As browser_sessions reads it (its `rtc` too): the app writes it over its list, and keeps its peer with it.
  session = await service.db.transaction(team, (tx) => asRead(tx, session, (machine) => can(service, tx, machine, CAP_BROWSER_RTC)));
  return {
    session,
    next:
      next === "human"
        ? "You have control: send browser_input; hand it back with control agent."
        : unconfirmed
          ? "Handed back, though its machine didn't confirm it: if the screen doesn't move on, it ended there."
          : "The agent is told now and drives again from its next command; it sees the page as you left it.",
  };
}

/** A person's device with operate on screen `id`'s machine: the session, else what refuses it (the hub's `personsScreen`). */
async function personsScreen(tx: Tx, caller: Caller, id: string, what: string, lock = false): Promise<BrowserSession> {
  const session = await getOn(tx, id, lock);
  if (!session) throw notFound(id);
  const machine = session.projectRef.machineId;
  if (!allows(caller, "read", machine)) throw notFound(id);
  if (!isHuman(caller)) throw new ToolError("forbidden", `Only a person's device ${what}.`, "Use the fleetd app, on a computer or a phone.");
  requireRole(caller, "operate", machine);
  return session;
}

/** The hub's ENDED_ASKING: what a Take over of a screen that ended while its agent asked says. */
export const ENDED_ASKING = "This browser session ended before you took over.";

/** A Take over or hand back of a screen that ended: plainly, the words a person reads in the app (the hub's `notLive`). */
const notLive = (s: BrowserSession) =>
  s.endedAsking !== undefined
    ? new ToolError("invalid", ENDED_ASKING, s.endedAsking.askedAgain === undefined ? "Ask its agent again with browser_ask_again." : undefined)
    : new ToolError("invalid", "This screen has ended.", "Watch its recording instead.");

/** What a screen's agent is told when a person asks it again for a screen that ended before they took it over (the hub's `askAgainLine`). */
export const askAgainLine = (s: BrowserSession) =>
  `Your browser session ${s.sessionId} ended before the person took it over${s.asked ? ` (you asked: ${s.asked.reason})` : ""}. ` +
  "They ask you to try again: open a new one with session_start, get back to the same page, and call request_takeover there.";

const ASKED_ALREADY = "Its agent was asked already: its new screen asks you here when it is ready.";

/**
 * A person's Ask again on a screen that ended while its agent asked them to take it over (`endedAsking`; the hub's
 * `browserAskAgain`): its agent is told to open a new screen, get back to that page and ask again, as a hand back
 * tells it (`tellAgent`); once per screen. The mark and the telling are one transaction under the screen's row, so two
 * presses at once tell its agent once. A task that failed or was cancelled isn't started again for it: refused.
 */
export async function browserAskAgain(call: Omit<Call, "tx">, input: BrowserAskAgainInput): Promise<BrowserAskAgainOutput> {
  const { service, team, caller } = call;
  const id = input.sessionId;
  const { session, told, start } = await service.db.transaction(team, async (tx) => {
    const session = await personsScreen(tx, caller, id, "asks an agent again for a screen", true);
    const ended = session.endedAsking;
    if (session.state === "live" || ended === undefined || session.openedBy !== undefined) {
      throw new ToolError("invalid", "This screen didn't end while it waited for you: there is nothing to ask again.", "Read it again with browser_sessions.");
    }
    if (ended.askedAgain !== undefined) return { session, told: false, start: false };
    const start = await tellAgent(tx, service, session, askAgainLine(session), "askagain", (state) =>
      new ToolError("invalid", `Its agent ${state === "cancelled" ? "was stopped" : "has stopped working"}, so it can't open a new one.`, "Ask the bot's lead in the chat to start the work again."),
    );
    await markAskedAgain(tx, id, isoMs(service.clock.now()));
    const now = (await getOn(tx, id)) ?? session;
    await announce(tx, service, now);
    return { session: now, told: true, start };
  });
  if (start && session.taskId !== undefined) startTask(service, team, session.taskId, `screen ${id} asked again`);
  const read = await service.db.transaction(team, (tx) => asRead(tx, session));
  return { session: read, next: told ? "Its agent is told now: its new screen asks you here when it is ready." : ASKED_ALREADY };
}

/** What a session's agent is told when the person hands its screen back (the hub's `handedBackLine`). */
export const handedBackLine = (id: string) => `The person handed screen ${id} back to you: carry on with it now. Your next command there sees it as they left it.`;

/**
 * Tells the agent of `session` at once that the person handed its screen back (the hub's `tellHandedBack`), rather
 * than leaving it handed back until the agent happens to send its next command: a running task at its next tool
 * boundary, a task that ended its turn waiting (on the person, a Monitor) continued with it, a lead straight in its
 * thread as a steer is. Without it an agent that ended its turn on a takeover never goes on, and its screen keeps its
 * computer up until it outlives its task. A failure is warned about: the hand back itself stands.
 */
export async function tellHandedBack(service: Service, team: string, session: BrowserSession, by: string): Promise<void> {
  try {
    const start = await service.db.transaction(team, (tx) => tellAgent(tx, service, session, handedBackLine(session.sessionId), "handback"));
    if (start && session.taskId !== undefined) startTask(service, team, session.taskId, `screen ${session.sessionId} handed back`);
  } catch (e) {
    console.warn(`screen ${session.sessionId} handed back, its agent not told: ${failure(e)}`);
  }
}

/**
 * Tells the agent of `session` `line` in `tx`: its task's, or else the bot's lead, in the session it has now (one
 * started since the screen opened carries the screen on). A failed or cancelled task isn't started again for it: told
 * nothing, or `refuse`d. Whether its task is to be started with it (`startTask`, after the commit).
 */
async function tellAgent(tx: Tx, service: Service, session: BrowserSession, line: string, key: string, refuse?: (state: string | undefined) => ToolError): Promise<boolean> {
  const taskId = session.taskId;
  if (taskId !== undefined) {
    const n = numberOf("T", taskId);
    const task = n === undefined ? undefined : await locked(tx, n);
    if (!task || (task.state !== "running" && task.state !== "idle" && task.state !== "done")) {
      if (refuse) throw refuse(task?.state);
      return false;
    }
    const sent = await message(tx, service.clock, task.projectRef, taskId, line);
    if (sent.how === "running" && sent.task.threadRef) await send({ tx, clock: service.clock }, sent.task.threadRef, line, requestId(sent.task, [key, session.sessionId, randomUUID()]), undefined, { mode: "boundary" });
    return sent.how === "starts";
  }
  if (session.openedBy === undefined) {
    const threadId = (await leadGet(tx, session.projectRef))?.threadId ?? session.threadId;
    await send({ tx, clock: service.clock }, { machineId: session.projectRef.machineId, threadId }, line, `${key}:${session.sessionId}:${randomUUID()}`, undefined, { mode: "boundary" });
  }
  return false;
}

/** The hub's `declinedLine`. */
export const declinedLine = (id: string) =>
  `The person dismissed your request to take over screen ${id}: they won't do it now. Go on without it if you can, or say what is left undone.`;

/** A person dismisses the request to take screen `id` over (the hub's `dismissTakeover`): it stays its agent's, asks no more, and the agent is told. */
export async function dismissTakeover({ tx, team, caller, service }: Call, id: string, askedAt: string): Promise<void> {
  const session = await personsScreen(tx, caller, id, "dismisses a request to take over", true);
  if (session.state !== "live" || session.control !== "agent" || session.takeoverReason === undefined) return;
  if ((session.asked?.at ?? session.startedAt) !== askedAt) return;
  const { takeoverReason: _, ...rest } = session;
  await save(tx, service, rest);
  await retell(tx, service.clock, session.projectRef);
  const { taskId } = session;
  if ((await tellAgent(tx, service, session, declinedLine(id), "declined")) && taskId !== undefined) afterCommit(tx, () => startTask(service, team, taskId, `screen ${id} not taken over`));
}

/** An ended task goes on with what its agent was told: started now, or by the queue's next try if this start doesn't. */
const startTask = (service: Service, team: string, taskId: string, why: string) =>
  void starts(service).start(team, taskId).catch((e: unknown) => console.warn(`${why}: ${taskId} not started now, the queue's next try starts it: ${failure(e)}`));

/**
 * Sends a change of who drives `session` to `machine`, the one it runs on, and waits for its node to report it done:
 * `next`, the control it becomes. Nothing changes here until the node reports.
 */
export async function changeControl(service: Service, team: string, session: BrowserSession, machine: string, control: BrowserControlTo, next: BrowserControl, by: string): Promise<void> {
  const id = session.sessionId;
  if (!(await service.db.transaction(team, (tx) => can(service, tx, machine, CAP_BROWSER)))) {
    throw new ToolError("machine_offline", `${machine}'s node isn't connected, or is too old for takeover.`, "Try again once the machine is online on the current fleetd.");
  }
  if (!(await seams(service).machines.send(team, machine, { t: "browser_control", sessionId: id, control, by }))) {
    throw new ToolError("machine_offline", `${machine}'s node isn't connected.`);
  }
  // The node says who drives once it acted (its browser_session report); the session changes only then. One it no
  // longer has it says so (`browser_gone`, ./calls.ts `gone`), its row lost: answered at once, not at the wait's end.
  const outcome = await live(service).until(team, CONTROL_WAIT, async () => {
    const now = await service.db.transaction(team, (tx) => getOn(tx, id));
    if (now === undefined) return undefined;
    if (now.state !== "live") return { ended: now };
    // The agent may have taken it back already.
    return (next === "human" ? now.control === "human" : now.control !== "human") ? { ended: undefined } : undefined;
  });
  if (outcome?.ended) throw notLive(outcome.ended);
  if (!outcome) throw new ToolError("failed", `${machine === RUNNER_ID ? OURS : machine} didn't answer in time, so nothing changed.`, "Try again in a moment.");
}

/**
 * `screen_control`: a person's device control (a turn, home, a screenshot…) on a phone screen they have control of,
 * sent to the machine it runs on (the agents' Mac for a simulator) and answered by its node. It holds no transaction
 * while it waits.
 */
export async function screenControl(call: Omit<Call, "tx">, input: ScreenControlInput): Promise<ScreenControlOutput> {
  const { service, team, caller } = call;
  const id = input.sessionId;
  if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person's device uses a screen's controls; an agent runs `mac sim <control>`.", "Use the fleetd app.");
  const { session, runner, able } = await service.db.transaction(team, async (tx) => {
    const session = await getOn(tx, id);
    if (!session) throw notFound(id);
    try {
      requireRole(caller, "operate", session.projectRef.machineId);
    } catch {
      throw notFound(id);
    }
    const runner = await runsOn(tx, session);
    return { session, runner, able: await can(service, tx, runner, CAP_SCREEN_CONTROL) };
  });
  if (session.state !== "live") throw new ToolError("invalid", `Screen ${id} has ended.`);
  if (!session.controls?.includes(input.control)) {
    throw new ToolError("invalid", `Screen ${id} has no ${input.control} control.`, session.controls?.length ? `Its controls: ${session.controls.join(", ")}.` : undefined);
  }
  if (session.control !== "human") throw new ToolError("invalid", `Take screen ${id} over first: its controls are for whoever has control.`);
  if (!able) throw new ToolError("failed", `${runner} runs an older fleetd, or isn't connected: its screens take no controls now.`, "An admin updates fleetd there, or brings it online.");
  let answer: ScreenControlResult;
  try {
    answer = (await seams(service).machines.request(
      team,
      runner,
      {
        t: "screen_control",
        id: `ctl-${newKey().slice(1, 13)}`,
        sessionId: id,
        control: input.control,
        ...(input.value === undefined ? {} : { value: input.value }),
        by: person(caller),
      },
      DEVICE_CONTROL_WAIT,
    )) as unknown as ScreenControlResult;
  } catch (e) {
    throw new ToolError("machine_offline", `${runner} did not answer: ${(e as Error).message}.`, "Try again shortly.");
  }
  if (answer.error) throw new ToolError(answer.error.code, answer.error.message, answer.error.fix);
  // The node's report of the device may land a moment after its answer: the answer's own is the newest.
  // As browser_sessions reads it (its `rtc` too): the app writes it over its list, and keeps its peer with it.
  const after = await service.db.transaction(team, async (tx) => {
    const s = await getOn(tx, id);
    return s && asRead(tx, s, (machine) => can(service, tx, machine, CAP_BROWSER_RTC));
  });
  return {
    ...(after ? { session: { ...after, ...(answer.device ?? {}) } } : {}),
    ...(answer.screenshot ? { screenshot: { mime: "image/png", dataB64: answer.screenshot.pngB64, width: answer.screenshot.width, height: answer.screenshot.height } } : {}),
  };
}

/**
 * A session as browser_sessions answers it: where it runs, and, live, what its agent did last there and whether its
 * machine answers an app's peer (`rtc`, with `peers`). Any answer that hands an app a session row it shows gives it
 * this, or the app's view drops its peer for relayed frames until its next read.
 */
/** Whether the package's BrowserBroker answers WebRTC peers. A test sets its own. */
const hostedBrowserRtc = {
  supported: () => typeof (BrowserBroker.prototype as { rtc?: unknown }).rtc === "function",
};

/** Whether a live screen's machine answers an app's screen peer (`browser_rtc`): on fleetd's computers a Linux
 * desktop, Android and a browser (where `BrowserBroker` has `rtc`) answer peers on the computer itself; other
 * screens stay on the socket. */
const answersPeer = (s: BrowserSession) =>
  s.machineId !== RUNNER_ID || s.kind === "linux_desktop" || s.kind === "android" || (s.kind === "browser" && hostedBrowserRtc.supported());

export async function asRead(tx: Tx, s: BrowserSession, peers?: (machine: string) => Promise<boolean>): Promise<BrowserSession> {
  s.machineId = await runsOn(tx, s);
  if (s.state === "live") {
    const step = await stepOf(tx, s.sessionId);
    if (step) s.step = step;
    if (peers && answersPeer(s) && (await peers(s.machineId))) s.rtc = true;
    // Its task finished: when `endOutlived` ends it, which the apps say rather than call it live (the hub's `closesAt`);
    // later while a person who took it over still works in it (`heldUntil`).
    const done = s.taskId === undefined ? undefined : await taskDoneAt(tx, s.taskId);
    if (done !== undefined) s.closesAt = isoMs(Math.max(done + outlivesMs(s, s.machineId), (await heldUntilOn(tx, s)) ?? 0));
  }
  return s;
}

/** The tool's answer; `now` (the call's clock) to list the caller's waits too, which another area's read leaves out. */
/**
 * `peers`: whether a machine answers an app's screen peer (`browser_rtc`). A live screen there says `rtc`, as the hub
 * says it, and only then does an app build a peer and ask STUN. On fleetd's computers only the screens `answersPeer`
 * names do; their others stay on the socket.
 */
/** Batched `asRead` across all listed sessions: one bulk `runsOnMany` + pipelined live-session reads. */
async function asReadMany(tx: Tx, sessions: BrowserSession[], peers?: (machine: string) => Promise<boolean>): Promise<void> {
  if (sessions.length === 0) return;
  const machines = await runsOnMany(tx, sessions);
  for (const s of sessions) s.machineId = machines.get(s.sessionId) ?? s.projectRef.machineId;
  const liveList = sessions.filter((s) => s.state === "live");
  if (liveList.length === 0) return;
  const peerMachines = peers
    ? [...new Set(liveList.filter(answersPeer).map((s) => s.machineId as string))]
    : [];
  const [steps, peerFlags, doneTimes] = await Promise.all([
    Promise.all(liveList.map((s) => stepOf(tx, s.sessionId))),
    peers && peerMachines.length > 0 ? Promise.all(peerMachines.map(async (m) => [m, await peers(m)] as const)) : Promise.resolve([] as readonly (readonly [string, boolean])[]),
    Promise.all(liveList.map((s) => (s.taskId === undefined ? Promise.resolve(undefined) : taskDoneAt(tx, s.taskId)))),
  ]);
  const peerByMachine = new Map(peerFlags);
  const needHeld = liveList.filter((_, i) => doneTimes[i] !== undefined);
  const heldTimes = needHeld.length > 0 ? await Promise.all(needHeld.map((s) => heldUntilOn(tx, s))) : [];
  const heldById = new Map(needHeld.map((s, i) => [s.sessionId, heldTimes[i]]));
  for (let i = 0; i < liveList.length; i++) {
    const s = liveList[i]!;
    if (steps[i]) s.step = steps[i];
    if (peers && answersPeer(s) && peerByMachine.get(s.machineId as string)) s.rtc = true;
    const done = doneTimes[i];
    if (done !== undefined) s.closesAt = isoMs(Math.max(done + outlivesMs(s, s.machineId as string), heldById.get(s.sessionId) ?? 0));
  }
}

export async function browserSessions(
  tx: Tx,
  caller: Caller,
  input: BrowserSessionsInput,
  now?: number,
  peers?: (machine: string) => Promise<boolean>,
): Promise<BrowserSessionsOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ToolError("invalid", "limit: 1 to 100.");
  // Pipeline existence check, sessions fetch, waits, and retention in one round trip.
  const [exists, sessions, waits, retention] = await Promise.all([
    projectExists(tx, r),
    input.sessionId !== undefined
      ? getOn(tx, input.sessionId).then((s) => (s && s.projectRef.machineId === r.machineId && s.projectRef.projectId === r.projectId ? [s] : []))
      : list(tx, r, limit),
    now === undefined ? Promise.resolve([]) : waitsOf(tx, caller, r, now),
    retentionOn(tx, now ?? Date.now()),
  ]);
  if (!exists) throw unknownProject(r);
  // Where each runs, and what a live one's agent did last there (batched).
  await asReadMany(tx, sessions, peers);
  return {
    sessions,
    waits,
    retention,
    ...(sessions.length === 0 ? { next: "No screens yet: an agent opens one with session_start, a person with screen_open." } : {}),
  };
}

/** One read for the whole team: every live screen, counted for the projects the caller reads. */
export async function screensCount(tx: Tx, caller: Caller): Promise<ScreensCountOutput> {
  let count = 0;
  let asking = 0;
  for (const s of await liveSessions(tx)) {
    if (!allows(caller, "read", s.projectRef.machineId)) continue;
    count += 1;
    if (s.takeoverReason !== undefined && s.control === "agent") asking += 1;
  }
  return { live: count, asking };
}

/**
 * A piece of a screen's recording. Its rows are read in a short transaction of its own, then its piece from the store
 * with none open: a replay asks a few pieces at once, each a round trip to the store, which must not each hold one of
 * the few pooled connections meanwhile.
 */
export async function browserRecordingGet(call: Omit<Call, "tx">, input: BrowserRecordingGetInput): Promise<BrowserRecordingGetOutput> {
  const { caller, service, team } = call;
  const id = input.sessionId;
  const file = input.file as RecordingFileName;
  const offset = input.offset ?? 0;
  const at = await service.db.transaction(team, async (tx) => {
    const session = await getOn(tx, id);
    // Knowing an id gives nothing on a machine the key can't read.
    if (!session || !allows(caller, "read", session.projectRef.machineId)) throw notFound(id);
    if (!Object.hasOwn(RECORDING_FILES, file) || !(session.files ?? []).some((f) => f.file === file)) {
      throw new ToolError("not_found", `Screen ${id} has no ${input.file} recording (${session.state}).`, "browser_sessions lists the files each screen has.");
    }
    return await pieceAt(tx, id, file, offset);
  });
  let read: Awaited<ReturnType<typeof readPiece>>;
  try {
    read = await readPiece(objects(service, team), id, file, offset, at);
  } catch (e) {
    console.warn(`browser recording of ${id} not read: ${(e as Error).message}`);
    read = undefined;
  }
  if (!read) throw new ToolError("failed", `fleetd could not read ${id}'s recording.`);
  const { data, bytes } = read;
  const done = offset + data.length >= bytes;
  return {
    sessionId: id,
    file,
    mime: RECORDING_FILES[file].mime,
    offset,
    dataB64: Buffer.from(data).toString("base64"),
    bytes,
    done,
    ...(done ? {} : { next: `Read the next piece from offset ${offset + data.length}.` }),
  };
}

export async function browserRetentionSet(tx: Tx, caller: Caller, nowMs: number, input: BrowserRetentionSetInput): Promise<BrowserRetentionSetOutput> {
  // Retention prunes every project's recordings, so Admin on one machine is not enough.
  if (!allowsEverywhere(caller, "admin")) {
    throw new ToolError("forbidden", "Browser recording retention is fleet-wide: it needs Admin on every machine.", adminEverywhereFix(caller));
  }
  const { retentionDays, maxGbPerProject } = input;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) throw new ToolError("invalid", "retentionDays: 1 to 365.");
  if (!Number.isInteger(maxGbPerProject) || maxGbPerProject < 1 || maxGbPerProject > MAX_GB) throw new ToolError("invalid", `maxGbPerProject: 1 to ${MAX_GB}.`);
  const retention = await setRetention(tx, nowMs, { retentionDays, maxGbPerProject });
  return { retention, next: "Recordings past it go at the next hourly prune." };
}
