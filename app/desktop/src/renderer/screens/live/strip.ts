// The agents at work, pure: how many of a project's agents are at work, waiting on you, on hold and queued, a glyph and
// a line for each, and the PRs they are on (chat/Island.tsx, its card's Lanes). It reads only the data layer
// (src/data). `selectStrip` keeps the same object until something it draws changes, so a lane's every token doesn't
// redraw it.
import { mergeLane, selectProjectWork } from "../../src/data/selectors";
import type { DataState } from "../../src/data/store";
import type { AgentLane, AgentRole, PrRef } from "./contracts";
import { projectKey } from "./lanes";
import { parseMs } from "./format";
import { ciWaitsIn, isPrOf, mergeWords, waitWords } from "./waits";
import { changeLabel } from "../../../shared/gitHost";
import { sentenceCase } from "../../../shared/turnWords";
import { atTime, describe, isChecker, isFinal, isWorking, notBegun, onOfflineMachine, type Line, waitsForComputer, withoutOldChecks } from "./words";

export interface ProjectRef {
  readonly machineId: string;
  readonly projectId: string;
}

/**
 * The agents the strip counts: every agent of the project's orders still in play, not the lead and not finished. An
 * idle one waits (on its checks, its PR, a Monitor, its lead's answer: words.ts describe), and counts with the queued
 * as waiting.
 */
const shownLanes = (lanes: readonly AgentLane[]): readonly AgentLane[] => withoutOldChecks(lanes.filter((l) => l.role !== "lead" && !isFinal(l.status)), (l) => l);

/**
 * The project's agents that no card lists, from the hub's agents list (agents_list, read by the island), live-merged:
 * a board over its size keeps four lanes a card and then drops whole cards (fleetd/src/hub/orders/board.ts), and a card
 * lists twelve at most, so those agents still get a row of their own.
 */
const offBoard = (s: DataState, key: string, listed: readonly AgentLane[]): AgentLane[] => {
  if (s.agents === undefined) return [];
  const on = new Set(listed.map((l) => l.laneId));
  return s.agents
    .filter((r) => !on.has(r.laneId) && projectKey(r.projectRef) === key)
    .map((r) => mergeLane(r, s.live.lanes[r.laneId], s.live.ended[r.laneId]));
};

/** On a PR: checking it, or the writer whose task opened it. */
const isOn = (l: AgentLane, pr: PrRef): boolean =>
  l.pr?.number === pr.number || (!isChecker(l.role) && pr.taskId !== undefined && l.taskId === pr.taskId);

/** An agent's state on the strip, as its glyph shows it: at work, waiting on you, on hold (stalled, or at a usage
 * limit), waiting on something of its own (its checks, its PR, a Monitor, its lead's answer), or queued. */
export type AgentState = "working" | "needsYou" | "onHold" | "waiting" | "queued";

const stateOf = (l: AgentLane): AgentState =>
  waitsForComputer(l) ? "queued" : isWorking(l.status) ? "working" : l.status === "waiting" ? "needsYou" : l.status === "queued" ? "queued" : l.status === "idle" ? "waiting" : "onHold";

/** Which group of the card an agent is in: what wants attention (it waits on you, stalled, or is stuck: its line's
 * warning or danger tone), at work, or waiting (on something of its own, a usage limit, or a free slot). */
export type AgentGroup = "attention" | "working" | "waiting";

const groupOf = (l: AgentLane, line: Line): AgentGroup =>
  l.status === "waiting" || l.status === "stalled" || line.tone === "warning" || line.tone === "danger" ? "attention" : isWorking(l.status) && !waitsForComputer(l) ? "working" : "waiting";

/** The order the lanes go in: what wants attention first, then what runs, then what waits. */
const ORDER: Readonly<Record<AgentGroup, number>> = { attention: 0, working: 1, waiting: 2 };

/** One agent as the strip draws it: a dot, and in the opened strip a row that opens it in the panel. */
export interface StripAgent {
  readonly laneId: string;
  readonly role: AgentRole;
  /** The profile it runs on, as Settings names it; absent from older hubs. */
  readonly profile?: string | undefined;
  /** Its model's short name ("Sonnet 5.5"); absent from hubs before model picks. */
  readonly modelName?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly title: string;
  readonly state: AgentState;
  readonly group: AgentGroup;
  /** What it is doing now, as the agents view says it. */
  readonly line: Line;
  /** What it is doing or waits on, in a few plain words ("running tests", "#3031 2nd in line", "lead's answer"); its
   * line has it in full, with the command or file. */
  readonly doing: string;
  /** What it waits on, in a few words ("#3031 to merge", "lead's answer"); absent while it works. */
  readonly waitsOn?: string | undefined;
  /** How far what it waits on has got, where that is known: its one PR's checks. */
  readonly progress?: { readonly done: number; readonly total: number } | undefined;
  /** Its work over the last minute while it works: the hub's sparkline, 2 s buckets oldest first, the last ending at
   * `endAt` (epoch ms, the hub's clock). */
  readonly spark?: { readonly endAt: number; readonly samples: readonly number[] } | undefined;
  /** The PR it is on. */
  readonly pr?: number | undefined;
  /** Since when (epoch ms, the hub's clock): at work, since it started; waiting, since its wait began. */
  readonly since?: number | undefined;
}

