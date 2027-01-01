// The lanes' vocabulary: what an agent is doing, in words. Amber is "needs you", danger only on failure words, and
// everything that is just working stays quiet.
import type { Activity } from "../../../shared/contracts";
import { changeLabel } from "../../../shared/gitHost";
import { startWait } from "../../../shared/startWait";
import type { AgentLane, AgentRole, LaneStatus } from "./contracts";
import { activityWords } from "../../src/stepWords";
import { fmtElapsed, parseMs } from "./format";
import { idleWords, queuedWords, STUCK_AFTER_MS, waitedWords } from "./waits";

export type Tone = "quiet" | "loud" | "warning" | "danger" | "success";

export const isFinal = (s: LaneStatus): boolean => s === "done" || s === "failed" || s === "cancelled";

export const isWorking = (s: LaneStatus): boolean => s === "starting" || s === "working";

export const isChecker = (role: AgentRole): boolean => role === "reviewer" || role === "verifier" || role === "qa";

type Check = Pick<AgentLane, "laneId" | "role" | "model" | "modelName" | "pr" | "status" | "startedAt">;

/** Which check a checker makes: its kind, its model and its PR; undefined for any other agent. */
const checkOf = (l: Check): string | undefined => (isChecker(l.role) && l.pr !== undefined ? [l.role, l.model ?? l.modelName, l.pr.url, l.pr.number].join(" ") : undefined);

/**
 * The lanes, without a checker whose turn ended where a newer one makes the same check: the older only waits on a job
 * it left running, and the two read as one review listed twice.
 */
export const withoutOldChecks = <T>(items: readonly T[], laneOf: (item: T) => Check): readonly T[] => {
  const newest = new Map<string, Check>();
  for (const l of items.map(laneOf)) {
    const key = checkOf(l);
    const other = key === undefined ? undefined : newest.get(key);
    if (key !== undefined && !isFinal(l.status) && (other === undefined || (l.startedAt ?? "\uffff") > (other.startedAt ?? "\uffff"))) newest.set(key, l);
  }
  return items.filter((item) => {
    const l = laneOf(item);
    const key = l.status === "idle" ? checkOf(l) : undefined;
    return key === undefined || newest.get(key) === undefined || newest.get(key)?.laneId === l.laneId;
  });
};

/** Whether a lane counted at work hasn't begun: its session still starts, or waits for a computer to start on. */
export const notBegun = (l: Pick<AgentLane, "status" | "live">): boolean => l.status === "starting" || (isWorking(l.status) && l.live?.activity?.activity.kind === "starting");

/** Whether what a lane that hasn't begun says is that no computer is free for it. */
const NO_COMPUTER = /\bat capacity\b/iu;
export const waitsForComputer = (l: Pick<AgentLane, "status" | "live">): boolean => {
  const act = l.live?.activity?.activity;
  return isWorking(l.status) && act?.kind === "starting" && NO_COMPUTER.test(act.text);
};

/**
 * One activity line: words in the UI voice, then machine text (a command, path or pattern) in mono. `thinking`
 * marks waiting on the model: true, but the quiet state; tool work is what reads loud.
 */
export interface Line {
  readonly words: string;
  readonly machine?: string;
  readonly tone: Tone;
  readonly thinking: boolean;
  /** When the wait it says began (epoch ms): `atTime` adds how long it has waited. */
  readonly since?: number | undefined;
  /** It waits on a job of its own (its checks, a deploy): past STUCK_AFTER_MS it stands out. */
  readonly ownJob?: boolean | undefined;
  /** Its computer is starting: since when (epoch ms), and how long that usually takes, as the hub measured it. */
  readonly start?: { readonly since: number; readonly usualMs?: number | undefined } | undefined;
}

/**
 * The line as it reads at `now`: a wait with how long it has lasted ("running its checks before pushing · 6 min"),
 * in the warning tone once a wait on its own job has lasted past STUCK_AFTER_MS; a computer's start with its usual
 * time ("starting its computer · usually about 40 seconds"). Any other line as it is.
 */
export const atTime = (line: Line, now: number): Line => {
  if (line.start !== undefined) {
    const wait = startWait(now - line.start.since, line.start.usualMs);
    return wait === undefined ? line : { ...line, words: `${line.words} · ${wait.words}` };
  }
  if (line.since === undefined) return line;
  const waited = now - line.since;
  const stuck = line.ownJob === true && waited > STUCK_AFTER_MS;
  return { ...line, words: `${line.words} · ${waitedWords(waited)}`, ...(stuck ? { tone: "warning" as const } : {}) };
};

/** A label's first word as the lane's line has it, lowercase, as its other words are; a name ("GitHub") keeps its case. */
const lowerFirst = (words: string): string => (/^[A-Z][a-z]/u.test(words) ? `${words.charAt(0).toLowerCase()}${words.slice(1)}` : words);

