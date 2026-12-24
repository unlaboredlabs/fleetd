// Whether a CI provider beside the repo's workflow files (Vercel, CircleCI) is still to report on a PR, by what it did
// on the PR's earlier heads and on the default branch. The hub and the cloud read their hosts and share this rule.
import { gatedName } from "./next_rules.ts";
import { CHECKS_START_WAIT_MS, CI_RUNNING_TIMEOUT_MS } from "./notes.ts";
import type { CheckRun, CommitStatus } from "./checks.ts";
import { isSha } from "./host_types.ts";
import { short } from "./rules.ts";
import { TRAIN_CONTEXT } from "./text.ts";

/** How many of the default branch's newest commits are read. */
export const CI_HISTORY = 10;
/** The pushes in a row a check stays silent on before its provider counts as gone. */
const SILENT_PUSHES = 2;

/** What a commit shows of a check; `at`: when it last reported there, `sha`: that commit, both as the host tells them. */
type Report = { check: string; provider?: string; at?: number; sha?: string };
/** A check, and the commit it last reported on. */
export type Seen = Report & { sha: string };
/** A check's newest report the train has read; `branches`: those it has read any report of the check on, this one or an older one. */
export type Known = Seen & { branches: string[] };

/** A push as the host tells it: the commit it left the branch at, and when. A commit's own date can be old or false. */
export type Push = { sha: string; at: number };

/** Pushes as the host lists them, newest first; `more`: its list was full, so older ones may be missing. */
export type Pushes = { pushes: Push[]; more: boolean };

/** Reads of a repo's commits; one that throws leaves it unknown whether CI is still to come. */
export type History = {
  /** The PR's heads fleetd knows of (its reviews'), its current one first. */
  heads: string[];
  /** When the PR opened, and its branch's pushes, newest first: none where the host doesn't tell them. */
  pr: () => Promise<{ opened?: string | null; pushes: Push[] }>;
  /** The default branch's name, its newest commits, newest first, and its pushes, as the PR's. */
  branch: () => Promise<string>;
  main: () => Promise<string[]>;
  mainPushes: () => Promise<Push[]>;
  /** The repo's newest pushes, over all its branches, as the PR's: other PRs' earlier heads too, but not those of forks. */
  others: () => Promise<Pushes>;
  /** The newest report of each of the repo's checks that the train has read (`remember`), whatever is listed of it now. */
  known: () => Known[];
  /** What a commit shows; `branch`: one it is on, to be remembered with its checks. */
  checks: (sha: string, branch?: string) => Promise<Shown>;
};

const time = (...stamps: (string | null | undefined)[]): number | undefined => stamps.map((s) => Date.parse(s ?? "")).find((t) => !Number.isNaN(t));
const hostname = (url: string | null | undefined) => (url && URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : undefined);
/** Whether two reports are of one check: two providers may each have a "build". */
const same = (a: Report, b: Report) => a.check === b.check && a.provider === b.provider;
const newest = (seen: Seen[]) => seen.reduce<Seen | undefined>((a, b) => (a && (a.at ?? 0) >= (b.at ?? 0) ? a : b), undefined);

/** The checks read of one commit; `sha`: that commit as the host names it, also when asked by a branch's name. */
export type Shown = { runs: CheckRun[]; statuses: CommitStatus[]; sha?: string };

/**
 * What reported on a commit but the train. GitHub Actions' runs only with `actions`: the repo's workflow files account
 * for them, or they are GitHub's own (Pages, Dependabot).
 */
export function reports({ runs, statuses, sha }: Shown, actions = false): Report[] {
  return [
    ...runs.filter((r) => actions || r.app?.slug !== "github-actions").map((r) => ({ check: r.name, provider: r.app?.slug ?? hostname(r.html_url), at: time(r.completed_at, r.started_at), ...(r.head_sha && { sha: r.head_sha.toLowerCase() }) })),
    ...statuses.map((s) => ({ check: s.context, provider: hostname(s.target_url), at: time(s.updated_at, s.created_at), ...(sha && { sha: sha.toLowerCase() }) })),
  ].filter((r) => r.check !== TRAIN_CONTEXT);
}

