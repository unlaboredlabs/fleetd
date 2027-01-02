// People's own screens (the hub's hub/machine_roles/screens.ts): `screen_open` and `screen_end`, and the line of
// people waiting for a full machine. A person's screen is a session the service places itself, on the machine they
// picked, hosted there as an agent's screen on another machine is: the start is sealed to the runner's box key (no
// secrets, a relay key nobody dials), the runner reports it in the project's name under a thread of its own, and
// control goes to the person as soon as it is live. It ends with `screen_end`, or after IDLE_MS without the person's
// input. A full machine refuses, or takes the request in line (`screen_waits`): each slot that frees there goes to the
// oldest person waiting, and agents' starts see the slots people wait for as taken.
//
// What the hub keeps in memory, and what it is here:
// - A person's last input to their screen: `session_places.input_ms`, written by browser_input on any instance.
// - The loop that serves the waits and ends idle screens: the job `browser.screens`, a chain per team each minute
//   while a person's screen is live or someone waits (./jobs.ts).
// - A start in the hub's own time (a PR's build read, the screen started and the build installed): it runs on the
//   instance that took the call or served the wait, its wait row saying how far it is. An instance that stops on the
//   way leaves the row, which goes when it is past its time, as on a hub that restarts.
import type { BrowserSession, PersonRef, ProjectRef, ScreenEndInput, ScreenOpenInput, ScreenPr, ScreenSim, ScreenStage, ScreenWait, SessionKind } from "fleetd/contracts";
import { type Build, type Found, openDone, PIECE, sealCall } from "fleetd/hub/machine_roles/device_steps";
import { IDLE_MS, newKey, open, type Place, PLACE_COLUMNS, type PlaceRow, placeOf, type Runner, START_MS } from "fleetd/hub/machine_roles/placement";
import { asWait, CALL_WAIT, clip, DEVICE_WAIT, hostOf, INSTALL_RETRY, INSTALL_WAIT, purpose, RECORD_WAIT, START_WAIT, unable, WAIT_COLUMNS, WAIT_MS, type Wait, waitOf, type WaitRow } from "fleetd/hub/machine_roles/screen_rules";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { seal } from "fleetd/shared/sealed_box_core";
import { type BrowserCallFrame, CAP_PROJECT_SIGNINS } from "fleetd/shared/screens_wire";
import { append, type Call, type Caller, isHuman, projectExists, requireRole, type Service, type Tx, unknownProject } from "../area.ts";
import { machineBoxKey } from "../link/area.ts";
import { OURS } from "../machines/ours.ts";
import { loops } from "./jobs.ts";
import { listPeople, getPerson, refOf } from "../people/store.ts";
import { cancel, hostSession } from "./hosting.ts";
import { live } from "./live.ts";
import { endPlace, insertPlace, isAgentsMac, runners, slots } from "./places.ts";
import { endSim, followSim, isSimPlace, prepareSim } from "./phone.ts";
import { seams } from "./seams.ts";
import { getOn, runsOn, save } from "./store.ts";
import { changeControl } from "./tools.ts";
import { settingsPath } from "../settings_path.ts";
import { serviceLabel } from "../plugs/words.ts";
import { bySystem, viewing } from "../viewer.ts";

const COLUMNS = PLACE_COLUMNS.replace("hosted", "hosted::int as hosted");

/**
 * How long a person's Android screen on fleetd's computers may take to start: a computer of its own, made for it,
 * whose emulator boots cold, past the START_WAIT every other screen keeps. Such a screen opens in the service's own
 * time, as a PR's build does, its wait's row saying it is starting: the app's open call doesn't wait that long.
 */
export const COLD_START_WAIT = 180_000;

/** How long a screen may say it is starting before it is taken as one no instance drives any more. */
export const STALE_START_MS = 10 * 60_000;
const staleStart = () => `Its start was cut off (${serviceLabel()} restarted meanwhile): open it again.`;

/**
 * How often a cold start's place has its start moved to now while it waits for its session. A place with no session
 * counts against its machine's slots, and is kept from the hourly prune, only within START_MS of its start; a cold
 * start runs past that (up to COLD_START_WAIT). Tests shorten it.
 */
export const coldPlace = { everyMs: 30_000, retryMs: 3_000 };

/** A machine's link that dropped, or wasn't there, while a call to it ran: its server went (a deploy, a handover). */
const droppedLink = (e: unknown) => e instanceof NodeCommandError && (e.reason === "lost" || e.reason === "offline");

/** A machine as a person reads its name: fleetd's computers by that name, never their id. */
const machineWords = (machine: string) => (machine === RUNNER_ID ? OURS : machine);

