// `session_route` and `session_step` (the hub's hub/machine_roles/calls.ts): an agent's session tool call, which its
// node hands over as a lead call. A `session_start` is placed: one placed on the agent's own machine goes back to its
// node to answer (`here`), one placed elsewhere goes to the runner's node as `session_host`, as do the agent's later
// calls for that session. The node never lets a process in the session send them itself.
//
// The hub holds the call while the runner answers, in its one process. Here the call holds no transaction meanwhile
// (a start may take 90 s): it writes the place, asks the runner through the link from whichever instance holds it,
// and writes what came back, each in a short transaction of its own.
import { type Place, place, newKey, newRelayToken, able, free } from "fleetd/hub/machine_roles/placement";
import { hashToken } from "fleetd/hub/machine_roles/relay_rules";
import { CALL_WAIT, CANCEL_WAIT, DEVICE_WAIT, START_WAIT } from "fleetd/hub/machine_roles/screen_rules";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { ProjectRef, SessionHost } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import {
  type BrowserCallFrame,
  type BrowserResultFrame,
  CAP_SESSION_SEAL,
  IOS_GONE,
  type SessionRouteCall,
  type SessionRouteResult,
  type SessionStepCall,
} from "fleetd/shared/screens_wire";
import { afterCommit, byBot, numberOf, type Service, type Tx, viewing } from "../area.ts";
import { machineBoxKey } from "../link/area.ts";
import { remoteOn } from "../machines/area.ts";
import { agentsMacs, macFor, noMac, theMac } from "../machines/mac.ts";
import { homeOnly, outsideHome, ownMachinesOnly, requireHome } from "../machines/own.ts";
import { dropPlace, endPlace, insertPlace, isAgentsMac, openHosted, setSession, slots } from "./places.ts";
import { seams } from "./seams.ts";
import { endLeadBrowsers, getOn, runsOn, tellNodes } from "./store.ts";
import { settingsPath } from "../settings_path.ts";

/** A runner may have filled or ended a browser while the agent was offline. The node closes any remote
 * missing from this list, even if the recording of its end has since been pruned. */
export function activeBrowserPolicies(tx: Tx, origin: string) {
  return tx<{ sessionId: string; sealed: boolean | null }[]>`
    select p.session_id as "sessionId", (b.data ->> 'credentialsFilled')::numeric > 0 as sealed
      from session_places p left join browser_sessions b on b.session_id = p.session_id
     where p.origin_machine = ${origin} and p.hosted = 1 and p.relay_hash is not null and p.ended_ms is null
       and (b.state is null or b.state = 'live')`;
}

/** `kind ios` while no Mac machine is online for agents: iOS simulators run nowhere else (the hub's NO_MAC). */
export const NO_MAC = "iOS simulators run on a Mac machine, and this team has none online for agents.";
export const NO_MAC_FIX =
  `do without it and say so in your result: an admin adds a Mac in ${settingsPath()} › Machines (the plus, then A Mac for agents), or brings the team's Mac back online with Agents may use this Mac on`;

/** Sends a session call to the runner's node, for the session it hosts under `key`, and brings back its answer. */
export async function hostSession(
  service: Service,
  team: string,
  runner: string,
  key: string,
  frame: BrowserCallFrame,
  sealed: string | undefined,
  project: string | undefined,
  waitMs: number,
): Promise<BrowserResultFrame> {
  const id = `host-${newKey().slice(1, 13)}`;
  const answer = await seams(service).machines.request(
    team,
    runner,
    { t: "session_host", id, hostKey: key, frame, ...(sealed === undefined ? {} : { sealed }), ...(project === undefined ? {} : { project }) },
    waitMs,
  );
  return answer.frame as BrowserResultFrame;
}

const here = (machine: string): SessionRouteResult => ({ runner: machine, here: true });
const relayed = (runner: string, answer: BrowserResultFrame): SessionRouteResult => ({ runner, here: false, answer });

