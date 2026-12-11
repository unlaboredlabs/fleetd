// The bench's cases: past orders of this workspace, frozen (freeze.ts) with their brief, starting commit and what
// really happened, and kept on the private side only: the bot's `bench-cases` report and the devbox's bench home
// (FLEETD_BENCH_HOME, default ~/.fleetd-bench), never this repo. This file holds their shape and the rules that pick
// and clean them; no case is in it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The bench's private home on this machine: cases, mirrors, runs and results. */
export const BENCH_HOME = process.env.FLEETD_BENCH_HOME || path.join(os.homedir(), ".fleetd-bench");
export const CASES_FILE = path.join(BENCH_HOME, "cases.json");
/** The bot's reports the bench keeps: its cases, and the baseline's card and numbers. */
export const CASES_REPORT = "bench-cases";
export const BASELINE_CARD = "bench-baseline";
export const BASELINE_DATA = "bench-baseline-data";

export type Repo = "fleetd" | "fleetd-cloud";
export const GITHUB: Record<Repo, string> = { fleetd: "unlaboredlabs/fleetd", "fleetd-cloud": "unlaboredlabs/fleetd-cloud" };

export interface Case {
  /** `<repo>#<pr>`. */
  readonly id: string;
  readonly repo: Repo;
  readonly title: string;
  /** The writer's brief as its lead wrote it, with secrets and private data taken out (`scrub`). */
  readonly brief: string;
  /** The commit the writer started from (its task's base). */
  readonly base: string;
  /** The paths its task claimed. */
  readonly paths: ReadonlyArray<string>;
  /** What it ran on: the model and reasoning its profile meant. */
  readonly model: string;
  readonly reasoning: string;
  /** Where the merged change landed, by its files: hub, node, cli, desktop, site, … */
  readonly area: string;
  /** By the merged diff's changed lines: s < 80, m < 400, l beyond. */
  readonly size: "s" | "m" | "l";
  readonly history: History;
}

export interface History {
  readonly pr: number;
  /** The commit that landed the PR on main: its diff is the merged change. */
  readonly merged: string;
  readonly mergedAt: string;
  /** The merged diff: its files, lines, test files and sha256 (of `git show --format= <merged>`). */
  readonly diff: { readonly files: number; readonly additions: number; readonly deletions: number; readonly tests: ReadonlyArray<string>; readonly paths: ReadonlyArray<string>; readonly sha256: string };
  /** Review rounds the PR took before it merged (a round: every review of one head, a panel's or a council's members
   * and their checkers together), and how many of them blocked it (sent it back to its writer). */
  readonly reviewRounds: number;
  readonly blockedRounds: number;
  /** One review round, which passed: merged with no fix. */
  readonly mergedClean: boolean;
  /** A later commit on main reverted it. */
  readonly reverted: boolean;
  /** Later PRs whose description said "Fixes a bug from: #<pr>". */
  readonly brokeLater: ReadonlyArray<number>;
  /** The writer's own time, from its start to its end, in minutes. */
  readonly writerMinutes: number;
}

export interface CaseSet {
  readonly frozenAt: string;
  /** In sample order: the first N are the sample of size N, a mix of repos, sizes, areas and outcomes. */
  readonly cases: ReadonlyArray<Case>;
}

export const loadCases = (file = CASES_FILE): CaseSet => JSON.parse(fs.readFileSync(file, "utf8")) as CaseSet;