export interface Strip {
  /** Every agent counted; nothing is drawn without one. */
  readonly agents: number;
  /** Agents whose session runs, as the max-agents count has them: a slot is held from its grant until the session stops. */
  readonly working: number;
  /** Agents in play whose session doesn't run: waiting on something of their own, at a usage limit, or queued. */
  readonly waiting: number;
  readonly needsYou: number;
  /** Stopped mid-task: stalled, or paused at a usage limit. */
  readonly onHold: number;
  readonly queued: number;
  /** The PRs the agents are on, lowest first. */
  readonly prs: readonly number[];
  /** Every agent counted, those waiting on you first, then at work, on hold and queued; the board's order within. */
  readonly lanes: readonly StripAgent[];
  /** Agents still in play that the board left off its cards (a card lists 12, a big board 4): counted, not rowed; the
   * panel's agents list has them. */
  readonly more: number;
}

/** How many of the hub's sparkline buckets a row draws: the last 16 seconds. */
export const SPARK_COLS = 8;
const SPARK_MS = 2000;

/** The last `cols` buckets as of `now`: the hub's sparkline slid on by the buckets gone since it ended, so an agent
 * gone quiet runs down to a flat line between frames rather than freezing. */
export const sparkAt = (spark: { readonly endAt: number; readonly samples: readonly number[] }, now: number, cols: number = SPARK_COLS): number[] => {
  // Oldest first: the buckets gone since go in empty on the right, the oldest go out on the left.
  const gone = Math.max(0, Math.floor((now - spark.endAt) / SPARK_MS));
  return [...spark.samples, ...Array.from({ length: Math.min(gone, cols) }, () => 0)].slice(-cols);
};

/** A step's words, shortened for a row: the kind of work, never its command or file (the hint has those). */
const SHORT: readonly (readonly [RegExp, string])[] = [
  [/^running the tests$/u, "running tests"],
  [/^running the checks$/u, "running checks"],
  [/^running the linter$/u, "linting"],
  [/^building the app$/u, "building"],
  [/^checking the PR$/u, "reading the PR"],
];

/** What a working agent does, in a few plain words: "reviewing #3035", "running tests", "editing code", "thinking". */
export const doingWords = (l: Pick<AgentLane, "role" | "pr" | "live">, line: Line): string => {
  if (line.tone === "warning" || line.tone === "danger") return line.words;
  if (l.pr !== undefined) {
    if (l.role === "reviewer") return `reviewing ${changeLabel(l.pr.number)}`;
    if (l.role === "qa" || l.role === "verifier") return `testing ${changeLabel(l.pr.number)}`;
  }
  switch (l.live?.activity?.activity.kind) {
    case "read":
      return line.words.startsWith("searching") ? "searching the code" : "reading code";
    case "edit":
      return "editing code";
    case "web":
      return "reading the web";
    default:
      break;
  }
  for (const [test, to] of SHORT) if (test.test(line.words)) return to;
  if (line.machine === undefined) return line.words;
  // A file, a search or a program the line names: the row says only the kind of work.
  if (/^reading\b/u.test(line.words)) return "reading code";
  if (/^searching\b/u.test(line.words)) return "searching the code";
  if (/^(editing|writing)\b/u.test(line.words)) return "editing code";
  return line.words === "running" ? "running a script" : line.words;
};

const agentOf = (l: AgentLane, machine: (machineId: string) => string | undefined, prs: readonly PrRef[]): StripAgent => {
  const line = describe(l, onOfflineMachine(l, machine));
  const working = isWorking(l.status);
  const wait = working ? undefined : waitWords(l, line);
  // Its one wait_ci, if that is all it waits on: a merge put where the train has that very PR (by its URL: another
  // repo's PR of the same number isn't it), checks with their own progress.
  const waits = l.status === "idle" ? ciWaitsIn(l.statusReason) : [];
  const one = waits.length === 1 ? waits[0] : undefined;
  const merge =
    one?.kind === "merge" && one.pr !== undefined
      ? mergeWords(one.pr, prs.find((p) => isPrOf(p, one)))
      : wait !== undefined && waits.length === 0 && l.pr !== undefined && wait === `${changeLabel(l.pr.number)} to merge`
        ? mergeWords(l.pr.number, l.pr)
        : undefined;
  const waitsOn = merge?.words ?? wait;
  const progress = one?.kind === "checks" ? one.progress : undefined;
  const sparkEnd = working ? parseMs(l.live?.spark?.endAt) : undefined;
  const samples = sparkEnd === undefined ? undefined : l.live?.spark?.samples;
  // Parked at a usage limit: since the pause began, as the live feed has it.
  const since = isWorking(l.status)
    ? parseMs(l.startedAt)
    : (line.since ?? parseMs(l.waitingSince) ?? (l.status === "parked" ? parseMs(l.live?.activity?.since) : undefined));
  return {
    laneId: l.laneId,
    role: l.role,
    profile: l.profile,
    modelName: l.modelName,
    model: l.model,
    effort: l.effort,
    title: l.title,
    state: stateOf(l),
    group: groupOf(l, line),
    line,
    doing: notBegun(l) ? line.words : working ? doingWords(l, line) : (waitsOn ?? line.words),
    ...(waitsOn === undefined ? {} : { waitsOn }),
    ...(progress === undefined ? {} : { progress }),
    ...(samples === undefined || sparkEnd === undefined ? {} : { spark: { endAt: sparkEnd, samples: samples.slice(-SPARK_COLS * 2) } }),
    ...(l.pr === undefined ? {} : { pr: l.pr.number }),
    ...(since === undefined ? {} : { since }),
  };
};

