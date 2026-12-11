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

/** A Monitor's description as an agent wrote it, without its process id and its own "wait for". */
const cleaned = (watch: string): string =>
  watch
    .replace(/\s*\((?:pid|PID)\s*\d+\)/gu, "")
    .replace(/^\s*(?:wait(?:ing)?|waits)\s+(?:for|on|until)\s+/iu, "")
    .trim();

const MERGE = "waiting for its PR to merge";
const PR_CHECKS = "waiting for its PR's checks";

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
const onItsPr = (words: string): boolean => words === MERGE || words === PR_CHECKS;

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
 * wait_ci for <PR>[ (until it merges)]`, fleetd/src/hub/tasks/still_waits.ts, or `its box is still up`,
 * src/tasks/still_up.ts in the cloud) in the list's words. Any other reason is shown as it is.
 */
export function idleWords(reason: string): IdleWait {
  const monitor = /^waiting on its Monitors?\b(.*)$/iu.exec(reason);
  if (monitor) {
    const words = ownJobWords(quoted(monitor[1] ?? ""));
    return { words, ownJob: !onItsPr(words) };
  }
  if (/^waiting on wait_ci\b/iu.test(reason)) return { words: /until it merges/iu.test(reason) ? MERGE : PR_CHECKS, ownJob: false };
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
  if (offline) return { words: `waiting for ${offline[1] ?? "its machine"} to come back online`, stuck: true };
  const kept = ONLY_KEPT.exec(reason);
  if (kept) return { words: `can't start until an admin lets it run on your machines: ${plainly(kept[1] ?? "")}`, stuck: true };
  const machine = /^machine cap: (\d+) of (\d+) running on (.+?) \(/u.exec(reason);
  const hosted = HOSTED_FULL.exec(reason);
  if (machine) {
    const [, used, of, name] = machine;
    const where = name ?? "its machine";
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
  if (disk) return calm(`waiting for disk space on ${disk[1] ?? "its machine"}`);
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
