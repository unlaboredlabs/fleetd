// What an agent waits for, in plain words for the agents list: a queued agent's slot, an agent waiting on a job of its
// own (its checks before a push, a deploy, its PR), and how long it has waited. The hub's and the cloud's reasons say
// it for the lead, in its terms (a machine cap, a Monitor, a box, wait_ci, its working copy); the list says it for the
// person. A reason it has no words for is shown as it is, its internal words put plainly.
//
// Only a wait that is really stuck stands out (`stuck`): its machine is offline, it can't start until an admin changes
// a setting, or it has waited on its own job for over STUCK_AFTER_MS. Waiting for a slot is never stuck, however long:
// other agents are at work in it; nor is waiting for its PR's checks or merge, which the merge train moves.

/** How long an agent may wait on a job of its own (its checks, a deploy, a benchmark) before its row stands out. A wait
 * on its PR (its checks, its merge) has no such limit: a busy merge train takes hours, and nothing of the agent's is
 * stuck meanwhile. */
export const STUCK_AFTER_MS = 60 * 60_000;

/**
 * A Monitor's description as an agent wrote it, without its process id and its own "wait for". Empty for the name its
 * node gives a job nobody described ("Background process 19049"): a number tells a person nothing.
 */
const cleaned = (watch: string): string =>
  watch
    .replace(/\s*\((?:pid|PID)\s*\d+\)/gu, "")
    .replace(/^\s*(?:wait(?:ing)?|waits)\s+(?:for|on|until)\s+/iu, "")
    .replace(/^\s*(?:background\s+)?(?:process|task|job|command|shell)\s+#?[\da-f]*\d[\da-f]*\s*$/iu, "")
    .trim();

const MERGE = "waiting for its PR to merge";
const PR_CHECKS = "waiting for its PR's checks";
const LEAD = "waiting for its lead to answer its question";
const CI_RUN = "waiting for a CI run";

/** The waits an agent's own job may be, most telling first: each a test on its description and its words. */
const KINDS: readonly (readonly [RegExp, (watch: string) => string])[] = [
  [/pre-?push/iu, () => "running its checks before pushing"],
  [/\bdeploy/iu, (w) => (/\bcloud\b/iu.test(w) ? "waiting for the cloud's next deploy" : "waiting for a deploy")],
  [/\bmerge/iu, () => MERGE],
  [/\bCI\b/u, () => PR_CHECKS],
  [/\bbench(?:mark)?/iu, () => "running a benchmark"],
  [/\b(?:tests?|typecheck|lint)\b/iu, () => "running its tests"],
];

/** Whether a wait is on its PR, which the merge train moves: never stuck by time alone. */
const onItsPr = (words: string): boolean => words === MERGE || words === PR_CHECKS || words === CI_RUN;

/**
 * What an agent waits for while a job of its own runs, from what it said it watches (each Monitor's description):
 * the most telling kind of wait among them, else the first one in its own words.
 */
export function ownJobWords(watching: readonly string[]): string {
  for (const [test, words] of KINDS) {
    const hit = watching.find((w) => test.test(w));
    if (hit !== undefined) return words(hit);
  }
  const named = watching.map(cleaned).filter((w) => w !== "");
  if (named.length === 0) return "waiting for a job of its own to finish";
  const more = named.length > 1 ? ` and ${named.length - 1} more` : "";
  return `waiting for “${named[0]}”${more}`;
}

/** What an idle agent's reason says, in the list's words, and whether it is stuck once it has waited past
 * STUCK_AFTER_MS: a wait on a job of its own, not on its PR. */
export interface IdleWait {
  readonly words: string;
  readonly ownJob: boolean;
}

/** The descriptions in a reason's quotes: `"a", "b"`. */
const quoted = (s: string): string[] => [...s.matchAll(/"([^"]*)"/gu)].map((m) => m[1] ?? "");

/**
 * An idle agent's reason (an ended agent its hub still shows: `waiting on its Monitor "…"[ in its box]`, `waiting on
 * wait_ci for <PR>[ (until it merges)]`, `waiting on its lead's answer`, fleetd/src/hub/tasks/still_waits.ts, or `its box is still up`,
 * src/tasks/still_up.ts in the cloud) in the list's words. Any other reason is shown as it is.
 */
export function idleWords(reason: string): IdleWait {
  const monitor = /^waiting on its Monitors?\b(.*)$/iu.exec(reason);
  if (monitor) {
    const words = ownJobWords(quoted(monitor[1] ?? ""));
    return { words, ownJob: !onItsPr(words) };
  }
  const waits = ciWaitsIn(reason);
  if (waits.length > 0) return { words: ciWaitsWords(waits), ownJob: false };
  if (/^waiting on its lead's answer\b/iu.test(reason)) return { words: LEAD, ownJob: false };
  if (/^its box is still up\b/iu.test(reason)) return { words: "still running on fleetd's computers", ownJob: true };
  return { words: reason, ownJob: false };
}

/** A queued agent's reason in the list's words, and whether it is stuck: it waits for a machine that is offline, or
 * for an admin to change a setting before it can start anywhere. */
export interface QueuedWait {
  readonly words: string;
  readonly stuck: boolean;
}

const n = (s: string | undefined): number => Number(s ?? "0");

/** The board's and the cloud's internal words in a reason, put plainly: what a fallback shows. */
const PLAIN: readonly (readonly [RegExp, string])[] = [
  [/its working copy and any work it hasn't pushed (?:are|is) on/gu, "its unpushed work is on"],
  [/\bits working copy\b/gu, "its files"],
  [/\bmachine cap\b/gu, "the machine's limit"],
  [/\bfleet cap\b/gu, "the workspace's limit"],
  [/\bhosted sandbox(es)?\b/gu, "fleetd's computer$1"],
];
const plainly = (reason: string): string => PLAIN.reduce((s, [from, to]) => s.replace(from, to), reason);

import { changeLabel, parsePrUrl } from "../../../shared/gitHost.ts";
import { FLEETD_COMPUTERS, RUNNER_ID } from "../../../shared/providers.ts";

const machineWord = (name: string | undefined): string => (name === RUNNER_ID ? FLEETD_COMPUTERS : (name ?? "its machine"));

/** The cloud's "fleetd's computers only" line (src/machines/where.ts `providedWords`): it starts nowhere until an admin
 * lets the workspace's agents run on its own machines, or what holds it there changes. */
const ONLY_KEPT = /^the (?:workspace|team)'s agents run on fleetd's computers only, and (?!(?:they are|it is) full)(.+?)(?:: an admin picks .*)?$/u;

/** "fleetd's computers are full: 2 of 2", in the board's and the cloud's words for it. */
const HOSTED_FULL = /(?:hosted sandboxes|fleetd's computers) are full: (?:[^\d;]*?)(\d+) of (\d+)|fleetd's computers(?: only)?, and they are full: (\d+) of (\d+)/u;

/**
 * A queued agent's reason (the slot board's, fleetd/src/hub/slots/board.ts, as the hub or the cloud words it) in the
 * list's words: what it waits for, the machine named. Only its first clause counts; the rest (why it doesn't go
 * elsewhere) is the lead's. A reason it has no words for is shown as it is.
 */
export function queuedWords(reason: string | undefined): QueuedWait {
  const calm = (words: string): QueuedWait => ({ words, stuck: false });
  if (reason === undefined || reason.trim() === "") return calm("waiting to start");
  // The hub's own words for it (fleetd/src/hub/tasks/index.ts), whole: no other reason's clause ending "is offline".
  const offline = /^machine (\S+) is offline$/u.exec(reason);
  if (offline) return { words: `waiting for ${machineWord(offline[1])} to come back online`, stuck: true };
  const kept = ONLY_KEPT.exec(reason);
  if (kept) return { words: `can't start until an admin lets it run on your machines: ${plainly(kept[1] ?? "")}`, stuck: true };
  const machine = /^machine cap: (\d+) of (\d+) running on (.+?) \(/u.exec(reason);
  const hosted = HOSTED_FULL.exec(reason);
  if (machine) {
    const [, used, of, name] = machine;
    const where = machineWord(name);
    if (hosted) return calm(`waiting for a free slot on ${where} or ${/fleetd's computers/u.test(hosted[0]) ? "on fleetd's computers" : "in a hosted sandbox"} (all busy)`);
    return calm(`waiting for a free slot on ${where} (${n(used)} of ${n(of)} busy)`);
  }
  if (hosted) {
    const used = hosted[1] ?? hosted[3];
    const of = hosted[2] ?? hosted[4];
    return calm(`waiting for a free slot on fleetd's computers (${n(used)} of ${n(of)} busy)`);
  }
  const fleet = /^fleet cap: (\d+) of (\d+) running/u.exec(reason);
  if (fleet) return calm(`waiting for a free slot (${n(fleet[1])} of ${n(fleet[2])} agents running)`);
  const bot = /^Max agents: (\d+) of (\d+) running/u.exec(reason);
  if (bot) return calm(`waiting for a free slot: this bot runs up to ${n(bot[2])} ${n(bot[2]) === 1 ? "agent" : "agents"} at once`);
  const disk = /^disk: no room for another agent on (.+?) until/u.exec(reason);
  if (disk) return calm(`waiting for disk space on ${machineWord(disk[1])}`);
  return calm(`waiting to start: ${plainly(reason)}`);
}

/**
 * How long it has waited: "under a minute", "6 min", "1 h 12 min", "3 d 4 h". A wait that began after `now` (the hub's
 * clock a little ahead of what the app knows of it) has only just begun.
 */
export function waitedWords(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d} d` : `${d} d ${h % 24} h`;
}

/** One wait_ci of an idle agent's reason: its URL, the PR it names, what it waits for (a PR's merge, a PR's checks, or
 * an Actions run, which no PR is), and how far the checks it waits on have got, as the hub last read them. A wait the
 * hub only counted (too many to list) has no URL. */
export interface CiWait {
  readonly url: string;
  readonly pr?: number | undefined;
  readonly kind: "merge" | "checks" | "run";
  readonly progress?: { readonly done: number; readonly total: number } | undefined;
}

/** "3 merges, 1 on checks": the waits the hub counted by kind, each one without a URL. */
const counted = (kinds: string): CiWait[] => {
  const n = (re: RegExp): number => Number(re.exec(kinds)?.[1] ?? 0);
  const of = (count: number, kind: CiWait["kind"]): CiWait[] => Array.from({ length: count }, () => ({ url: "", kind }));
  return [...of(n(/(\d+) merges?\b/u), "merge"), ...of(n(/(\d+) on checks\b/u), "checks"), ...of(n(/(\d+) runs?\b/u), "run")];
};

/** The waits a reason names: "waiting on wait_ci for <url>[ (until it merges)| (7 of 12 checks done)], <url>…", or
 * too many to list, "waiting on wait_ci for 4 waits (3 merges, 1 on checks)" (fleetd/src/hub/orders/cards.ts
 * stillWaitingReason), each with its own state; none for another reason. */
export function ciWaitsIn(reason: string | undefined): CiWait[] {
  const text = reason?.trim() ?? "";
  const many = /^waiting on wait_ci for \d+ waits \(([^)]*)\)$/u.exec(text);
  if (many !== null) return counted(many[1] ?? "");
  const m = /^waiting on wait_ci for (.+)$/isu.exec(text);
  if (m === null) return [];
  return (m[1] ?? "").split(/,\s+(?=(?:https?|fleetd):\/\/)/u).map((part) => {
    const url = part.split(/\s/u)[0] ?? "";
    const parsed = parsePrUrl(url)?.number;
    const pr = parsed ?? (/\/pull\/(\d+)/u.exec(url) !== null ? Number(/\/pull\/(\d+)/u.exec(url)?.[1]) : undefined);
    const got = /\((\d+) of (\d+) checks done\)/u.exec(part);
    const total = Number(got?.[2] ?? 0);
    return {
      url,
      ...(pr === undefined ? {} : { pr }),
      kind: /\(until it merges\)/u.test(part) ? "merge" : pr === undefined ? "run" : "checks",
      ...(got === null || total <= 0 ? {} : { progress: { done: Math.min(Number(got[1]), total), total } }),
    };
  });
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "a, b and c". */
const listed = (parts: readonly string[]): string => (parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`);

/** An idle agent's wait_ci's in the hover's words: one as what it is ("waiting for its PR's checks, 7 of 12 done", "waiting
 * for a CI run"), several by kind ("waiting for 2 CI runs", "waiting for 3 PRs to merge and checks on 1 PR"). */
function ciWaitsWords(waits: readonly CiWait[]): string {
  const [one] = waits;
  if (one !== undefined && waits.length === 1) {
    if (one.kind === "run") return CI_RUN;
    if (one.kind === "merge") return MERGE;
    return one.progress === undefined ? PR_CHECKS : `${PR_CHECKS}, ${one.progress.done} of ${one.progress.total} done`;
  }
  const merges = waits.filter((w) => w.kind === "merge").length;
  const checks = waits.filter((w) => w.kind === "checks").length;
  const runs = waits.filter((w) => w.kind === "run").length;
  return `waiting for ${listed([
    ...(merges > 0 ? [`${plural(merges, "PR", "PRs")} to merge`] : []),
    ...(checks > 0 ? [`checks on ${plural(checks, "PR", "PRs")}`] : []),
    ...(runs > 0 ? [plural(runs, "CI run", "CI runs")] : []),
  ])}`;
}

/** How far a CI wait's checks have got, as its hub last read them: only an agent's one wait's, never another PR's. */
export function checksProgress(reason: string | undefined): { readonly done: number; readonly total: number } | undefined {
  const waits = ciWaitsIn(reason);
  return waits.length === 1 ? waits[0]?.progress : undefined;
}

/** Whether a PR the board has is the one a wait names: its URL, as GitHub's, so another repo's same number isn't. */
export const isPrOf = (pr: { readonly url: string }, wait: CiWait): boolean => pr.url.replace(/\/+$/u, "").toLowerCase() === wait.url.replace(/\/+$/u, "").toLowerCase();

/** "1st", "2nd", "3rd", "4th", "11th", "22nd". */
const ordinal = (n: number): string => {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
};

/** Where a PR waiting to merge stands on the merge train, in a few words: "#3031 in review", "#3031 3rd in line",
 * "#3031 next to merge", "#3031 merging". No count of its reviews: the board's isn't the round's reviewers. */
export function mergeWords(n: number, pr: { readonly state: string; readonly position?: number | undefined } | undefined): { readonly words: string } {
  const label = changeLabel(n);
  if (pr === undefined) return { words: `${label} to merge` };
  if (pr.state === "reviewing") return { words: `${label} in review` };
  if (pr.state === "rebasing") return { words: `${label} rebasing` };
  if (pr.state === "ci") return { words: `${label} train checks` };
  if (pr.state === "merging") return { words: `${label} merging` };
  if ((pr.state === "queued" || pr.state === "ready") && pr.position !== undefined) {
    return { words: pr.position === 0 ? `${label} next to merge` : `${label} ${ordinal(pr.position + 1)} in line` };
  }
  return { words: `${label} to merge` };
}

/** A lane's wait_ci's in a few words: one by its PR ("#12 to merge", "#12 checks 7/12") or as a CI run, several as
 * what they are together ("2 PRs to merge", "checks on 2 PRs", "2 CI runs", "3 CI waits"), never one's state as
 * another's. */
export function ciWaitWords(waits: readonly CiWait[]): string {
  const [one] = waits;
  if (one !== undefined && waits.length === 1) {
    if (one.kind === "run") return "CI run";
    const pr = one.pr === undefined ? "its PR" : changeLabel(one.pr);
    if (one.kind === "merge") return `${pr} to merge`;
    return one.progress === undefined ? `${pr} checks` : `${pr} checks ${one.progress.done}/${one.progress.total}`;
  }
  if (waits.every((w) => w.kind === "merge")) return `${waits.length} PRs to merge`;
  if (waits.every((w) => w.kind === "checks")) return `checks on ${waits.length} PRs`;
  if (waits.every((w) => w.kind === "run")) return `${waits.length} CI runs`;
  return `${waits.length} CI waits`;
}

/** The few words the card's row says for a wait, what it waits on as a noun ("#3031 to merge", "pre-push checks"):
 * the row's tooltip has the whole line. From the full words (idleWords, queuedWords) where they say it. */
const TERSE: readonly (readonly [RegExp, string])[] = [
  [/^running its checks before pushing$/u, "pre-push checks"],
  [/^waiting for the cloud's next deploy$/u, "cloud deploy"],
  [/^waiting for a deploy$/u, "deploy"],
  [/^running a benchmark$/u, "benchmark"],
  [/^running its tests$/u, "its tests"],
  [/^waiting for its lead to answer its question$/u, "lead's answer"],
  [/^still running on fleetd's computers$/u, "its box"],
  [/^waiting for (.+) to come back online$/u, "$1 offline"],
  [/^can't start until an admin/u, "an admin"],
  [/^waiting for disk space on (.+)$/u, "disk space"],
  [/^waiting for a free slot\b.*$/u, "free slot"],
  [/^waiting to start\b.*$/u, "start"],
];

/**
 * What a lane that isn't at work waits on, in a few words: its PR's checks or merge by number, its own job's kind or
 * its Monitor's own words, its lead's answer, a free slot, a usage limit. Undefined when it says nothing particular.
 */
export function waitWords(lane: { readonly status: string; readonly statusReason?: string | undefined; readonly pr?: { readonly number: number } | undefined }, line: { readonly words: string }): string | undefined {
  const reason = lane.statusReason?.trim() ?? "";
  if (lane.status === "parked") return "usage limit";
  if (lane.status === "waiting") return "you";
  if (lane.status === "stalled") return "stalled";
  const waits = lane.status === "idle" ? ciWaitsIn(reason) : [];
  if (waits.length > 0) return ciWaitWords(waits);
  const words = line.words;
  if (words === MERGE) return lane.pr ? `${changeLabel(lane.pr.number)} to merge` : "its PR to merge";
  if (words === PR_CHECKS) return lane.pr ? `${changeLabel(lane.pr.number)} checks` : "its PR's checks";
  for (const [test, to] of TERSE) if (test.test(words)) return words.replace(test, to);
  const own = /^waiting for “(.+)”( and \d+ more)?$/u.exec(words);
  if (own) return own[1];
  if (words === "idle") return undefined;
  return words;
}
