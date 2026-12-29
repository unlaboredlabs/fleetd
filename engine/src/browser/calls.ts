// `browser_session`, `browser_recording_part` and `browser_takeover` (the hub's hub/browser/calls.ts): the node reports
// a session of one of its agents (with what its browser downloaded, kept across its reports) and uploads its
// recording, as lead calls in that session's name, so they are filed under the session's project and task. The node
// never lets a process in the session send them itself.
//
// Lead calls reach the service as the machine link's `lead_call`, which the leads area answers by op: it hands
// these to `LEAD_CALLS`. The hub reads, checks and writes a report in one transaction against its other reports;
// here the session's row is taken for update first, so a piece of its recording and its end report never cross.
import type { BrowserSession } from "fleetd/contracts";
import { isSessionId, partCall, sessionCall, takeoverCall } from "fleetd/hub/browser/check";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import {
  type BrowserRecordingPartCall,
  type BrowserSessionCall,
  type BrowserTakeoverCall,
  RECORDING_FILES,
  type ScreenDevice,
  RECORDING_PART_BYTES,
  type SessionRouteCall,
  type SessionStepCall,
} from "fleetd/shared/screens_wire";
import type { PersonRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import type { Service, Tx } from "../area.ts";
import { isPhoneSession } from "../machines/places.ts";
import { getPerson } from "../people/store.ts";
import { route, step } from "./hosting.ts";
import { serveSoon } from "./screens.ts";
import { loops } from "./jobs.ts";
import { objects, putThen } from "../artifacts/objects.ts";
import { announce, dropRecording, endedAskingOf, getOn, GONE_NOTE, heldBytes, LEAD_ENDED_NOTE, pieceOf, pieceRows, putOn, runsOn, save } from "./store.ts";

export const OPS = ["browser_session", "browser_recording_part", "browser_takeover", "session_route", "session_step"] as const;

/** A lead call this area answers: in the team of the machine that made it, for the agent the link found. */
export type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);

/**
 * When the session's agent began asking a person to take it over, and why (the hub's `asked`): where the chat's one
 * card for it goes while it asks. Asked again while still asking, it keeps when and takes the newest why; asked anew
 * after a person had it, it starts again, so the card comes at the bottom. Kept through a takeover and its end. A
 * screen that never asked has none, and the app puts nothing of it in the chat: it lists a live one in the pill over
 * the composer. Typed here, as the package's BrowserSession doesn't name it.
 */
type Asked = { readonly at: string; readonly reason: string };
type Kept = BrowserSession & { readonly asked?: Asked };

const sameProject = (s: BrowserSession, caller: LeadCaller) => s.projectRef.machineId === caller.projectRef.machineId && s.projectRef.projectId === caller.projectRef.projectId;

/** The stored session, refused when it is another project's. */
async function own(tx: Tx, caller: LeadCaller, id: string, lock = false): Promise<Kept | undefined> {
  const stored: Kept | undefined = await getOn(tx, id, lock);
  if (stored && !sameProject(stored, caller)) throw new ToolError("forbidden", `Browser session ${id} is another bot's.`);
  return stored;
}

function agentOnly(caller: LeadCaller): void {
  if (caller.agent.kind === "person") throw new ToolError("forbidden", "A browser session belongs to an agent's session, and this call comes from none.");
}

/** The person who opened the session reporting under `thread` themselves; undefined for an agent's session. */
export async function opener(tx: Tx, machine: string, thread: string): Promise<PersonRef | undefined> {
  const [row] = await tx<{ person_id: string }[]>`
    select person_id from session_places where origin_machine = ${machine} and origin_thread = ${thread} and person_id is not null limit 1`;
  if (!row) return undefined;
  const found = await getPerson(tx, row.person_id);
  return { personId: row.person_id, name: found?.name ?? "A person" };
}

