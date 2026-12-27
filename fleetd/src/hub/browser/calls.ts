// `browser_session`, `browser_recording_part` and `browser_takeover`: the node
// reports a session of one of its agents and uploads its recording, as lead calls in that session's name, so the hub
// files them under the session's project and task. The node never lets a process in the session send them itself.
import { mkdirSync, openSync, closeSync, ftruncateSync, writeSync, fsyncSync } from "node:fs";
import type { BrowserSession } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isoMs } from "../auth/index.ts";
import {
  RECORDING_PART_BYTES,
  type BrowserRecordingPartCall,
  type BrowserSessionCall,
  type BrowserTakeoverCall,
  type RecordingFileName,
  type ScreenDevice,
} from "../../shared/screens_wire.ts";
import type { Hub } from "../api/hub.ts";
import { opener } from "../machine_roles/screens.ts";
import { isPhoneSession } from "../machine_roles/places.ts";
import { isSessionId, partCall, sessionCall, takeoverCall } from "./check.ts";
import { live, runsOn } from "./live.ts";
import type { HostedCaller, LeadCaller } from "../lead_calls/types.ts";
import { leadCalls } from "../lead_calls/index.ts";
import {
  announce,
  deleteAside,
  dirOf,
  endedAskingOf,
  filePath,
  get,
  getOn,
  GONE_NOTE,
  LEAD_ENDED_NOTE,
  putOn,
  save,
  saveAsking,
  setAside,
  storedBytes,
} from "./store.ts";

export const OPS = ["browser_session", "browser_recording_part", "browser_takeover"] as const;

export function registerLeadCalls(hub: Hub): void {
  const calls = leadCalls(hub);
  for (const op of OPS) calls.register(op, (caller, call) => answer(hub, caller, call));
  calls.setScreens((machineId, threadId, sessionId, finishing) => heldBy(hub, machineId, threadId, sessionId, finishing));
}

/**
 * The agent screen `sessionId` was opened for, while it is unfinished on `machineId` under `threadId`: its session
 * keeps reporting it after that session stopped being its project's lead.
 */
function heldBy(hub: Hub, machineId: string, threadId: string, sessionId: string, finishing: boolean): HostedCaller | undefined {
  const s = get(hub, sessionId);
  if (!s || s.threadId !== threadId) return undefined;
  const closing = finishing && s.state === "lost" && s.note === LEAD_ENDED_NOTE && s.machineId === machineId;
  if (s.state !== "live" && s.state !== "uploading" && !closing) return undefined;
  const sameMachine =
    s.projectRef.machineId === machineId ||
    hub.db.conn
      .query("SELECT 1 FROM leads WHERE machine_id = ? AND project_id = ? AND coalesce(thread_machine, machine_id) = ? LIMIT 1")
      .get(s.projectRef.machineId, s.projectRef.projectId, machineId) !== null ||
    hub.db.conn
      .query("SELECT 1 FROM threads WHERE machine_id = ? AND thread_id = ? LIMIT 1")
      .get(machineId, threadId) !== null;
  if (!sameMachine) return undefined;
  return { projectRef: s.projectRef, agent: s.taskId === undefined ? { kind: "lead" } : { kind: "task", taskId: s.taskId }, threadId };
}

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);

async function answer(hub: Hub, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (caller.agent.kind === "person") {
    throw new ToolError("forbidden", "A browser session belongs to an agent's session, and this call comes from none.");
  }
  // Decoded as the contract has it before anything else: its session id names a folder on the hub's disk.
  switch (call.op) {
    case "browser_session":
      return session(hub, caller, sessionCall(call));
    case "browser_recording_part":
      return part(hub, caller, partCall(call));
    case "browser_takeover":
      return takeover(hub, caller, takeoverCall(call));
    default:
      throw invalid(`${String(call.op)} is not a browser call.`);
  }
}

const sameProject = (s: BrowserSession, caller: LeadCaller) =>
  s.projectRef.machineId === caller.projectRef.machineId && s.projectRef.projectId === caller.projectRef.projectId;

/** The stored session, refused when it is another project's. */
function own(hub: Hub, caller: LeadCaller, id: string): BrowserSession | undefined {
  const stored = get(hub, id);
  if (stored && !sameProject(stored, caller)) {
    throw new ToolError("forbidden", `Browser session ${id} is another bot's.`);
  }
  return stored;
}

/**
 * What its browser downloaded: the node's list now, after the ones the hub had that it no longer names (a report that
 * leaves them out, a node that took the session over from another); at most DOWNLOADS_MAX.
 */