export const saveCases = (set: CaseSet, file = CASES_FILE) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(set, null, 1)}\n`, { mode: 0o600 });
};

/** The words above the cases in their report (reports.ts holds the data): a person sees which orders they are. */
export const casesIntro = (set: CaseSet) =>
  [
    "# The bench's cases",
    "",
    `${set.cases.length} past orders of this workspace, frozen ${set.frozenAt} by tests/lab/bench/freeze.ts, in sample order. Private: never copy them into a repo.`,
    "",
    "| Case | Size, area | Review rounds (blocked) | Merged clean |",
    "|---|---|---|---|",
    ...set.cases.map((c) => `| ${c.id} | ${c.size}, ${c.area} | ${c.history.reviewRounds} (${c.history.blockedRounds}) | ${c.history.mergedClean ? "yes" : "no"} |`),
  ].join("\n");

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
  /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/gu,
];

/**
 * `text` with secrets and private data replaced by a placeholder: keys and tokens, a URL's credentials, e-mail
 * addresses, IP addresses but loopback's, private network host names, this machine's host name and home directory.
 * `extra`: more words to replace (people's or machines' names), each as `<private>`.
 */
export const scrub = (text: string, extra: ReadonlyArray<string> = []) => {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "<secret>");
  out = out
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/gu, "$1<credentials>@")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, (m) => (m.endsWith("noreply.github.com") || m.endsWith("anthropic.com") ? m : "<email>"))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, (m) => (m.startsWith("127.") || m === "0.0.0.0" ? m : "<ip>"))
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/gu, "<host>")
    // A long run of mixed letters and digits that isn't a commit (hex) or a path or word: a key someone pasted.
    .replace(/(?<![\w/.-])(?=[A-Za-z0-9_+/=-]*[0-9])(?=[A-Za-z0-9_+/=-]*[A-Z])(?=[A-Za-z0-9_+/=-]*[a-z])[A-Za-z0-9_+/=-]{36,}(?![\w/.-])/gu, "<secret>");
  const home = os.homedir();
  out = out.replaceAll(home, "~");
  const host = os.hostname();
  const words = [...(host.length >= 3 ? [host] : []), ...extra].filter((w) => w.length >= 3);
  for (const word of words) out = out.replace(new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "giu"), "<private>");
  return out;
};

/**
 * Why a brief can't be replayed on a throwaway hub with local git only, or undefined when it can: it needs something
 * before its writer can start (a GitHub read, a report, an attachment, a device or browser session, a sign-in, another
 * PR) or its deliverable is something other than a pushed branch. A live check after the change (a deploy, the real
 * cloud) is no reason: its writer does the change and says it couldn't check live, as a replay's writer is told.
 */
export const notReplayable = (brief: string): string | undefined => {
  const needs: ReadonlyArray<[RegExp, string]> = [
    [/\bgh\s+(?:pr|run|api|issue|workflow|release|search)\b/u, "reads GitHub"],
    [/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues|actions|commit|compare)\b/u, "reads GitHub"],
    [/\bartifact:/u, "reads a report"],
    [/\b(?:attachment_read|F\d{3,})\b/u, "reads an attachment"],
    [/\b(?:session_start|agent-browser|agent-device|simulator|mac sim|mac run|mac phone|TestFlight|App Store Connect|Xcode|request_takeover)\b/u, "needs a browser or a device"],
    [/\b(?:request_sign_in|fill_credential|sign in to|log in to|vault login)\b/iu, "needs a sign-in"],
    [/\b(?:wait_ci|merged: true)\b|\b(?:wait for|after|once|until) #\d+ (?:merges|lands|is merged)\b/iu, "waits on a PR"],
    [/\b(?:fleetd-cloud PR|cloud PR #|stack(?:ed)? (?:on|PR))\b/iu, "builds on another PR"],
    [/\b(?:share_port|publish_artifact)\b/u, "publishes something"],
  ];
  for (const [pattern, why] of needs) if (pattern.test(brief)) return why;
  return undefined;
};

/**
 * A sample of `n` cases with every size in it: small, medium and large in turn, each in the frozen order. The same
 * cases for the same `n`, so a variant's sample is its baseline's.
 */
export const sampleOf = (cases: ReadonlyArray<Case>, n: number): Array<Case> => {
  const bySize = (["s", "m", "l"] as const).map((size) => cases.filter((c) => c.size === size));
  const out: Array<Case> = [];
  for (let i = 0; out.length < Math.min(n, cases.length); i++) for (const group of bySize) if (i < group.length && out.length < n) out.push(group[i]!);
  return out;
};

/** The size of a merged change by its changed lines. */
export const sizeOf = (lines: number): Case["size"] => (lines < 80 ? "s" : lines < 400 ? "m" : "l");

/** Where a merged change landed: the part most of its non-test files are in. */
export const areaOf = (repo: Repo, files: ReadonlyArray<string>): string => {
  const part = (f: string) => {
    if (repo === "fleetd-cloud") return f.startsWith("src/") ? `cloud/${f.split("/")[1]?.replace(/\.ts$/u, "") ?? "src"}` : `cloud/${f.split("/")[0]}`;
    if (f.startsWith("fleetd/src/")) return f.split("/")[2] ?? "fleetd";
    if (f.startsWith("app/")) return f.split("/")[1] ?? "app";
    if (f.startsWith("docs/site/")) return "site";
    if (f.startsWith("fleetd/")) return "fleetd";
    return f.split("/")[0] ?? "repo";
  };
  const own = files.filter((f) => !isTest(f));
  const counts = new Map<string, number>();
  for (const f of own.length > 0 ? own : files) counts.set(part(f), (counts.get(part(f)) ?? 0) + 1);
  return [...counts].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "repo";
};

export const isTest = (file: string) => /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file);