/** `machine`: a machine's status by its id, so an agent on one offline says so (words.ts onOfflineMachine). */
export const stripOf = (
  lanes: readonly AgentLane[],
  prs: readonly PrRef[] = [],
  machine: (machineId: string) => string | undefined = () => undefined,
  more = 0,
): Strip => {
  const agents = lanes
    .map((l) => agentOf(l, machine, prs))
    .map((a, i) => ({ a, i }))
    .sort((x, y) => ORDER[x.a.group] - ORDER[y.a.group] || x.i - y.i)
    .map(({ a }) => a);
  const c = counts(lanes, prs);
  return { ...c, agents: c.agents + more, lanes: agents, more };
};

const counts = (lanes: readonly AgentLane[], prs: readonly PrRef[]): Omit<Strip, "lanes" | "more"> => ({
  agents: lanes.length,
  working: lanes.filter((l) => isWorking(l.status)).length,
  waiting: lanes.filter((l) => l.status === "idle" || l.status === "queued" || l.status === "parked").length,
  needsYou: lanes.filter((l) => l.status === "waiting").length,
  onHold: lanes.filter((l) => l.status === "stalled" || l.status === "parked").length,
  queued: lanes.filter((l) => l.status === "queued").length,
  prs: prs
    .filter((pr) => lanes.some((l) => isOn(l, pr)))
    .map((pr) => pr.number)
    .sort((a, b) => a - b),
});

/** What an agent does at `now`, for where one line says it all: "Starting its computer", "Editing code", a wait with its time. */
export const agentNow = (a: StripAgent, now: number): string =>
  sentenceCase(a.state === "working" && a.line.start === undefined ? a.doing : atTime(a.line, now).words);

export const stripHeadline = (s: Strip): string => `${s.agents} ${s.agents === 1 ? "agent" : "agents"}`;

/** The PRs after the headline, as words and PR numbers: "on #221", "on #9, #10 and #11", "on #9, #10, #11 and 2 more". */
export const stripPrs = (prs: readonly number[]): Array<string | number> => {
  if (prs.length === 0) return [];
  const named = prs.slice(0, prs.length > 4 ? 3 : prs.length);
  const rest = prs.length - named.length;
  const out: Array<string | number> = ["on "];
  named.forEach((n, i) => {
    if (i > 0) out.push(rest === 0 && i === named.length - 1 ? " and " : ", ");
    out.push(n);
  });
  if (rest > 0) out.push(` and ${rest} more`);
  return out;
};

/** How many of a project's agents in play its cards leave off: each card's unsettled lanes past those it lists. Those
 * the agents list has get rows; the rest (that list not read yet, or past its own cap) are only counted. */
const leftOut = (s: DataState, key: string): number =>
  Object.values(s.orders ?? {})
    .filter((o) => projectKey(o.projectRef) === key)
    .reduce((n, o) => n + Math.max(0, o.total - o.settled - o.lanes.length), 0);

const sameStrip = (a: Strip, b: Strip): boolean => JSON.stringify(a) === JSON.stringify(b);

const selectors = new Map<string, (s: DataState) => Strip | undefined>();

/**
 * A project's strip, the same object until what it draws changes (a count, a glyph, an agent's line); undefined until the board has loaded (draw nothing,
 * never "0 agents"). One selector per project, memoized on its own.
 */
export const selectStrip = (project: ProjectRef): ((s: DataState) => Strip | undefined) => {
  const key = projectKey(project);
  let selector = selectors.get(key);
  if (selector !== undefined) return selector;
  let last: Strip | undefined;
  const work = selectProjectWork(key);
  selector = (s: DataState) => {
    const w = work(s);
    if (w === undefined) return undefined;
    const extra = offBoard(s, key, w.lanes).filter((l) => l.role !== "lead" && !isFinal(l.status));
    const more = Math.max(0, leftOut(s, key) - extra.length);
    const next = stripOf(shownLanes([...w.lanes, ...extra]), w.prs, (m) => s.machines[m]?.status, more);
    if (last !== undefined && sameStrip(last, next)) return last;
    last = next;
    return next;
  };
  selectors.set(key, selector);
  return selector;
};