function downloadsOf(stored: BrowserSession | undefined, call: BrowserSessionCall): Pick<BrowserSession, "downloads"> {
  const now = call.downloads ?? [];
  const named = new Set(now.map((d) => d.name));
  const all = [...(stored?.downloads ?? []).filter((d) => !named.has(d.name)), ...now].slice(-DOWNLOADS_MAX);
  return all.length === 0 ? {} : { downloads: all };
}

/** The most downloads a session lists (node/browser/downloads.ts). */
const DOWNLOADS_MAX = 32;

type Written =
  | { kind: "final"; state: BrowserSession["state"] }
  | { kind: "short"; file: string; held: number; bytes: number }
  | { kind: "done"; changed: boolean; row: BrowserSession; aside: string | undefined };

async function session(hub: Hub, caller: LeadCaller, call: BrowserSessionCall) {
  const stored = own(hub, caller, call.sessionId);
  if (call.state === "expired") throw invalid("Only the workspace expires a recording.");
  const startedMs = Date.parse(call.startedAt);
  if (Number.isNaN(startedMs)) throw invalid("startedAt is not an ISO time.");
  const control = call.control ?? "agent";
  // A person's own screen: the hub placed it for them, under a thread of its own.
  const openedBy = opener(hub, caller.projectRef.machineId, call.threadId);
  // Waiting on a person only while the agent still drives a live session.
  const takeoverReason = call.state === "live" && control === "agent" ? stored?.takeoverReason : undefined;
  const next: BrowserSession = {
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
    ...downloadsOf(stored, call),
    ...(call.note === undefined ? {} : { note: call.note }),
    ...(openedBy === undefined ? {} : { openedBy }),
    ...(isPhoneSession(hub.db.conn, call.sessionId) ? { phone: true } : {}),
    ...deviceOf(call.device),
    // Which device it is holds for the session's life: the node's last reports (ended, uploading) name no device, and
    // a replay without it drew an iPad Pro in an iPhone Duo's frame (its picture is nearly the Duo cover's shape).
    ...(call.device === undefined && stored?.model !== undefined ? { model: stored.model } : {}),
  };
  // Read, checked and written in one transaction: the node's reports race (its end report and its upload's), and one
  // that read the row before another made it final must not undo it.
  const written: Written = hub.db.transaction((c) => {
    const now = getOn(c, next.sessionId);
    if (next.state === "live" && now?.state === "lost" && now.note === LEAD_ENDED_NOTE) return { kind: "final", state: now.state };
    if (now && (now.state === "recorded" || now.state === "expired")) return { kind: "final", state: now.state };
    if (next.state === "recorded") {
      for (const entry of next.files ?? []) {
        const held = storedBytes(hub, next.sessionId, entry.file as RecordingFileName);
        if (held !== entry.bytes) return { kind: "short", file: entry.file, held, bytes: entry.bytes };
      }
    }
    // Whether the person was asked to take it over is the hub's to keep, whatever the node reports: read here, as a
    // takeover written since `stored` was read would be lost otherwise.
    const asked = now?.asked ?? stored?.asked;
    // Ended while its agent still asked for a person: kept, as `asked` is, for its card to say so and offer to ask again.
    const endedAsking =
      next.state === "live" ? undefined : (now?.endedAsking ?? (now ? endedAskingOf(now, hub.clock.now()).endedAsking : undefined));
    const row: BrowserSession = { ...next, ...(asked === undefined ? {} : { asked }), ...(endedAsking === undefined ? {} : { endedAsking }) };
    putOn(c, row, startedMs);
    // What arrived of a recording that can't be finished is no use to anyone.
    const aside = next.state === "lost" ? setAside(hub, next.sessionId) : undefined;
    const changed =
      !now ||
      now.state !== next.state ||
      now.control !== next.control ||
      now.note !== next.note ||
      (now.credentialsFilled ?? 0) !== (next.credentialsFilled ?? 0) ||
      (now.downloads?.length ?? 0) !== (next.downloads?.length ?? 0) ||
      JSON.stringify(deviceOf(deviceIn(now))) !== JSON.stringify(deviceOf(call.device));
    return { kind: "done", changed, row, aside };
  });
  if (written.kind === "final") return { sessionId: next.sessionId, state: written.state };
  if (written.kind === "short") {
    throw invalid(
      `The workspace holds ${written.held} bytes of ${next.sessionId}'s ${written.file}, not ${written.bytes}.`,
      "upload the file again from offset 0",
    );
  }
  if (written.aside) await deleteAside(written.aside);
  live(hub).controlReported(next.sessionId, control);
  if (written.changed) announce(hub, written.row);
  return { sessionId: next.sessionId, state: next.state };
}