/** The link's words about fleetd's computers' node ("the link to hosted's node dropped…"), as a team reads them. */
const unnamedRunner = (why: string) => why.replaceAll(`${RUNNER_ID}'s node`, OURS);

/** Whether a `kind` screen on `runner` starts cold: an Android emulator on a new one of fleetd's computers. */
const startsCold = (kind: SessionKind, runner: string) => kind === "android" && runner === RUNNER_ID;

const unknownMachine = (m: string) =>
  new ToolError("not_found", `No machine ${m}.`, "Call fleetd_status to list machines.", undefined, `This workspace has no machine by that id: ${settingsPath()} › Machines lists the ones it has, or ask an admin.`);

/** The person `caller` is: its key's, else the team's first owner, as the hub's key with no person acts. */
async function personOf(tx: Tx, caller: Caller): Promise<PersonRef> {
  if (caller.person) return caller.person;
  const owner = (await listPeople(tx, false)).find((p) => p.role === "owner");
  if (!owner) throw new ToolError("forbidden", "This key is no person's: a screen of your own needs a person's device.", "Pair the app as a person, then open the screen again.");
  return refOf(owner);
}

/**
 * Every wait still in time, oldest first.
 * Only what the asker sees: a wait of a hidden bot's screen is looked for by its own people, and the cleaning job
 * sees them all.
 */
const waitsOn = async (tx: Tx, now: number): Promise<Wait[]> =>
  (await tx.unsafe<WaitRow[]>(`select ${WAIT_COLUMNS} from screen_waits where since_ms > $1 order by since_ms, wait_id`, [now - WAIT_MS])).map((r) =>
    waitOf({ ...r, since_ms: Number(r.since_ms), pr_number: r.pr_number === null ? null : Number(r.pr_number) }),
  );

/** `screen.wait` for wait `id` of project `r`, now at `stage` (undefined: gone). */
async function announce(tx: Tx, service: Service, r: ProjectRef, id: string, stage: ScreenStage | undefined): Promise<void> {
  await append(tx, service.clock, {
    at: isoMs(service.clock.now()),
    type: "screen.wait",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `a person's screen: ${stage ?? "gone"}`,
    data: { projectRef: r, waitId: id, ...(stage === undefined ? {} : { stage }) },
  });
}

/** Moves wait `id` to `stage`, with why when it failed. */
async function setStage(service: Service, team: string, r: ProjectRef, id: string, stage: ScreenStage, error?: string): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const changed = await tx`update screen_waits set stage = ${stage}, error = ${error ?? null},
      started_ms = case when ${stage} = 'starting' then coalesce(started_ms, ${service.clock.now()}) else started_ms end where wait_id = ${id} returning wait_id`;
    if (changed.length > 0) await announce(tx, service, r, id, stage);
  });
}

/** Wait `id` is over: its screen is the person's. */
async function done(service: Service, team: string, r: ProjectRef, id: string): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const gone = await tx`delete from screen_waits where wait_id = ${id} returning wait_id`;
    if (gone.length > 0) await announce(tx, service, r, id, undefined);
  });
}

/** The caller's own waits for a screen of project `r`, oldest first. */
export async function waitsOf(tx: Tx, caller: Caller, r: ProjectRef, now: number): Promise<ScreenWait[]> {
  if (!isHuman(caller)) return [];
  const me = caller.person?.personId ?? (await personOf(tx, caller).catch(() => undefined))?.personId;
  if (me === undefined) return [];
  const all = await waitsOn(tx, now);
  return all.filter((w) => w.person === me && w.project.machineId === r.machineId && w.project.projectId === r.projectId).map((w) => asWait(w, all));
}

/** Whether a person's screen of `kind` on `runner` runs on the profile project `r` keeps. */
async function keptProfile(service: Service, tx: Tx, r: ProjectRef, kind: SessionKind, runner: string): Promise<boolean> {
  if (kind !== "browser" || runner !== r.machineId) return false;
  return (await seams(service).machines.link(tx, runner))?.capabilities.includes(CAP_PROJECT_SIGNINS) ?? false;
}

/** The person a screen is for, and their device: its action log names their steps by it. */
type Opener = { person: PersonRef; device: string };
/** A start the service placed and holds a slot for, to send to its runner (`launch`). */
type Start = { place: Place; kind: SessionKind; frame: BrowserCallFrame; sealed: Sealed; project: string | undefined; by: string };
/** A person's start as sealed to its runner, and the relay key in it, which seals the service's install steps. */
type Sealed = { sealed: string; relayKey: Uint8Array };

/** What the service seals to the runner for a person's screen, as an agent's node seals its own: no secrets, a relay key. */
async function sealedFor(tx: Tx, runner: string): Promise<Sealed> {
  return sealScreen(runner, (await machineBoxKey(tx, runner)) ?? "");
}

