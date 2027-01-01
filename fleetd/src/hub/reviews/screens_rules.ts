// The check on screens (proof by use), with no hub behind it: which PRs a repo's `.fleetd/screen-check.json` covers,
// what its checker is told, what one run of it found, when it runs once more, and the line the PR shows. ./screens.ts
// runs it on the train. The cloud imports these as they are.
import type { UserStep } from "../../shared/contracts.ts";
import { type ReviewFinding, SUMMARY_MIN } from "./verdict_input.ts";
import { globRegex } from "../train/merge_rules.ts";

/** The file on a repo's base that turns the check on for the PRs it covers. */
export const CONFIG_PATH = ".fleetd/screen-check.json";

/** The most versions (patches) of one PR it checks: each takes one run, two when the first didn't pass. */
export const PATCHES_MAX = 3;

/** How long a PR its review passed waits for a check still at work, before it goes on without it. */
export const HOLD_MS = 10 * 60_000;

/** How long one run may take before it is stopped, and counts as one that couldn't run: its cost's cap. */
export const RUN_MAX_MS = 15 * 60_000;

/** The tools its checker gets, and no other: a desktop, and its verdict. No shell, no files, no code. */
export const CHECKER_TOOLS = ["mcp__fleetd__session_start", "mcp__fleetd__desktop", "mcp__fleetd__session_end", "mcp__fleetd__report"];

/** What starts the app on the checker's desktop (SessionLaunch.desktopStart), and what builds it first, in the PR's
 * worktree, before the checker starts (its setup). */
export type Commands = { start: string; build?: string };

/** A repo's `.fleetd/screen-check.json`: the paths a PR must touch to be checked (`!` excludes), and its commands. */
export type Config = Commands & { paths: string[]; startFresh?: string };

/** The file's settings; throws what is wrong with it. */
export function parseConfig(text: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${CONFIG_PATH} is not JSON: ${(e as Error).message}`);
  }
  const o = (raw ?? {}) as Record<string, unknown>;
  const paths = o.paths;
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === "string" && p.trim() !== "")) {
    throw new Error(`${CONFIG_PATH} needs "paths": the globs of the files a change must touch to be checked`);
  }
  if (typeof o.start !== "string" || o.start.trim() === "") throw new Error(`${CONFIG_PATH} needs "start": the command that opens the app`);
  if (o.build !== undefined && (typeof o.build !== "string" || o.build.trim() === "")) throw new Error(`${CONFIG_PATH}'s "build" must be a command`);
  if (o.startFresh !== undefined && (typeof o.startFresh !== "string" || o.startFresh.trim() === "")) throw new Error(`${CONFIG_PATH}'s "startFresh" must be a command`);
  return {
    paths: paths as string[],
    start: o.start,
    ...(typeof o.build === "string" ? { build: o.build } : {}),
    ...(typeof o.startFresh === "string" ? { startFresh: o.startFresh } : {}),
  };
}

export function commands(config: Config, steps: readonly UserStep[]): Commands {
  const fresh = steps.some(({ text }) => /\b(?:(?:new|fresh|first) (?:owner|workspace)|first[- ]run|onboarding)\b/i.test(text));
  return { start: fresh && config.startFresh ? config.startFresh : config.start, ...(config.build ? { build: config.build } : {}) };
}

/** Whether any of `files` is one the config covers: it matches a path, and no `!` path after it excludes it. */
export function touches(config: Config, files: string[]): boolean {
  const rules = config.paths.map((p) => (p.startsWith("!") ? { not: true, re: globRegex(p.slice(1)) } : { not: false, re: globRegex(p) }));
  return files.some((f) => {
    let hit = false;
    for (const r of rules) if (r.re.test(f)) hit = !r.not;
    return hit;
  });
}

/** What the checker's verdict says of one run. `failed` and `untried` by step number (1 is the order's first step). */
export type Seen =
  | { kind: "ran"; failed: { n: number; what: string }[]; untried: { n: number; why: string }[] }
  | { kind: "couldnt"; why: string };