const keyOf = (r: Report) => JSON.stringify([r.check, r.provider]);

/**
 * Keeps in `known`, by check, the newest report the train has read, from what a commit shows: lists of commits are cut
 * off, and a report no longer listed is still one. `asked`: what the host was asked for, a commit or a branch. A report
 * that names no commit is on that commit, but not on that branch: it moves on. One with no time isn't kept, as nothing
 * could ever come after it. The branch is kept with the check: `asked` by its name, or `on`, the one the caller knows the
 * commit to be on.
 */
export function remember(known: Map<string, Known>, asked: string, shown: Shown, on?: string): void {
  const commit = isSha(asked) ? asked.toLowerCase() : undefined;
  const branch = commit === undefined ? asked : on;
  for (const r of reports(shown)) {
    const [last, sha] = [known.get(keyOf(r)), r.sha ?? commit];
    const newer = sha !== undefined && r.at !== undefined && r.at > (last?.at ?? 0);
    const kept = newer ? { ...r, sha, branches: last?.branches ?? [] } : last;
    if (!kept) continue;
    if (branch !== undefined && !kept.branches.includes(branch)) kept.branches.push(branch);
    known.set(keyOf(r), kept);
  }
}

/**
 * The PR's heads, its current one first, and when each was pushed: its pushes, reviewed or not, and those its reviews
 * know. Its branch's pushes from before it opened aren't the PR's, but the last of them, which it opened with: checks
 * could start there only then.
 */
async function headsOf(h: History): Promise<Map<string, number | undefined>> {
  const { opened, pushes } = await h.pr();
  const from = time(opened);
  const first = from === undefined ? -1 : pushes.findIndex((p) => p.at <= from);
  const own = from === undefined ? [] : (first < 0 ? pushes : pushes.slice(0, first + 1)).map((p) => ({ sha: p.sha, at: Math.max(p.at, from) }));
  const heads = new Map<string, number | undefined>([[h.heads[0]!, undefined]]);
  for (const p of own) if (heads.get(p.sha) === undefined) heads.set(p.sha, p.at);
  for (const sha of h.heads) if (!heads.has(sha)) heads.set(sha, own.find((p) => p.sha === sha)?.at);
  return heads;
}

/** The default branch: `newest`, its newest commits; `at`, its pushes; `look`, what a commit shows, read as the branch's where it is. */
async function mainOf(h: History) {
  const [branch, newest] = [await h.branch(), new Set(await h.main())];
  // Oldest first, so that a commit pushed twice has its newest time.
  const at = new Map((await h.mainPushes()).toReversed().map((p) => [p.sha, p.at]));
  const has = (sha: string) => newest.has(sha) || at.has(sha);
  const look = async (sha: string, actions = false): Promise<Seen[]> => reports(await h.checks(sha, has(sha) ? branch : undefined), actions).map((r) => ({ ...r, sha }));
  return { branch, newest, at, has, look };
}

/**
 * The check still to be waited for on a PR's silent head; undefined when there is none. One that reported on the PR's
 * earlier heads or on the default branch, also one the train read there on a commit no longer among its newest, is waited
 * for until its provider is gone: silent on `SILENT_PUSHES` pushes made after its last report, on other branches too, each
 * with `CHECKS_START_WAIT_MS` of its own before the next one counted or now (the time after which the train says that no
 * check started), so one outage over a burst of pushes is one silence.
 * The silent head has that time too, whatever came before it: a provider may skip pushes by their files. The default
 * branch's commits count only for a check seen there: one that runs on PRs alone is always silent on them. Where the repo's
 * list of pushes is cut off, a push counts only from when CI on those before it is over: a report the train never read may
 * be newer than an earlier one. A report or a push the host gives no time for never makes a provider gone.
 */