export function sealScreen(runner: string, key: string): Sealed {
  const publicKey = Buffer.from(key, "base64");
  if (publicKey.length !== 32) throw new ToolError("failed", `${runner} has no key to seal a screen to: its key is not 32 bytes of base64.`);
  const relayKey = crypto.getRandomValues(new Uint8Array(32));
  const plain = JSON.stringify({ secrets: [], relayKey: Buffer.from(relayKey).toString("base64") });
  try {
    return { sealed: Buffer.from(seal(publicKey, new TextEncoder().encode(plain))).toString("base64"), relayKey };
  } catch (e) {
    throw new ToolError("failed", `${runner} has no key to seal a screen to: ${(e as Error).message}.`);
  }
}

/** Places a person's screen on `runner` and holds its slot: from here it counts there, as a start does. */
async function prepare(tx: Tx, o: Opener, r: ProjectRef, kind: SessionKind, runner: string, sealed: Sealed, kept: boolean, pr: ScreenPr | undefined, now: number): Promise<Start> {
  const key = newKey();
  const place: Place = { key, originThread: `screen-${key.slice(1)}`, runner, origin: r, taskId: undefined, hosted: true, sessionId: undefined };
  await insertPlace(tx, place, now, o.person.personId);
  return {
    place,
    kind,
    frame: { id: "open", cwd: "/", call: { op: "session_start", purpose: purpose(kind, o.person, pr), kind } },
    sealed,
    project: kept ? r.projectId : undefined,
    by: `human:${o.device}`,
  };
}

/** Keeps a person's screen on its way: in line (`waiting`), or past it (`starting`, on `thread`). Returns its id. */
async function insertWait(tx: Tx, o: Opener, r: ProjectRef, kind: SessionKind, runner: string, pr: ScreenPr | undefined, stage: ScreenStage, thread: string | undefined, now: number): Promise<string> {
  const id = `W${newKey().slice(1)}`;
  await tx`insert into screen_waits (wait_id, person_id, device, machine_id, project_id, runner_id, kind, since_ms, pr_repo, pr_number, stage, thread_id, started_ms)
    values (${id}, ${o.person.personId}, ${o.device}, ${r.machineId}, ${r.projectId}, ${runner}, ${kind}, ${now}, ${pr?.repo ?? null}, ${pr?.number ?? null}, ${stage}, ${thread ?? null}, ${stage === "starting" ? now : null})`;
  return id;
}