const agentsOnly = (caller: LeadCaller) => {
  if (caller.agent.kind === "person" || caller.agent.kind === "memory_refresh") {
    throw new ToolError("forbidden", "A session belongs to an agent's session, and this call comes from none.");
  }
};

/** Sends the call to the runner's node, for the session it hosts under the place's key. */
async function forward(service: Service, team: string, p: Place, frame: BrowserCallFrame, sealed: string | undefined, waitMs: number): Promise<BrowserResultFrame> {
  // The runner knows the session by its key alone.
  const { threadId: _, ...bare } = frame;
  try {
    return await hostSession(service, team, p.runner, p.key, bare, sealed, undefined, waitMs);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError(
      "failed",
      `${p.runner}, where this session runs, did not answer: ${(e as Error).message}.`,
      "try again shortly; if it keeps failing, do without the session and say so in your result",
    );
  }
}

/** Ends a start on its runner, best effort, and frees its slot: a session nobody will drive. */
export async function cancel(service: Service, team: string, p: Place): Promise<void> {
  const end: BrowserCallFrame = { id: "cancel", cwd: "/", call: { op: "session_end" } };
  try {
    await hostSession(service, team, p.runner, p.key, end, undefined, undefined, CANCEL_WAIT);
  } catch (e) {
    console.warn(`cancelled session start not ended on its runner: ${(e as Error).message}`);
  }
  await service.db.transaction(team, (tx) => dropPlace(tx, p.key));
}

export async function endAwaySessions(tx: Tx, service: Service, bot: ProjectRef): Promise<void> {
  const places = await tx<{ place_id: string; runner_id: string }[]>`update session_places set ended_ms = ${service.clock.now()}, relay_hash = null
    where origin_machine = ${bot.machineId} and project_id = ${bot.projectId} and runner_id <> ${bot.machineId}
      and hosted = 1 and person_id is null and sim = 0 and ended_ms is null returning place_id, runner_id`;
  for (const place of places) afterCommit(tx, (_db, team) => {
    const end: BrowserCallFrame = { id: "end", cwd: "/", call: { op: "session_end" } };
    void viewing(byBot(bot), () => hostSession(service, team, place.runner_id, place.place_id, end, undefined, undefined, CANCEL_WAIT))
      .catch(() => console.warn(`Could not end the bot's screen on ${place.runner_id}.`));
  });
}

/** Whether the task tries its PR's app on a desktop (../train/screens.ts). */
async function checksScreens(tx: Tx, taskId: string | undefined): Promise<boolean> {
  if (taskId === undefined) return false;
  const [row] = await tx`select 1 from tasks where n = ${numberOf("T", taskId) ?? 0} and data -> 'screens' is not null`;
  return row !== undefined;
}

/**
 * The machines a whole-Mac session may go to: the agents' Mac alone, the machine the workspace gave that role. From
 * fleetd's computers, the one the `mac` calls go to; from a machine of the team's, each that holds the role. With none,
 * the refusal the `mac` calls give, which names a Mac that offers to be it.
 */
async function macsFor(tx: Tx, hosted: boolean, origin: string): Promise<string[]> {
  if (hosted) return [(await theMac(tx, origin)).machineId];
  const macs = await agentsMacs(tx);
  if (macs.length === 0) throw await noMac(tx);
  return macs;
}