/**
 * A node's `browser_gone`: screen `id`, which the hub has live on `machine`, is no longer there (it ended there, or went
 * with a node that stopped or crashed, its end never reported). Lost on the hub, its card saying so (`endedAsking`
 * while it asked for a person) rather than offering a Take over nothing answers; a Take over waiting on it is told.
 * A word from any other machine than the one it runs on changes nothing.
 */
export function gone(hub: Hub, machine: string, id: string): void {
  if (!isSessionId(id)) return;
  const s = get(hub, id);
  if (!s || s.state !== "live" || runsOn(hub, s) !== machine) return;
  const now = hub.clock.now();
  const { takeoverReason: _, ...rest } = s;
  save(hub, { ...rest, state: "lost", endedAt: isoMs(now), note: GONE_NOTE, ...endedAskingOf(s, now) });
  live(hub).ended(id);
}

/** A phone screen's device as its session keeps it: only the fields its node reported. */
export function deviceOf(d: ScreenDevice | undefined): Partial<BrowserSession> {
  if (!d) return {};
  return {
    controls: d.controls,
    ...(d.model === undefined ? {} : { model: d.model }),
    ...(d.orientation === undefined ? {} : { orientation: d.orientation }),
    ...(d.fold === undefined ? {} : { fold: d.fold }),
    ...(d.folds === undefined ? {} : { folds: d.folds }),
    ...(d.appearance === undefined ? {} : { appearance: d.appearance }),
    ...(d.textSize === undefined ? {} : { textSize: d.textSize }),
  };
}

/** The device a stored session holds, as its node reported it. */
const deviceIn = (s: BrowserSession): ScreenDevice | undefined =>
  s.controls === undefined
    ? undefined
    : { model: s.model, controls: s.controls, orientation: s.orientation, fold: s.fold, folds: s.folds, appearance: s.appearance, textSize: s.textSize };

function part(hub: Hub, caller: LeadCaller, call: BrowserRecordingPartCall) {
  const id = call.sessionId;
  const stored = own(hub, caller, id);
  if (!stored) {
    throw new ToolError("not_found", `No browser session ${id}.`, "report the session with browser_session first");
  }
  if (stored.state !== "live" && stored.state !== "uploading") {
    throw invalid(`Browser session ${id} is ${stored.state}: its recording takes no more pieces.`);
  }
  if (typeof call.dataB64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(call.dataB64) || call.dataB64.length % 4 !== 0) {
    throw invalid("dataB64 is not base64.");
  }
  const data = Buffer.from(call.dataB64, "base64");
  if (data.length > RECORDING_PART_BYTES) {
    throw invalid(`A piece is at most ${RECORDING_PART_BYTES} bytes; this one is ${data.length}.`);
  }
  const held = storedBytes(hub, id, call.file);
  const offset = call.offset;
  if (offset > held) {
    throw invalid(
      `The workspace holds ${held} bytes of ${id}'s ${call.file}; a piece at ${offset} would leave a gap.`,
      `send the piece at offset ${held}`,
    );
  }
  try {
    mkdirSync(dirOf(hub, id), { recursive: true });
    const fd = openSync(filePath(hub, id, call.file), "a+");
    try {
      // A piece sent again after a lost answer replaces what it wrote the first time.
      ftruncateSync(fd, offset);
      writeSync(fd, data, 0, data.length, offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    console.error(`browser recording of ${id} not written:`, e);
    throw new ToolError("failed", "The workspace could not write that piece.", "try again shortly");
  }
  return { sessionId: id, file: call.file, bytes: offset + data.length };
}

/** An agent's `request_takeover`: the session waits on a person until one takes control or it ends. */
function takeover(hub: Hub, caller: LeadCaller, call: BrowserTakeoverCall) {
  const id = call.sessionId;
  const session = own(hub, caller, id);
  if (!session) throw new ToolError("not_found", `No browser session ${id}.`);
  if (session.state !== "live") throw invalid(`Browser session ${id} is ${session.state}: nobody can take it over.`);
  // Kept past the takeover and the screen's end (contracts `asked`). Asking again while it still asks keeps when that
  // ask began, so its card in the chat stays put; a new ask (the first, or after the person took it and handed it
  // back) begins now, so its card comes under the latest messages, where the person reads.
  const at = session.takeoverReason !== undefined && session.asked !== undefined ? session.asked.at : isoMs(hub.clock.now());
  const asked = { at, reason: call.reason };
  if (session.control === "agent") saveAsking(hub, { ...session, takeoverReason: call.reason, asked });
  return { sessionId: session.sessionId, state: session.state };
}