export async function screenOpen(call: Omit<Call, "tx">, input: ScreenOpenInput) {
  const { service, team, caller } = call;
  const r = input.projectRef;
  const kind: SessionKind = input.kind ?? "browser";
  if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person's device opens a screen of its own; an agent opens one with session_start.", "Use the desktop app.");
  requireRole(caller, "operate", r.machineId);
  // An iPhone is the agents' Mac's: a simulator of its own there, ahead of agents'.
  if (kind === "ios") {
    if (input.pr) throw new ToolError("invalid", "A PR's build goes into an Android screen.", "Pick Android, or leave the PR out.");
    return openIphone(service, team, caller, r, input.machineId, input.sim);
  }
  const runnerId = input.machineId;
  requireRole(caller, "read", runnerId);
  const host = hostOf(kind);
  const now = service.clock.now();
  const { person, mac } = await service.db.transaction(team, async (tx) => {
    if (!(await projectExists(tx, r))) throw unknownProject(r);
    return { person: await personOf(tx, caller), mac: await isAgentsMac(tx, runnerId) };
  });
  const place = async () => (await slots(service, team)).find((m) => m.machineId === runnerId);
  const runner = await place();
  if (!runner) throw unknownMachine(runnerId);
  if (host !== "mac" && mac) throw new ToolError("invalid", `${runner.name} is the agents' Mac: its only screen is its own.`, "Pick another machine for it: machine_roles lists what each can host.");
  const why = unable(runner, host);
  if (why) throw new ToolError("failed", why, "Pick a machine that can host it: machine_roles lists what each can.");
  // A PR's build is there before anything starts or waits.
  if (input.pr && kind !== "android") throw new ToolError("invalid", "A PR's build goes into an Android screen.", "Pick Android, or leave the PR out.");
  // fleetd's computers' Android screens install nothing yet: their sessions take no sealed `device` step.
  if (input.pr && runnerId === RUNNER_ID) throw new ToolError("invalid", "A PR's build doesn't go into an Android screen on fleetd's computers yet.", "Open the screen without a PR, or on a computer of the workspace's.");
  const cold = startsCold(kind, runnerId);
  const found = input.pr ? await findBuild(service, team, r, kind, input.pr) : undefined;
  const o: Opener = { person, device: caller.name };
  // A slot is free and nobody waits before this person: theirs now. Counted again as the place is kept.
  const free = (at: Runner | undefined) => at !== undefined && at.held === 0 && open(at) > 0;
  const start =
    free(runner) && free(await place())
      ? await service.db.transaction(team, async (tx) => {
          const sealed = await sealedFor(tx, runnerId);
          const kept = await keptProfile(service, tx, r, kind, runnerId);
          const start = await prepare(tx, o, r, kind, runnerId, sealed, kept, input.pr, now);
          // With a PR, or starting cold, it opens in the service's own time, its row saying how far it is.
          const wait = input.pr || cold ? await insertWait(tx, o, r, kind, runnerId, input.pr, "starting", start.place.originThread, now) : undefined;
          return { start, wait };
        })
      : undefined;
  if (start?.wait !== undefined) {
    const waiting = await service.db.transaction(team, async (tx) => {
      const all = await waitsOn(tx, now);
      const w = all.find((x) => x.id === start.wait);
      return w && asWait(w, all);
    });
    void opening(service, team, start.wait, start.start, input.pr, found);
    return {
      ...(waiting ? { waiting } : {}),
      next: input.pr
        ? "Its slot is yours. fleetd reads the PR's build, starts the screen and installs it, then hands it to you: screen.wait events follow each step, and browser_sessions lists it under waits (its threadId names its session) until it is yours, or says why it failed."
        : "Its slot is yours. Its emulator boots in a computer of its own, which takes up to 3 minutes; then it is yours: browser_sessions lists it under waits, starting, until then, or says why it failed.",
    };
  }
  if (start) {
    const session = await launch(service, team, start.start);
    return { next: "You have control: send browser_input. End it with screen_end when you're done.", ...(session ? { session } : {}) };
  }
  const full = `${runner.name} is full: ${runner.live} of ${runner.max} screens${runner.held === 0 ? "" : `, ${runner.held} waiting`}.`;
  if (!input.wait) throw new ToolError("failed", full, "Call screen_open again with wait true to take its next free slot (ahead of agents), or pick another machine.");
  const waiting = await service.db.transaction(team, async (tx) => {
    const id = await insertWait(tx, o, r, kind, runnerId, input.pr, "waiting", undefined, now);
    await loops(tx);
    const all = await waitsOn(tx, now);
    const w = all.find((x) => x.id === id);
    return w && asWait(w, all);
  });
  return { ...(waiting ? { waiting } : {}), next: `${full} Your screen opens in its next free slot, ahead of agents' screens; screen_end with waitId gives up.` };
}


export async function screenEnd(call: Omit<Call, "tx">, input: ScreenEndInput) {
  const { service, team, caller } = call;
  if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person's device ends a person's screen.", "Use the desktop app.");
  if (input.waitId !== undefined) {
    const wait = input.waitId;
    return await service.db.transaction(team, async (tx) => {
      const me = await personOf(tx, caller);
      const found = (await waitsOn(tx, service.clock.now())).find((w) => w.id === wait && w.person === me.personId);
      if (!found) throw new ToolError("not_found", `You have no wait ${wait}: its screen may have opened already.`);
      // One on its way has its screen starting already: it opens, and screen_end ends it then. An iPhone's start is the
      // Mac's line and its boot, which the next ask gives up (./phone.ts `followSim`).
      if ((found.stage === "starting" || found.stage === "installing") && found.kind !== "ios") {
        throw new ToolError("invalid", `Your screen ${wait} is opening on ${found.runner} now.`, "End it with screen_end and its sessionId once it opens.");
      }
      await tx`delete from screen_waits where wait_id = ${found.id}`;
      await announce(tx, service, found.project, found.id, undefined);
      return { next: found.stage === "failed" ? "It is cleared." : "Your wait is given up." };
    });
  }
  const id = input.sessionId;
  if (id === undefined) throw new ToolError("invalid", "screen_end needs a sessionId or a waitId.");
  const notFound = () => new ToolError("not_found", `No screen ${id} of yours.`, "Call browser_sessions for the bot's screens.");
  const session = await service.db.transaction(team, async (tx) => {
    const session = await getOn(tx, id);
    if (!session) throw notFound();
    try {
      requireRole(caller, "operate", session.projectRef.machineId);
    } catch {
      throw notFound();
    }
    if (session.openedBy?.personId !== (await personOf(tx, caller)).personId) throw new ToolError("forbidden", `Screen ${id} isn't one you opened: its agent ends it.`);
    return session;
  });
  if (session.state !== "live") return { session, next: "It has ended already." };
  await end(service, team, session);
  serveSoon(service, team);
  const after = await service.db.transaction(team, (tx) => getOn(tx, id));
  return { ...(after ? { session: after } : {}), next: "It closes on its machine; its recording goes to the workspace." };
}