async function session(service: Service, team: string, caller: LeadCaller, call: BrowserSessionCall) {
  if (call.state === "expired") throw invalid("Only fleetd expires a recording.");
  const startedMs = Date.parse(call.startedAt);
  if (Number.isNaN(startedMs)) throw invalid("startedAt is not an ISO time.");
  const control = call.control ?? "agent";
  const { clock } = service;
  const { freed, ...answer } = await service.db.transaction(team, async (tx) => {
    const now = await own(tx, caller, call.sessionId, true);
    if (now?.state === "lost" && now.note === LEAD_ENDED_NOTE && call.state === "live") return { sessionId: call.sessionId, state: now.state, freed: false };
    if (now && (now.state === "recorded" || now.state === "expired")) return { sessionId: call.sessionId, state: now.state, freed: false };
    // A person's own screen: the service placed it for them, under a thread of its own.
    const openedBy = await opener(tx, caller.projectRef.machineId, call.threadId);
    // Waiting on a person only while the agent still drives a live session.
    const takeoverReason = call.state === "live" && control === "agent" ? now?.takeoverReason : undefined;
    const next: Kept = {
      sessionId: call.sessionId,
      projectRef: caller.projectRef,
      kind: call.kind ?? "browser",
      threadId: call.threadId,
      ...(caller.agent.kind === "task" ? { taskId: caller.agent.taskId } : {}),
      purpose: call.purpose,
      state: call.state,
      control,
      startedAt: call.startedAt,
      ...(call.endedAt === undefined ? {} : { endedAt: call.endedAt }),
      files: call.files ?? [],
      ...(takeoverReason === undefined ? {} : { takeoverReason }),
      credentialsFilled: call.credentialsFilled ?? 0,
      ...downloadsOf(now, call),
      ...(call.note === undefined ? {} : { note: call.note }),
      ...(openedBy === undefined ? {} : { openedBy }),
      // A lend of a Mac's real iPhone: the Phone tab shows it, not Screens.
      ...((await isPhoneSession(tx, call.sessionId)) ? { phone: true } : {}),
      ...deviceOf(call.device),
      // The node's report never says it: carried over from the row, as the takeover call wrote it.
      ...(now?.asked === undefined ? {} : { asked: now.asked }),
      // Ended while its agent still asked for a person: kept, as `asked` is, for its card to say so and offer to ask again.
      ...(call.state === "live" || !now ? {} : (now.endedAsking === undefined ? endedAskingOf(now, clock.now()) : { endedAsking: now.endedAsking })),
    };
    if (next.state === "recorded") {
      for (const entry of next.files ?? []) {
        const held = await heldBytes(tx, next.sessionId, entry.file);
        if (held !== entry.bytes) {
          throw invalid(`fleetd holds ${held} bytes of ${next.sessionId}'s ${entry.file}, not ${entry.bytes}.`, "upload the file again from offset 0");
        }
      }
    }
    // Where it runs: the reporting node's machine, which is its agent's (or the runner hosting it for one elsewhere).
    await putOn(tx, next, startedMs, caller.via);
    // A person took it over: their clock starts now, and the minute's loop hands it back if they leave it (./screens.ts).
    if (next.state === "live" && next.control === "human" && now?.control !== "human") {
      await tx`update browser_sessions set person_ms = ${clock.now()} where session_id = ${next.sessionId}`;
      await loops(tx);
    } else if (now?.control === "human" && next.control !== "human" && next.taskId === undefined && !next.openedBy && next.kind === "browser") {
      await tx`update browser_sessions set person_ms = null where session_id = ${next.sessionId}`;
    }
    // What arrived of a recording that can't be finished is no use to anyone.
    if (next.state === "lost") await dropRecording(tx, objects(service, team, tx), next.sessionId);
    const changed =
      !now ||
      now.state !== next.state ||
      now.control !== next.control ||
      now.note !== next.note ||
      (now.credentialsFilled ?? 0) !== (next.credentialsFilled ?? 0) ||
      (now.downloads?.length ?? 0) !== (next.downloads?.length ?? 0) ||
      JSON.stringify(deviceOf(deviceIn(now))) !== JSON.stringify(deviceOf(call.device));
    if (changed) await announce(tx, service, next);
    if (!now) await loops(tx);
    return { sessionId: next.sessionId, state: next.state, freed: now?.state === "live" && next.state !== "live" };
  });
  // A live screen ended: its slot is free, for the next person waiting for one.
  if (freed) serveSoon(service, team);
  return answer;
}

/**
 * A node's `browser_gone` (the hub's `gone`): screen `id`, live here on `machine`, is no longer there (it ended there,
 * or went with a node that stopped or crashed, its end never reported). Lost here, its card saying so (`endedAsking`
 * while it asked for a person) rather than offering a Take over nothing answers; a Take over waiting on it reads the
 * row again at this write's event and is told (./tools.ts `changeControl`). A word from any other machine than the one
 * it runs on changes nothing.
 */
export async function gone(service: Service, team: string, machine: string, id: string): Promise<void> {
  if (!isSessionId(id)) return;
  const { clock } = service;
  const freed = await service.db.transaction(team, async (tx) => {
    const s = await getOn(tx, id, true);
    if (!s || s.state !== "live" || (await runsOn(tx, s)) !== machine) return false;
    const now = clock.now();
    const { takeoverReason: _, ...rest } = s;
    if (!(await save(tx, service, { ...rest, state: "lost", endedAt: isoMs(now), note: GONE_NOTE, ...endedAskingOf(s, now) }))) return false;
    // What arrived of its recording can't be finished now.
    await dropRecording(tx, objects(service, team, tx), id);
    return true;
  });
  // Its slot is free, for the next person waiting for one.
  if (freed) serveSoon(service, team);
}

/** The most downloads a session lists (the hub's DOWNLOADS_MAX, its node's node/browser/downloads.ts). */
const DOWNLOADS_MAX = 32;

/**
 * What its browser downloaded (the hub's `downloadsOf`): the node's list now, after the ones the session had that it no
 * longer names (a report that leaves them out, a node that took the session over from another); at most DOWNLOADS_MAX.
 */