export async function waitsFor(h: History, now: number): Promise<Seen | undefined> {
  const head = h.heads[0]!;
  const own = reports(await h.checks(head)).map((r) => ({ ...r, sha: head }));
  if (own.length > 0) return newest(own);
  const heads = await headsOf(h);
  const main = await mainOf(h);
  const read = new Map<string, Seen[]>([[head, own]]);
  const look = async (sha: string) => {
    const seen = await main.look(sha);
    read.set(sha, seen);
    return seen;
  };
  const shows = (sha: string, check: Seen) => read.get(sha)?.some((s) => same(s, check)) === true;
  const reported = (check: Seen): (Seen & Partial<Known>)[] => [...[...read.values()].flat(), ...h.known()].filter((s) => same(s, check));
  const onMain = (check: Seen) => reported(check).some((s) => main.has(s.sha) || s.branches?.includes(main.branch));
  const waited = async (check: Seen): Promise<Seen | undefined> => {
    const all = reported(check);
    const last = newest(all)!;
    if (all.some((s) => s.at === undefined)) return last;
    // A fork's pushes aren't told. Once the default branch's newest commits show the check no more, its pushes alone
    // judge it, or the PR would wait for good.
    const pushed = heads.get(head);
    if (pushed === undefined ? [...main.newest].some((sha) => shows(sha, check)) : now - pushed < CHECKS_START_WAIT_MS) return last;
    const mains = onMain(check);
    const pushes = [...read.keys()].flatMap((sha) => {
      const at = heads.get(sha) ?? (mains ? main.at.get(sha) : undefined);
      return at !== undefined && !shows(sha, check) ? [at] : [];
    }).sort((a, b) => b - a);
    const goneSince = (since: number) => {
      let silent = 0;
      let until = now;
      for (const at of pushes) {
        if (at <= since || until - at < CHECKS_START_WAIT_MS) continue;
        silent++;
        until = at;
      }
      return silent >= SILENT_PUSHES;
    };
    if (!goneSince(last.at!)) return last;
    // Gone by this PR and the default branch: other PRs may show that it still reports, on an old push of theirs too.
    const { pushes: others, more } = await h.others();
    const begins = others.at(-1)?.at;
    if (begins === undefined || (more && !goneSince(Math.max(last.at!, begins + CI_RUNNING_TIMEOUT_MS)))) return last;
    for (const p of others) {
      if (!read.has(p.sha) && (await look(p.sha)).some((s) => same(s, check))) return await waited(check);
    }
    return undefined;
  };
  const before: Seen[] = [];
  for (const sha of heads.keys()) if (sha !== head) before.push(...(await look(sha)));
  // Newest first: the pushes after a commit's report are read by then, so a provider still at work ends it here.
  for (const sha of main.newest) {
    if (heads.has(sha)) continue;
    for (const s of await look(sha)) {
      const last = await waited(s);
      if (last) return last;
    }
  }
  // With those whose reports on the default branch have left the lists. One seen on other PRs alone may never run on this one.
  for (const s of [...before, ...h.known().filter(onMain)]) {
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
  const asked = (s: Seen) => (waits ? same(s, waits) : wanted.length === 0 || wanted.some((w) => gatedName(w, s.check)));
  const seen: Seen[] = [];
  // All of them: checks don't finish in the order of their pushes.
  const main = await mainOf(h);
  for (const sha of new Set([...(await headsOf(h)).keys(), ...main.newest, ...(await h.others()).pushes.map((p) => p.sha)])) seen.push(...(await main.look(sha, true)));
  seen.push(...h.known());
  return newest(seen.filter(asked)) ?? newest(seen);
}

/** What a note says of `lastSeen`, with no full stop. */
export function seenText(seen: Seen | undefined, wanted: string[]): string {
  const named = seen && (wanted.length === 0 || wanted.some((w) => gatedName(w, seen.check)));
  const waits = wanted.length > 0 && !named ? `It waits for ${wanted.join(", ")}, which no recent commit shows. ` : "";
  if (!seen) return waits ? waits.slice(0, -2) : "No earlier check is known on this repo";
  return `${waits}The last check seen was ${seen.check}${seen.provider ? ` (${seen.provider})` : ""}, on ${short(seen.sha)}`;
}