/**
 * Starts a placed screen on its runner, installs the PR's build in it when there is one, and hands its control to the
 * person. A start that fails frees its slot; a build that doesn't install ends the screen.
 */
async function launch(service: Service, team: string, start: Start, build?: [ScreenPr, Build], wait?: string): Promise<BrowserSession | undefined> {
  const p = start.place;
  let id: string | undefined;
  let why = "it answered something else";
  const cold = startsCold(start.kind, p.runner);
  // Its place keeps counting, and isn't pruned, for as long as a cold start may take.
  const keep = cold
    ? setInterval(() => {
        void service.db
          .transaction(team, (tx) => tx`update session_places set started_ms = ${service.clock.now()} where place_id = ${p.key} and session_id is null and ended_ms is null`)
          .catch((e: unknown) => console.warn(`a person's screen's place ${p.key} wasn't kept while it starts: ${(e as Error).message}`));
      }, coldPlace.everyMs)
    : undefined;
  const until = Date.now() + (cold ? COLD_START_WAIT : START_WAIT);
  try {
    for (;;) {
      try {
        const answer = await hostSession(service, team, p.runner, p.key, start.frame, start.sealed.sealed, start.project, Math.max(until - Date.now(), 1_000));
        if (answer.result?.op === "session_start") id = String(answer.result.sessionId);
        else if (answer.error) why = answer.error.message;
        break;
      } catch (e) {
        why = (e as Error).message;
        // One on fleetd's computers whose server went goes on on the next: the same key's computer is
        // opened again there and its emulator boots on.
        if (!(p.runner === RUNNER_ID && droppedLink(e) && Date.now() + coldPlace.retryMs < until)) break;
        console.info(`a person's screen ${p.key} on ${OURS}: its server went while it started; asked again on the next`);
        await Bun.sleep(coldPlace.retryMs);
      }
    }
  } finally {
    clearInterval(keep);
  }
  if (id === undefined) {
    await cancel(service, team, p);
    throw new ToolError("failed", `The screen didn't start on ${machineWords(p.runner)}: ${unnamedRunner(why)}`, "Try again, or pick another machine.");
  }
  const sessionId = id;
  await service.db.transaction(team, async (tx) => {
    await tx`update session_places set session_id = ${sessionId} where place_id = ${p.key}`;
    await loops(tx);
  });
  // The build goes in while the screen is still fleetd's: a person's control holds agent-device back.
  if (build && wait !== undefined) await setStage(service, team, p.origin, wait, "installing");
  if (build) {
    try {
      await install(service, team, start, build[1]);
    } catch (e) {
      const why = (e as Error).message;
      console.warn(`PR #${build[0].number}'s build didn't install in ${sessionId}: ${why}`);
      const session = await service.db.transaction(team, (tx) => getOn(tx, sessionId));
      if (session) await end(service, team, session).catch(() => {});
      else await cancel(service, team, p);
      throw new ToolError("failed", `PR #${build[0].number}'s build didn't install, so the screen was closed: ${why}`, "Try again, or open the screen without a PR.");
    }
  }
  // Theirs from the start, once the service has it: the runner's report of it live may come after its answer.
  const session = await live(service).until(team, RECORD_WAIT, () => service.db.transaction(team, (tx) => getOn(tx, sessionId)));
  if (!session) console.warn(`a person's screen ${sessionId} started on ${p.runner} but wasn't reported live`);
  else {
    try {
      await changeControl(service, team, session, p.runner, "human", "human", start.by);
    } catch (e) {
      console.warn(`a person's screen ${sessionId} started without their control: ${(e as ToolError).message}`);
    }
  }
  return await service.db.transaction(team, (tx) => getOn(tx, sessionId));
}