function downloadsOf(stored: BrowserSession | undefined, call: BrowserSessionCall): Pick<BrowserSession, "downloads"> {
  const now = call.downloads ?? [];
  const named = new Set(now.map((d) => d.name));
  const all = [...(stored?.downloads ?? []).filter((d) => !named.has(d.name)), ...now].slice(-DOWNLOADS_MAX);
  return all.length === 0 ? {} : { downloads: all };
}

/** A phone screen's device as its session keeps it: only the fields its node reported (the hub's `deviceOf`). */
export function deviceOf(d: ScreenDevice | undefined): Partial<BrowserSession> {
  if (!d) return {};
  return {
    controls: d.controls,
    ...(d.orientation === undefined ? {} : { orientation: d.orientation }),
    ...(d.fold === undefined ? {} : { fold: d.fold }),
    ...(d.folds === undefined ? {} : { folds: d.folds }),
    ...(d.appearance === undefined ? {} : { appearance: d.appearance }),
  };
}

/** The device a stored session holds, as its node reported it. */
const deviceIn = (s: BrowserSession): ScreenDevice | undefined =>
  s.controls === undefined ? undefined : { controls: s.controls, orientation: s.orientation, fold: s.fold, folds: s.folds, appearance: s.appearance };

async function part(service: Service, team: string, caller: LeadCaller, call: BrowserRecordingPartCall) {
  const id = call.sessionId;
  if (typeof call.dataB64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(call.dataB64) || call.dataB64.length % 4 !== 0) throw invalid("dataB64 is not base64.");
  const data = Buffer.from(call.dataB64, "base64");
  if (data.length > RECORDING_PART_BYTES) throw invalid(`A piece is at most ${RECORDING_PART_BYTES} bytes; this one is ${data.length}.`);
  const offset = call.offset;
  /** Whether the session takes this piece now: its own, live or uploading, and the piece leaving no gap. */
  const takes = async (tx: Tx) => {
    const stored = await own(tx, caller, id, true);
    if (!stored) throw new ToolError("not_found", `No browser session ${id}.`, "report the session with browser_session first");
    if (stored.state !== "live" && stored.state !== "uploading") throw invalid(`Browser session ${id} is ${stored.state}: its recording takes no more pieces.`);
    const held = await heldBytes(tx, id, call.file);
    if (offset > held) throw invalid(`fleetd holds ${held} bytes of ${id}'s ${call.file}; a piece at ${offset} would leave a gap.`, `send the piece at offset ${held}`);
  };
  // Looked at first, so a piece it won't take is never written; then written with no transaction open, and its row
  // in one that looks again under the session's row, where a refusal takes the object back.
  await service.db.transaction(team, takes);
  try {
    return await putThen(service, team, [{ path: pieceOf(id, call.file, offset), data, type: RECORDING_FILES[call.file].mime }], async (tx) => {
      await takes(tx);
      await pieceRows(tx, objects(service, team, tx), id, call.file, offset, data.length);
      return { sessionId: id, file: call.file, bytes: offset + data.length };
    });
  } catch (e) {
    if (e instanceof ToolError) throw e;
    console.error(`browser recording of ${id} not written: ${(e as Error).message}`);
    throw new ToolError("failed", "fleetd could not write that piece.", "try again shortly");
  }
}

/** An agent's `request_takeover`: the session waits on a person until one takes control or it ends. */
async function takeover(tx: Tx, service: Service, caller: LeadCaller, call: BrowserTakeoverCall) {
  const id = call.sessionId;
  const session = await own(tx, caller, id, true);
  if (!session) throw new ToolError("not_found", `No browser session ${id}.`);
  if (session.state !== "live") throw invalid(`Browser session ${id} is ${session.state}: nobody can take it over.`);
  if (session.control === "agent") {
    // Still asking (a person never had it since): the same ask, so its card stays put. Else a new ask, at the bottom.
    const at = session.takeoverReason !== undefined && session.asked !== undefined ? session.asked.at : isoMs(service.clock.now());
    const asked: Asked = { at, reason: call.reason };
    const next: Kept = { ...session, takeoverReason: call.reason, asked };
    await save(tx, service, next, true);
  }
  return { sessionId: session.sessionId, state: session.state };
}

/** The lead calls this area answers, by op: decoded as the contract has it before anything else. */
export const LEAD_CALLS: Readonly<Record<(typeof OPS)[number], LeadCallHandler>> = {
  browser_session: async (service, team, caller, call) => {
    agentOnly(caller);
    return await session(service, team, caller, sessionCall(call));
  },
  browser_recording_part: async (service, team, caller, call) => {
    agentOnly(caller);
    return await part(service, team, caller, partCall(call));
  },
  browser_takeover: async (service, team, caller, call) => {
    agentOnly(caller);
    const checked = takeoverCall(call);
    return await service.db.transaction(team, (tx) => takeover(tx, service, caller, checked));
  },
  // An agent's session tool call, placed and sent to the machine that runs its session (./hosting.ts).
  session_route: async (service, team, caller, call) => await route(service, team, caller, call as unknown as SessionRouteCall),
  session_step: async (service, team, caller, call) => await step(service, team, caller, call as unknown as SessionStepCall),
};