export async function route(service: Service, team: string, caller: LeadCaller, call: SessionRouteCall): Promise<SessionRouteResult> {
  agentsOnly(caller);
  const taskId = caller.agent.kind === "task" ? caller.agent.taskId : undefined;
  const thread = call.frame?.threadId;
  if (!thread) throw new ToolError("invalid", "frame.threadId: the agent's session the call is for.");
  const host: SessionHost = call.host ?? "browser";
  const hostedMac = host === "mac" && (caller.via ?? caller.projectRef.machineId) === RUNNER_ID;
  const now = service.clock.now();
  const db = service.db;
  const bot = caller.projectRef;
  const [open, pinned] = await db.transaction(team, (tx) => Promise.all([openHosted(tx, bot.machineId, thread, now), ownMachinesOnly(tx, bot)]));
  const origin = hostedMac ? RUNNER_ID : pinned ? caller.via ?? bot.machineId : bot.machineId;
  const op = call.frame.call.op;
  if (pinned && op !== "session_end" && (bot.machineId === RUNNER_ID || (op !== "session_start" && (open?.runner ?? origin) !== bot.machineId))) {
    throw new ToolError("forbidden", homeOnly(bot));
  }
  if (op !== "session_start") {
    const leadEnd = op === "session_end" && caller.agent.kind === "lead" && caller.threadId === thread;
    if (leadEnd && open?.sessionId) {
      const session = await db.transaction(team, (tx) => getOn(tx, open.sessionId!));
      if (session?.kind === "browser" && session.control === "human") throw new ToolError("invalid", "A person has control of the browser.");
    }
    if (leadEnd && !open) {
      const ended = await db.transaction(team, async (tx) => {
        const [screen] = await endLeadBrowsers(tx, service, { ...bot, threadId: thread });
        if (!screen) return;
        await tellNodes(tx, service.clock, team, seams(service));
        return { runner: await runsOn(tx, screen), sessionId: screen.sessionId };
      });
      if (ended) {
        const { runner, sessionId } = ended;
        const message = `Ended the previous lead's browser screen ${sessionId} in the workspace.`;
        return relayed(runner, { id: call.frame.id, result: { op, kind: "browser", sessionId, message } });
      }
    }
    // Not one the service placed elsewhere: the agent's own node has it, or nobody does.
    if (!open) return here(origin);
    // The agents' Mac never gets a 1Password value: it hosts no browser, and a fill is refused before it goes.
    if (op === "fill_credential" && (await db.transaction(team, (tx) => isAgentsMac(tx, open.runner)))) {
      throw new ToolError("forbidden", `${open.runner} is the agents' Mac, which never gets a 1Password value.`, "Sign in on a browser session of your own machine, never on the agents' Mac.");
    }
    // A fill carries the value the agent's node read, sealed to this session's runner: passed on as it is.
    const sealed = call.sealed?.runner === open.runner ? call.sealed.dataB64 : undefined;
    let answer: BrowserResultFrame | undefined;
    let failure: unknown;
    try {
      answer = await forward(service, team, open, call.frame, sealed, op === "device" ? DEVICE_WAIT : CALL_WAIT);
    } catch (e) {
      failure = e;
    }
    // Ended, or no longer there to end: a runner gone offline took its session with it.
    const gone = answer ? answer.result !== undefined || answer.error?.code === "not_found" : true;
    if (op === "session_end" && gone) await db.transaction(team, (tx) => endPlace(tx, open.key, now));
    if (!answer) throw failure;
    return relayed(open.runner, answer);
  }
  if (open) {
    throw new ToolError("invalid", `Your browser session ${open.sessionId ?? "(starting)"} is open on ${open.runner}.`, "use it, or end it with session_end before starting another");
  }
  const candidates = await slots(service, team);
  const { remote, macs } = await db.transaction(team, async (tx) => ({
    macs: host === "mac" ? await macsFor(tx, hostedMac, origin) : undefined,
    // Across machines only from an agent's node that seals its session's secrets to the runner; Android stays on the
    // agent's own machine because agent-device and adb drive a local emulator, never one on another machine. A check on
    // screens stays too: its app is built and started where its files are, and any other desktop opens without it.
    remote: host !== "android" && !(await checksScreens(tx, taskId)) && (await remoteOn(tx)) && ((await seams(service).machines.link(tx, origin))?.capabilities.includes(CAP_SESSION_SEAL) ?? false),
  }));
  // Never on fleetd's computers for an agent on a machine of the team's: they open a person's screen there, and nothing
  // joins an agent's driver to it (no `relay_dial`), so its browser would open and no command would reach it.
  const all = candidates.filter(({ machineId }) =>
    (macs === undefined || macs.includes(machineId)) && (!pinned || machineId === bot.machineId) && (machineId !== RUNNER_ID || origin === RUNNER_ID));
  // iOS simulators are a Mac machine's: `mac sim start` there, or how the team gets one while it has none.
  if (host === "ios") {
    if ((await db.transaction(team, (tx) => macFor(tx, origin))) === undefined) throw new ToolError("failed", NO_MAC, NO_MAC_FIX);
    throw new ToolError("invalid", IOS_GONE, "mac --help says the rest; fleetd docs: The agents' Mac");
  }
  let runner: string;
  if (call.sealed) {
    // The second step: the runner the first named, if it can still take the session.
    const named = call.sealed.runner;
    const ready = all.find((r) => r.machineId === named && remote && r.machineId !== origin && r.online && able(r, host, origin) && free(r) > 0);
    if (!ready) throw new ToolError("failed", `${named} can't take this session any more.`, "call session_start again");
    runner = named;
  } else {
    // With no other machine to go to, the refusal is its own machine's reason.
    runner = place(origin, host, all, remote && all.some((r) => r.machineId !== origin));
  }
  if (runner !== origin && call.sealed === undefined) {
    // The first step: nothing starts until the agent's node seals the session's secrets to the runner.
    const { key, mac } = await db.transaction(team, async (tx) => ({ key: await machineBoxKey(tx, runner), mac: await isAgentsMac(tx, runner) }));
    if (!key) throw new ToolError("failed", `${runner} has no key to seal to.`);
    return { runner, here: false, sealTo: key, ...(mac ? { relayOnly: true } : {}) };
  }
  const placed: Place = { key: newKey(), hosted: runner !== origin, runner, origin: caller.projectRef, originThread: thread, taskId, sessionId: undefined };
  await db.transaction(team, async (tx) => {
    await requireHome(tx, bot, runner === origin ? caller.via ?? runner : runner);
    await insertPlace(tx, placed, now);
  });
  if (!placed.hosted) return here(origin);
  let answer: BrowserResultFrame;
  try {
    answer = await forward(service, team, placed, call.frame, call.sealed?.dataB64, START_WAIT);
  } catch (e) {
    // No answer in time: a start that lands later is ended, and holds no slot meanwhile.
    await cancel(service, team, placed);
    throw new ToolError(
      "failed",
      `${placed.runner}, where this session runs, did not answer: ${(e as Error).message}.`,
      "try again shortly; if it keeps failing, do without the session and say so in your result",
    );
  }
  const started = answer.result?.op === "session_start" ? String(answer.result.sessionId) : undefined;
  if (started === undefined) {
    await cancel(service, team, placed);
    return relayed(placed.runner, answer);
  }
  // The agent's node's side of the session's relay: the service keeps only its hash.
  const token = newRelayToken();
  const stillLinked = await db.transaction(team, async (tx) => {
    if (await outsideHome(tx, bot, runner)) return false;
    await setSession(tx, placed.key, started, hashToken(token));
    return (await seams(service).machines.link(tx, origin)) !== undefined;
  });
  if (!stillLinked) {
    // Nobody is left to hear of it: the agent's node dropped off while it started.
    await cancel(service, team, placed);
    throw new ToolError("failed", `${origin}'s node went away while the session started on ${placed.runner}.`);
  }
  return { ...relayed(placed.runner, answer), relay: token };
}

/** `session_step`: a command of the agent's that drove its session hosted elsewhere, for the runner's recording. */
export async function step(service: Service, team: string, caller: LeadCaller, call: SessionStepCall): Promise<{ forwarded: boolean }> {
  if (caller.agent.kind === "person") throw new ToolError("forbidden", "A session belongs to an agent's session, and this call comes from none.");
  const open = await service.db.transaction(team, async (tx) => {
    const place = await openHosted(tx, caller.projectRef.machineId, call.threadId, service.clock.now());
    if (place) await requireHome(tx, caller.projectRef, place.runner);
    return place;
  });
  const forwarded = open !== undefined && (await seams(service).machines.send(team, open.runner, { t: "session_step", hostKey: open.key, item: call.item }));
  return { forwarded };
}