/** Ends a person's live screen on its runner, and frees its slot. */
async function end(service: Service, team: string, session: BrowserSession): Promise<void> {
  const id = session.sessionId;
  const [row] = await service.db.transaction(team, (tx) =>
    tx.unsafe<PlaceRow[]>(`select ${COLUMNS} from session_places where session_id = $1 and hosted = 1 and person_id is not null order by started_ms desc limit 1`, [id]),
  );
  if (!row) throw new ToolError("not_found", `Screen ${id} wasn't opened by a person.`);
  const p = placeOf(row);
  let gone = false;
  let why = "";
  try {
    if (await service.db.transaction(team, (tx) => isSimPlace(tx, p.key))) {
      // A person's iPhone: its simulator goes, and its screen with it.
      gone = await endSim(service, team, p);
    } else {
      const answer = await hostSession(service, team, p.runner, p.key, { id: "end", cwd: "/", call: { op: "session_end" } }, undefined, undefined, CALL_WAIT);
      gone = answer.result !== undefined || answer.error?.code === "not_found";
      why = answer.error?.message ?? "";
    }
  } catch (e) {
    why = (e as Error).message;
  }
  if (!gone) throw new ToolError("failed", `${machineWords(p.runner)} didn't end screen ${id}: ${unnamedRunner(why)}`, "Try again; it ends by itself after 30 minutes without your input.");
  await service.db.transaction(team, (tx) => endPlace(tx, p.key, service.clock.now()));
}

/**
 * A person's iPhone on the agents' Mac, in the service's own time (./phone.ts): answered at once with its wait row,
 * starting; in the Mac's line ahead of agents while every simulator is in use (the row says waiting), until it is
 * theirs or why it failed. A person's start always waits its turn, `wait` or not.
 */
async function openIphone(service: Service, team: string, caller: Caller, r: ProjectRef, machineId: string, sim: ScreenSim | undefined) {
  const now = service.clock.now();
  const { start, id } = await service.db.transaction(team, async (tx) => {
    if (!(await projectExists(tx, r))) throw unknownProject(r);
    const person = await personOf(tx, caller);
    const start = await prepareSim(tx, service, caller, r, person, machineId, sim);
    const id = await insertWait(tx, { person, device: caller.name }, r, "ios", start.mac, undefined, "starting", start.place.originThread, now);
    await loops(tx);
    return { start, id };
  });
  void followSim(
    service,
    team,
    start,
    caller.name,
    async () => (await service.db.transaction(team, (tx) => tx`select 1 from screen_waits where wait_id = ${id}`)).length === 0,
    // Booting the clone that is theirs is still starting; in line behind a full Mac is waiting.
    (q) => setStage(service, team, r, id, /booting/.test(q.why) ? "starting" : "waiting"),
    (outcome) => ("session" in outcome ? done(service, team, r, id) : setStage(service, team, r, id, "failed", outcome.error)),
  );
  const waiting = await service.db.transaction(team, async (tx) => {
    const all = await waitsOn(tx, now);
    const w = all.find((x) => x.id === id);
    return w && asWait(w, all);
  });
  return {
    ...(waiting ? { waiting } : {}),
    next: "The iPhone is starting on the agents' Mac, ahead of agents: browser_sessions lists it under waits until it is yours, then as your screen. screen_end with waitId gives up.",
  };
}

/** Finds PR `pr`'s build for a `kind` screen of project `r`: a PR of one of the project's repos, with a CI build. */
async function findBuild(service: Service, team: string, r: ProjectRef, kind: SessionKind, pr: ScreenPr): Promise<Found> {
  if (kind !== "android") throw new ToolError("invalid", "A PR's build goes into an Android screen.", "Pick Android, or leave the PR out.");
  try {
    return await seams(service).builds.find(team, r, pr, kind);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError("failed", (e as Error).message, "Pick another PR, or open the screen without one.");
  }
}

/** The service's own sealed device steps for a person's screen, counted up from 1. */
class Steps {
  private count = 0;
  constructor(
    private readonly service: Service,
    private readonly team: string,
    private readonly place: Place,
    private readonly key: Uint8Array,
  ) {}

  async send(call: Record<string, unknown>, waitMs: number): Promise<Record<string, unknown>> {
    const count = ++this.count;
    const frame: BrowserCallFrame = { id: `install-${count}`, cwd: "/", call: { op: "device", ...sealCall(this.key, count, call) } };
    const answer = await hostSession(this.service, this.team, this.place.runner, this.place.key, frame, undefined, undefined, waitMs);
    if (answer.result?.op === "device") {
      const { op: _, ...sealed } = answer.result;
      const opened = openDone(this.key, count, sealed);
      if (!opened) throw new Error("its answer didn't open with the screen's key");
      return opened;
    }
    if (answer.error) throw new Error(answer.error.message);
    throw new Error("its machine answered something else");
  }

  /** An agent-device command on the screen's machine: its exit code and output. */
  async run(args: string[]): Promise<[number, string]> {
    const done = await this.send({ step: "run", args }, DEVICE_WAIT);
    if (done.step !== "run") throw new Error("its machine answered the command with another step's answer");
    return [Number(done.exitCode), `${String(done.stdout ?? "")}${String(done.stderr ?? "")}`];
  }
}

