// Whether a CI provider beside the repo's workflow files (Vercel, CircleCI) is still to report on a PR, by what it did
// on the PR's earlier heads and on the default branch. The hub and the cloud read their hosts and share this rule.
import { gatedName } from "./next_rules.ts";
import { CHECKS_START_WAIT_MS } from "./notes.ts";
import type { CheckRun, CommitStatus } from "./checks.ts";
import { short } from "./rules.ts";
import { TRAIN_CONTEXT } from "./text.ts";

/** How many of the default branch's newest commits are read. */
export const CI_HISTORY = 10;
/** The pushes in a row a check stays silent on before its provider counts as gone. */
const SILENT_PUSHES = 2;

/** What a commit shows of a check; `at`: when it last reported there, as the host tells it. */
type Report = { check: string; provider?: string; at?: number };
/** A check, and the commit it last reported on. */
export type Seen = Report & { sha: string };

/** Reads of a repo's commits; one that throws leaves it unknown whether CI is still to come. */
export type History = {
  /** The PR's heads, its current one first. */
  heads: string[];
  /** The default branch's newest commits, newest first. */
  main: () => Promise<string[]>;
  /** Other PRs' heads, which only a note looks at. */
  others?: () => Promise<string[]>;
  checks: (sha: string) => Promise<{ runs: CheckRun[]; statuses: CommitStatus[] }>;
  /** When `sha` was pushed to the default branch or to the PR's, as the host says: a commit's own date can be old or false. */
  pushed: (sha: string, onMain: boolean) => Promise<number | undefined>;
};

const time = (...stamps: (string | null | undefined)[]): number | undefined => stamps.map((s) => Date.parse(s ?? "")).find((t) => !Number.isNaN(t));
const hostname = (url: string | null | undefined) => (url && URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : undefined);
/** Whether two reports are of one check: two providers may each have a "build". */
const same = (a: Report, b: Report) => a.check === b.check && a.provider === b.provider;
const newest = (seen: Seen[]) => seen.reduce<Seen | undefined>((a, b) => (a && (a.at ?? 0) >= (b.at ?? 0) ? a : b), undefined);

/**
 * What reported on a commit but the train. GitHub Actions' runs only with `actions`: the repo's workflow files account
 * for them, or they are GitHub's own (Pages, Dependabot).
 */
export function reports({ runs, statuses }: { runs: CheckRun[]; statuses: CommitStatus[] }, actions = false): Report[] {
  return [
    ...runs.filter((r) => actions || r.app?.slug !== "github-actions").map((r) => ({ check: r.name, provider: r.app?.slug ?? hostname(r.html_url), at: time(r.completed_at, r.started_at) })),
    ...statuses.map((s) => ({ check: s.context, provider: hostname(s.target_url), at: time(s.updated_at, s.created_at) })),
  ].filter((r) => r.check !== TRAIN_CONTEXT);
}

/**
 * The check still to be waited for on a PR's silent head; undefined when there is none. One that reported on the PR's
 * earlier heads or on the default branch is waited for until its provider is gone: silent on `SILENT_PUSHES` pushes made
 * after its last report, each with `CHECKS_START_WAIT_MS` of its own before the next one counted or now (the time after
 * which the train says that no check started), so one outage over a burst of pushes is one silence. The silent head has
 * that time too, whatever came before it: a provider may skip pushes by their files. The default branch's commits
 * count only for a check seen there: one that runs on PRs alone is always silent on them. A report or a push the host
 * gives no time for never makes a provider gone.
 */
export async function waitsFor(h: History, now: number): Promise<Seen | undefined> {
  const read: { sha: string; onMain: boolean; seen: Seen[]; pushed?: Promise<number | undefined> }[] = [];
  const look = async (sha: string, onMain: boolean) => {
    const seen = reports(await h.checks(sha)).map((r) => ({ ...r, sha }));
    read.push({ sha, onMain, seen });
    return seen;
  };
  const pushed = (c: (typeof read)[number]) => (c.pushed ??= h.pushed(c.sha, c.onMain));
  const waited = async (check: Seen): Promise<Seen | undefined> => {
    const shows = (c: (typeof read)[number]) => c.seen.some((s) => same(s, check));
    const all = read.flatMap((c) => c.seen.filter((s) => same(s, check)));
    const last = newest(all)!;
    if (all.some((s) => s.at === undefined)) return last;
    const head = await pushed(read[0]!);
    if (head === undefined || now - head < CHECKS_START_WAIT_MS) return last;
    const onMain = read.some((c) => c.onMain && shows(c));
    const pushes: number[] = [];
    for (const c of read) {
      if (shows(c) || (c.onMain && !onMain)) continue;
      const at = await pushed(c);
      if (at !== undefined && at > last.at!) pushes.push(at);
    }
    let silent = 0;
    let until = now;
    for (const at of pushes.sort((a, b) => b - a)) {
      if (until - at < CHECKS_START_WAIT_MS) continue;
      silent++;
      until = at;
    }
    return silent >= SILENT_PUSHES ? undefined : last;
  };
  const heads = [...new Set(h.heads)];
  const before: Seen[] = [];
  for (const sha of heads) {
    const seen = await look(sha, false);
    if (sha === heads[0] && seen.length > 0) return newest(seen);
    before.push(...seen);
  }
  // Newest first: the pushes after a commit's report are read by then, so a provider still at work ends it here.
  for (const sha of await h.main()) {
    if (heads.includes(sha)) continue;
    for (const s of await look(sha, true)) {
      const last = await waited(s);
      if (last) return last;
    }
  }
  for (const s of before) {
    const last = await waited(s);
    if (last) return last;
  }
  return undefined;
}

/**
 * The check a note about a silent head names, where it reported last on the PR, the default branch or other PRs: one of
 * those asked for by name (`wanted`: required, or the repo's file's), else the one `waitsFor` waits for, else any.
 */
export async function lastSeen(h: History, now: number, wanted: string[]): Promise<Seen | undefined> {
  const waits = wanted.length > 0 ? undefined : await waitsFor(h, now);
  const seen: Seen[] = [];
  for (const sha of new Set([...h.heads, ...(await h.main()), ...((await h.others?.()) ?? [])])) seen.push(...reports(await h.checks(sha), true).map((r) => ({ ...r, sha })));
  return newest(seen.filter((s) => (waits ? same(s, waits) : wanted.some((w) => gatedName(w, s.check))))) ?? newest(seen);
}

/** What a note says of `lastSeen`, with no full stop. */
export function seenText(seen: Seen | undefined, wanted: string[]): string {
  const named = seen && (wanted.length === 0 || wanted.some((w) => gatedName(w, seen.check)));
  const waits = wanted.length > 0 && !named ? `It waits for ${wanted.join(", ")}, which no recent commit shows. ` : "";
  if (!seen) return waits ? waits.slice(0, -2) : "No earlier check is known on this repo";
  return `${waits}The last check seen was ${seen.check}${seen.provider ? ` (${seen.provider})` : ""}, on ${short(seen.sha)}`;
}