const COULDNT = /^couldn['’]?t run it\b[\s:.-]*/i;
const UNTRIED = /^step\s+(\d+)\s+couldn['’]?t be tried\b[\s:.-]*/i;
const STEP = /^step\s+(\d+)\b[\s:.-]*/i;

/** One run's verdict as the checker was told to write it (checkerPrompt): a blocking finding "Step N: …" for each
 * step that failed, a non-blocking "Step N couldn't be tried: …", or one "Couldn't run it: …". */
export function seen(findings: readonly ReviewFinding[], blocking: number): Seen {
  const failed: { n: number; what: string }[] = [];
  const untried: { n: number; why: string }[] = [];
  let couldnt: string | undefined;
  for (const f of findings) {
    const claim = f.claim.trim();
    const c = COULDNT.exec(claim);
    const u = UNTRIED.exec(claim);
    const s = STEP.exec(claim);
    if (c) couldnt ??= claim.slice(c[0].length).trim() || "the checker didn't say why";
    else if (u) untried.push({ n: Number(u[1]), why: claim.slice(u[0].length).trim() });
    else if (f.severity === "blocking") failed.push({ n: s ? Number(s[1]) : 0, what: (s ? claim.slice(s[0].length) : claim).trim() });
  }
  // A blocking count with no finding that says which step: a failure all the same, never a pass.
  if (failed.length === 0 && blocking > 0 && couldnt === undefined) failed.push({ n: 0, what: "the checker didn't say what" });
  if (couldnt !== undefined && failed.length === 0) return { kind: "couldnt", why: couldnt };
  return { kind: "ran", failed, untried };
}

/** A run that ended with no verdict. */
export const noVerdict = (why: string): Seen => ({ kind: "couldnt", why });

const passedAll = (s: Seen) => s.kind === "ran" && s.failed.length === 0 && s.untried.length === 0;
const failedSteps = (s: Seen) => (s.kind === "ran" ? s.failed : []);

/**
 * Where a patch's check stands after its runs so far (undefined: one still at work). A run that didn't pass all its
 * steps is run once more; it fails only when both runs fail at the same step, so a flake never holds a PR.
 */
export type Settled =
  | { kind: "rerun"; first: Seen }
  | { kind: "passed"; untried: { n: number; why: string }[]; first?: Seen }
  | { kind: "failed"; n: number; what: string }
  | { kind: "flaky"; n: number }
  | { kind: "couldnt"; why: string };

export function settle(runs: (Seen | undefined)[]): Settled | undefined {
  const [one, two] = runs;
  if (one === undefined) return undefined;
  if (passedAll(one)) return { kind: "passed", untried: [] };
  if (runs.length < 2) return { kind: "rerun", first: one };
  if (two === undefined) return undefined;
  const again = failedSteps(two).find((f) => failedSteps(one).some((g) => g.n === f.n));
  if (again) return { kind: "failed", n: again.n, what: again.what };
  if (two.kind === "ran" && two.failed.length === 0) return { kind: "passed", untried: two.untried, first: one };
  const once = failedSteps(two)[0] ?? failedSteps(one)[0];
  if (once) return { kind: "flaky", n: once.n };
  // Neither failed a step: the second's words, else the first's.
  if (one.kind === "ran") return { kind: "passed", untried: one.untried };
  return { kind: "couldnt", why: two.kind === "couldnt" ? two.why : one.why };
}

/** How the PR and the writer name the order's step `n` (1-based, every step counted): a visible one by its number
 * among the visible ones, as writers and reviewers see them numbered; a hidden one only as hidden. */
export function stepName(steps: readonly UserStep[], n: number): string {
  const step = steps[n - 1];
  if (!step) return "a step";
  if (step.hidden === true) return "a hidden step";
  return `step ${steps.slice(0, n).filter((s) => s.hidden !== true).length}`;
}

const hidden = (steps: readonly UserStep[], n: number) => steps[n - 1]?.hidden === true;
const sentence = (s: string) => s.trim().replace(/[.\s]+$/, "");
const upper = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The one line the PR and the train show for a settled check. A hidden step is never described there. */
export function line(steps: readonly UserStep[], s: Settled): string {
  const total = steps.length;
  switch (s.kind) {
    case "rerun":
      return `Being checked on screens again: ${firstNote(steps, s.first)}.`;
    case "passed": {
      const passed = total - s.untried.length;
      const untried = s.untried
        .map((u) => (hidden(steps, u.n) ? `${stepName(steps, u.n)} couldn't be tried` : `${stepName(steps, u.n)} couldn't be tried: ${sentence(u.why)}`))
        .join("; ");
      const second = s.first ? ` on a second try (${firstNote(steps, s.first)})` : "";
      return `Checked on screens: ${passed} of ${total} steps passed${second}${untried ? `; ${untried}` : ""}.`;
    }
    case "failed":
      return hidden(steps, s.n) || s.n === 0
        ? `Checked on screens: ${stepName(steps, s.n)} failed, twice; the writer has the details.`
        : `Checked on screens: ${stepName(steps, s.n)} failed: ${sentence(s.what)}.`;
    case "flaky":
      return `Checked on screens: ${stepName(steps, s.n)} failed once in two tries, so it doesn't hold the merge.`;
    case "couldnt":
      return `Checked on screens: couldn't run it: ${sentence(s.why)}.`;
  }
}

/** What the first run found, in a few words, for a line about the second. */
function firstNote(steps: readonly UserStep[], first: Seen): string {
  if (first.kind === "couldnt") return "it couldn't run the first time";
  const f = first.failed[0];
  if (f) return `${stepName(steps, f.n)} failed the first time`;
  const u = first.untried[0];
  return u ? `${stepName(steps, u.n)} couldn't be tried the first time` : "the first try didn't pass";
}

/** The check's task's title, as the bot's Screens show its desktop. */
export const checkTitle = (prNumber: number) => `Check PR #${prNumber} on screens`;

/**
 * Where the PR's line sends people to watch a check's clip, its desktop's recording: `link`, which only the workspace's
 * members open (the train's host gives one where it can: fleetd cloud's web app), else where in fleetd the clip is.
 */
export const clipPart = (prNumber: number, link: string | undefined) =>
  link ? `[Watch the clip](${link}), for members only.` : `The clip is in fleetd, under the bot's Screens: ${checkTitle(prNumber)}.`;

/** The line while a check runs. */
export const runningLine = (steps: readonly UserStep[]) => `Being checked on screens: ${steps.length} step${steps.length === 1 ? "" : "s"}.`;

/** The line once PATCHES_MAX versions were checked. */
export const cappedLine = () => `Not checked on screens again: ${PATCHES_MAX} versions of this PR were checked already.`;

/** What the writer is told of a failed step: the step itself when they may see it, what the checker saw either way. */
export function forWriter(steps: readonly UserStep[], s: Extract<Settled, { kind: "failed" }>): string {
  const step = steps[s.n - 1];
  const what = `${upper(sentence(s.what))}.`;
  if (!step) return `A user agent tried the order's user steps on your PR's build, twice, and one failed both times: ${what}`;
  if (step.hidden === true) {
    return `A user agent tried the order's user steps on your PR's build, twice, and a hidden step failed both times. You don't see hidden steps; this is what the agent saw: ${what}`;
  }
  return `A user agent tried the order's user steps on your PR's build, twice, and ${stepName(steps, s.n)} failed both times.\nThe step: ${step.text.trim()}\nWhat the agent saw: ${what}`;
}

/** The checker's standing message: how to try the steps and report. The steps go after it at launch (stepsPart),
 * never into the task's stored prompt, which other agents can read. */
export const CHECKER_PROMPT = [
  "You try a change to an app the way a user would, on screens, and say whether each step works. You never see the change's code or diff, and you don't need to.",
  "",
  "1. Open a Linux desktop: `session_start` with kind linux_desktop. The app opens on it by itself: first a small window says how its start goes (building it, a throwaway hub with sample data, then the app), then the app's window. Take a screenshot about every 20 seconds until the app's window is up, for at most 5 minutes. If session_start's answer doesn't end with \"Its app is starting and opens on it by itself.\", the app won't come: record \"Couldn't run it:\" with what the answer says of its app (\"Its app didn't start: …\"), or that it says nothing of one, and stop.",
  "2. Do the steps below in order, the way a user would: click, type, scroll, and read what the screen shows. Take no workarounds: a step that can't be done the way it says has failed.",
  "3. Record your verdict once, with `report`:",
  '   - each step that failed: a blocking finding whose claim starts "Step N:" and says in one plain sentence what you saw, e.g. "Step 3: the Save button stays grey after typing a name".',
  '   - each step you couldn\'t try (it needs one that failed): a non-blocking finding starting "Step N couldn\'t be tried:" and why.',
  '   - the desktop or the app never came up: one non-blocking finding starting "Couldn\'t run it:" with what the screen shows, and nothing else.',
  `   - the summary: one line of at least ${SUMMARY_MIN} characters, e.g. "5 of 5 steps passed on the app as the PR builds it".`,
  "4. End the desktop with `session_end`, then stop. Your result is the summary line.",
  "",
  "In fleetd's sample data, the docs bot has an HTML artifact and a Markdown artifact with embedded pictures, linked in its latest chat message.",
  "Keep it short: at most 40 desktop actions in all. The desktop's recording is the clip people watch.",
].join("\n");

/** The steps as the checker gets them at launch: every one, hidden ones too, numbered in the order's order. */
export function stepsPart(steps: readonly UserStep[] | null): string {
  if (!steps || steps.length === 0) return 'The steps: the order has none now. Record "Couldn\'t run it: the order has no steps" and stop.';
  return ["The steps:", ...steps.map((s, i) => `${i + 1}. ${s.text.trim()}`)].join("\n");
}

const OPEN = "<!-- fleetd:screens -->";
const CLOSE = "<!-- /fleetd:screens -->";

/** The PR's description with `text` at its top, in place of the one put there before; the rest kept as it was. */
export function withLine(body: string | null | undefined, text: string): string {
  let rest = body ?? "";
  const at = rest.indexOf(OPEN);
  const end = rest.indexOf(CLOSE);
  if (at !== -1 && end > at) rest = rest.slice(0, at) + rest.slice(end + CLOSE.length);
  rest = rest.replace(/^\s+/, "");
  return `${OPEN}\n${text}\n${CLOSE}${rest ? `\n\n${rest}` : "\n"}`;
}