/** Sends a PR's build to the screen's machine and installs it there with `agent-device install`. */
async function install(service: Service, team: string, start: Start, build: Build): Promise<void> {
  const steps = new Steps(service, team, start.place, start.sealed.relayKey);
  const until = Date.now() + INSTALL_WAIT;
  // Exit 75: the screen's runner is still starting; tried again until INSTALL_WAIT.
  const held = (code: number) => code === 75 && Date.now() < until;
  for (;;) {
    for (let offset = 0; offset < build.bytes.length; offset += PIECE) {
      const piece = build.bytes.subarray(offset, offset + PIECE);
      await steps.send({ step: "put", name: build.name, offset, dataB64: Buffer.from(piece).toString("base64") }, CALL_WAIT);
    }
    const [code, out] = await steps.run(["install", `in/${build.name}`]);
    if (code === 0) return;
    if (!held(code)) throw new Error(out.trim() === "" ? `agent-device install exited with ${code}` : clip(out.trim(), 300));
    await Bun.sleep(INSTALL_RETRY);
  }
}

/** A person's screen past its wait: the PR's build read (its slot held meanwhile), started, installed and handed over. */
async function opening(service: Service, team: string, wait: string, start: Start, pr: ScreenPr | undefined, found: Found | undefined): Promise<void> {
  const project = start.place.origin;
  try {
    let build: [ScreenPr, Build] | undefined;
    if (pr) {
      try {
        const f = found ?? (await findBuild(service, team, project, start.kind, pr));
        build = [pr, await seams(service).builds.fetch(team, project, pr, start.kind, f)];
      } catch (e) {
        await cancel(service, team, start.place);
        throw e instanceof ToolError ? e : new ToolError("failed", (e as Error).message, "Try again, or open the screen without a PR.");
      }
    }
    await launch(service, team, start, build, wait);
    await done(service, team, project, wait);
  } catch (e) {
    console.warn(`a person's screen didn't open: ${(e as Error).message}`);
    await setStage(service, team, project, wait, "failed", (e as Error).message).catch(() => {});
  }
}

/** Gives each slot free on a machine to the oldest person waiting for it, and drops waits past their time. */
export async function serveWaits(service: Service, team: string): Promise<number> {
  const now = service.clock.now();
  const { waits, all } = await service.db.transaction(team, async (tx) => {
    await tx`delete from screen_waits where since_ms <= ${now - WAIT_MS}`;
    // A start no instance drives any more (the one opening it stopped) would say "starting" until
    // its wait's time: STALE_START_MS after its start began, it fails, plainly, and the person can open it again. An
    // iPhone's is the Mac line's, which the instance that follows it drives on (./phone.ts `followSim`).
    const stale = await tx<{ wait_id: string; machine_id: string; project_id: string }[]>`
      update screen_waits set stage = 'failed', error = ${staleStart()} where stage = 'starting' and kind <> 'ios' and started_ms <= ${now - STALE_START_MS}
      returning wait_id, machine_id, project_id`;
    for (const w of stale) await announce(tx, service, { machineId: w.machine_id, projectId: w.project_id }, w.wait_id, "failed");
    // An iPhone's wait is the agents' Mac's line, asked again by the instance that follows it (./phone.ts `followSim`).
    const waits = (await waitsOn(tx, now)).filter((w) => w.stage === "waiting" && w.kind !== "ios");
    return { waits, all: waits.length === 0 ? [] : await runners(tx, service.clock) };
  });
  const taken = new Map<string, number>();
  let served = 0;
  for (const w of waits) {
    const runner: Runner | undefined = all.find((x) => x.machineId === w.runner);
    if (!runner) continue;
    const used = taken.get(w.runner) ?? 0;
    if (open(runner) - used <= 0) continue;
    let start: Start | undefined;
    try {
      start = await service.db.transaction(team, async (tx) => {
        // Taken only while it still waits (not given up meanwhile): its slot is a place from here.
        const [still] = await tx`select 1 from screen_waits where wait_id = ${w.id} and stage = 'waiting' for update`;
        if (!still) return undefined;
        const person = await getPerson(tx, w.person);
        if (!person) {
          await tx`delete from screen_waits where wait_id = ${w.id}`;
          return undefined;
        }
        const s = await prepare(tx, { person: refOf(person), device: w.device }, w.project, w.kind, w.runner, await sealedFor(tx, w.runner), await keptProfile(service, tx, w.project, w.kind, w.runner), w.pr, now);
        await tx`update screen_waits set stage = 'starting', thread_id = ${s.place.originThread}, started_ms = ${now} where wait_id = ${w.id}`;
        await announce(tx, service, w.project, w.id, "starting");
        return s;
      });
    } catch (e) {
      await setStage(service, team, w.project, w.id, "failed", (e as ToolError).message);
      continue;
    }
    if (!start) continue;
    taken.set(w.runner, used + 1);
    served += 1;
    void opening(service, team, w.id, start, w.pr, undefined);
  }
  return served;
}