/** A step's words as a line: its machine text (in backticks, shared/steps.ts) in the line's mono slot, after the words. */
const stepLine = (text: string): Line => {
  const at = text.indexOf("`");
  const end = text.lastIndexOf("`");
  if (at === -1 || end <= at) return { words: text, tone: "loud", thinking: false };
  return { words: text.slice(0, at).trimEnd(), machine: text.slice(at + 1, end), tone: "loud", thinking: false };
};

const say = (words: string, tone: Tone = "quiet"): Line => ({ words, tone, thinking: false });

/** A computer's start: the step it is at, and when it began, for its usual time. A try that failed says why and when it
 * goes again, which is no usual start. */
const startLine = (act: Extract<Activity, { kind: "starting" }>): Line => {
  const since = act.failed === undefined ? parseMs(act.startedAt) : undefined;
  return { ...say(lowerFirst(act.text)), ...(since === undefined ? {} : { start: { since, usualMs: act.usualMs } }) };
};

/**
 * Whether a lane at work, or waiting on a job of its own, runs on a machine that is offline now (`status`: the
 * machine's, as the snapshot has it): its last word ("thinking") is stale, and nothing it waits on goes on, until the
 * machine is back. A lane in a hosted sandbox has no machine of its own here.
 */
export const onOfflineMachine = (lane: AgentLane, status: (machineId: string) => string | undefined): boolean =>
  (isWorking(lane.status) || lane.status === "idle") && lane.sandbox === undefined && lane.threadRef !== undefined && status(lane.threadRef.machineId) === "offline";

/** What a lane says while its machine is offline, in place of its last word: stuck until it is back. */
export const MACHINE_OFFLINE = "its machine is offline";

/**
 * What a lane is doing now, in literal present tense. With nothing specific to say, it says no more than the status.
 * `offline`: its machine is (onOfflineMachine), so a lane at work says so, not "thinking" (S9), in the warning tone.
 * A wait says what it waits for in plain words (./waits.ts), and when it began (`since`, for atTime).
 *
 * Only a stuck lane takes the warning tone: one that stalled, one whose machine is offline (or that waits for an
 * offline machine to start on), one that can't start until an admin changes a setting, and one that has waited on its
 * own job past STUCK_AFTER_MS (atTime), its PR's checks and merge aside. Waiting on you is the attention color, as
 * ever; every other wait is quiet.
 */
export const describe = (lane: AgentLane, offline = false): Line => {
  if (offline && (isWorking(lane.status) || lane.status === "idle")) return say(MACHINE_OFFLINE, "warning");
  const reason = lane.statusReason?.trim() ? lane.statusReason : undefined;
  const since = parseMs(lane.waitingSince);
  switch (lane.status) {
    case "queued": {
      const q = queuedWords(reason);
      return { ...say(q.words, q.stuck ? "warning" : "quiet"), since };
    }
    case "waiting":
      return say(reason ? `waiting on you: ${reason}` : "waiting on you", "warning");
    case "parked":
      return say(reason ?? "usage limit");
    case "stalled":
      return say(reason ? `stalled: ${reason}` : "stalled", "warning");
    case "cancelled":
      return say("cancelled");
    case "failed":
      return say(reason ? `failed: ${reason}` : "failed", "danger");
    case "idle": {
      // What it idles on, when its hub says (an agent whose turn ended while its own Monitor, wait_ci or box still
      // runs): its own wait, never the person's, so in the quiet tone until it has lasted too long (atTime).
      if (reason === undefined) return say("idle");
      const w = idleWords(reason);
      return { ...say(w.words), since, ownJob: w.ownJob };
    }
    case "done": {
      const a = parseMs(lane.startedAt);
      const b = parseMs(lane.endedAt);
      const took = a !== undefined && b !== undefined ? `done in ${fmtElapsed(b - a)}` : "done";
      return say(lane.pr ? `${took} · ${changeLabel(lane.pr.number)}` : took);
    }
    case "starting":
    case "working": {
      const act = lane.live?.activity?.activity;
      if (act === undefined) return lane.status === "starting" ? say("starting") : { ...say("thinking"), thinking: true };
      switch (act.kind) {
        case "command":
        case "edit":
        case "read":
        case "tool":
        case "web":
        case "planning":
          // In plain words (shared/steps.ts, src/stepWords.ts): "running the tests", "editing index.html", never the
          // command or path; "working" for the moment the words take to load after the first paint.
          return stepLine(lowerFirst(activityWords(act) ?? "working"));
        case "writing":
          return { ...say("writing"), tone: "loud" };
        case "compacting":
          return say("tidying its notes to make room");
        case "retrying":
          return say(`retrying (${act.attempt} of ${act.of}): ${act.reason}`, "warning");
        case "starting":
          return startLine(act);
        case "thinking":
          return { ...say("thinking"), thinking: true };
      }
    }
  }
};