/** What a screen nothing held any more says once `handBackIdle` ends it. */
export const UNHELD_NOTE = "it was left taken over, and nothing held it any more, so fleetd ended it";

/**
 * Hands back to its agent each agent's screen a person took over and left: no input from them for IDLE_MS since they
 * took it (`browser_sessions.person_ms`). Its agent's own idle end then ends one it no longer drives, as the broker
 * ends any screen no step touched; while a person drives it, none does. One whose machine doesn't confirm the hand
 * back is held by nothing any more (its computer is gone): it ends here, rather than showing live, waiting
 * for a page, with nobody to end it. A machine offline now is tried again at the next minute. Returns how many.
 */
export async function handBackIdle(service: Service, team: string): Promise<number> {
  const now = service.clock.now();
  const left = await service.db.transaction(team, async (tx) => {
    const rows = await tx<{ data: BrowserSession }[]>`
      select b.data from browser_sessions b
      where b.state = 'live' and b.data ->> 'control' = 'human' and coalesce(b.person_ms, b.started_ms) <= ${now - IDLE_MS}
        and not exists (select 1 from session_places p where p.session_id = b.session_id and p.person_id is not null)`;
    return await Promise.all(rows.map(async (r) => ({ session: r.data, runner: await runsOn(tx, r.data) })));
  });
  let handed = 0;
  for (const { session, runner } of left) {
    try {
      await changeControl(service, team, session, runner, "agent", "handing_back", "fleetd");
    } catch (e) {
      if (!(e instanceof ToolError) || e.code !== "failed") {
        console.warn(`idle screen ${session.sessionId} not handed back: ${(e as Error).message}`);
        continue;
      }
      await service.db.transaction(team, async (tx) => {
        const s = await getOn(tx, session.sessionId, true);
        if (s?.state === "live" && s.control === "human") await save(tx, service, { ...s, control: "agent", state: "lost", endedAt: isoMs(service.clock.now()), note: UNHELD_NOTE });
      });
    }
    handed += 1;
  }
  return handed;
}

/** Ends people's screens with no input from them for IDLE_MS (or since they started); returns how many it ended. */
export async function endIdle(service: Service, team: string): Promise<number> {
  const now = service.clock.now();
  const idle = await service.db.transaction(team, async (tx) => {
    const rows = await tx<{ session_id: string }[]>`
      select p.session_id from session_places p join browser_sessions b on b.session_id = p.session_id
      where p.person_id is not null and p.hosted = 1 and p.ended_ms is null and b.state = 'live'
        and greatest(coalesce(p.input_ms, 0), p.started_ms) <= ${now - IDLE_MS}`;
    const out: BrowserSession[] = [];
    for (const r of rows) {
      const s = await getOn(tx, r.session_id);
      if (s) out.push(s);
    }
    return out;
  });
  let ended = 0;
  for (const s of idle) {
    try {
      await end(service, team, s);
      serveSoon(service, team);
      ended += 1;
    } catch (e) {
      console.warn(`idle screen ${s.sessionId} not ended: ${(e as ToolError).message}`);
    }
  }
  return ended;
}

/**
 * Whether the team has a person's screen live (or starting), a person waiting, or a screen a person took over: the
 * screens' loop runs while it does.
 * A place whose screen ended by itself (recorded, lost) counts no more, though its row stays until it is pruned.
 */
export async function screensBusy(tx: Tx, now: number): Promise<boolean> {
  const [row] = await tx<{ busy: boolean }[]>`
    select exists (select 1 from session_places p where p.person_id is not null and p.hosted = 1 and p.ended_ms is null
        and ((p.session_id is null and p.started_ms > ${now - START_MS})
          or exists (select 1 from browser_sessions b where b.session_id = p.session_id and b.state = 'live')))
      or exists (select 1 from screen_waits where since_ms > ${now - WAIT_MS})
      or exists (select 1 from browser_sessions where state = 'live' and data ->> 'control' = 'human') as busy`;
  return row?.busy === true;
}

/**
 * A slot may have freed (a screen ended): the line is served now, off the call, as the hub serves it on the event
 * rather than at the minute's job. Its failure waits for the job.
 */
export function serveSoon(service: Service, team: string): void {
  void viewing(bySystem("the line for a computer's screens is every bot's"), () => serveWaits(service, team)).catch((e) => console.warn(`people's waits for screens not served: ${(e as Error).message}`));
}
