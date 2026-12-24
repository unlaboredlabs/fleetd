// Whether a CI provider beside the repo's workflow files (Vercel, CircleCI) is still to report on a PR, by what it did
// on the heads of the repo's PRs. The hub and the cloud read their hosts and share this rule.
import { gatedName } from "./next_rules.ts";
import { CHECKS_START_WAIT_MS, CI_RUNNING_TIMEOUT_MS } from "./notes.ts";
import type { CheckRun, CommitStatus } from "./checks.ts";
import { isSha, type PullTimes } from "./host_types.ts";
import { short } from "./rules.ts";
import { TRAIN_CONTEXT } from "./text.ts";

/** How many of the default branch's newest commits are read, beside the PRs' heads, to find who reports at all. */
export const CI_HISTORY = 10;
/** The commits read at a time. */
const AT_ONCE = 10;
/** A PR's head read with no report this long after the last thing that happened on the PR needn't be read again. */
const OLD_MS = 24 * 60 * 60_000;
/** The PR heads a check stays silent on before its provider counts as gone. */
const SILENT_HEADS = 2;
/** What happens to a PR that may start CI, or end what kept a provider off it, with no push. */
const STARTS = new Set(["reopened", "ready_for_review", "base_ref_changed", "automatic_base_change_succeeded"]);

/** What a commit shows of a check; `at`: when it last reported there, `sha`: that commit, both as the host tells them. */
type Report = { check: string; provider?: string; at?: number; sha?: string };
/** A check, and the commit it last reported on. */
export type Seen = Report & { sha: string };
/** Every report the train has read, by check: when its `first` was, and the newest `on` each commit. */
export type Known = Map<string, { first: number; on: Map<string, Seen> }>;
/** The commits kept of each check. */
const KEPT = 1000;

/** A push as the host tells it: the commit it left `branch` at, and when. A commit's own date can be old or false. */
export type Push = { sha: string; at: number; branch?: string };

/** Pushes as the host lists them, newest first; `more`: its list was full, so older ones may be missing. */
export type Pushes = { pushes: Push[]; more: boolean };

/** Reads of a repo's commits; one that throws leaves it unknown whether CI is still to come. */
export type History = {
  repo: string;
  /** The PR's heads fleetd knows of (its reviews'), its current one first. */
  heads: string[];
  /** The PR, and its branch's pushes: none for a fork's, which are its own repo's. */
  pr: () => Promise<{ pull: PullTimes; pushes: Push[] }>;
  /** What happened to PR `n`, by the host's names (`reopened`), each with its time; undefined when not all is told. */
  acts: (n: number) => Promise<[string, number][] | undefined>;
  /** The default branch's newest commits, newest first. */
  main: () => Promise<string[]>;
  /** The repo's PRs, the one that changed last first; `more`: the list was full. */
  pulls: () => Promise<{ pulls: PullTimes[]; more: boolean }>;
  /** The repo's newest pushes, over all its branches, but not those of forks; none where the host doesn't tell them. */
  pushes: () => Promise<Pushes>;
  /** What the train has read of the repo (`remember`), whatever is listed of it now. */
  known: () => Known | undefined;
  /** `quiet`: when something last happened on the commit's PR, over a day ago: until it does again, no report comes after none. */
  checks: (sha: string, quiet?: number) => Promise<Shown>;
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
 * Keeps in `known` what a commit shows: lists of commits are cut off, and a report no longer listed is still one. `asked`:
 * what the host was asked for, a commit or a branch. A report that names no commit is on that commit, but not on that
 * branch: it moves on. One with no commit or time isn't kept, as nothing could ever come after it.
 */
export function remember(known: Known, asked: string, shown: Shown): void {
  for (const r of reports(shown)) {
    const sha = r.sha ?? (isSha(asked) ? asked.toLowerCase() : undefined);
    if (sha === undefined || r.at === undefined) continue;
    const { first, on } = known.get(keyOf(r)) ?? { first: r.at, on: new Map<string, Seen>() };
    known.set(keyOf(r), { first: Math.min(first, r.at), on });
    if (r.at > (on.get(sha)?.at ?? 0)) on.set(sha, { ...r, sha });
    if (on.size > KEPT) on.delete([...on.values()].reduce((a, b) => (b.at! < a.at! ? b : a)).sha);
  }
}

/** A PR's head: its commit, its push, when checks could start on it, and until when it was the head of an open PR. */
type Head = { sha: string; at: number; from: number; to: number; pull: PullTimes };

const isFork = (pull: PullTimes, repo: string) => pull.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase();

/** The heads `pull` had by `pushes`, its branch's, newest first: the last one before it opened is what it opened with. */
function headsOf(pull: PullTimes, pushes: Push[]): Head[] {
  const [opened, heads] = [time(pull.created_at), [] as Head[]];
  if (opened === undefined) return [];
  let to = time(pull.closed_at) ?? Infinity;
  for (const { sha, at } of pushes) {
    if (at >= to) continue;
    heads.push({ sha, at, from: Math.max(at, opened), to, pull });
    if (at <= opened) break;
    to = at;
  }
  return heads;
}

/**
 * What `otherCi` found: the check the PR waits for, or else the ones whose provider is gone, each with its last report.
 * `settles`, for a note: whether one more PR head that stays silent lets it go; undefined where none ever does.
 */
export type OtherCi = { waits?: Seen; gone: Seen[]; settles?: boolean };

/**
 * The check still to be waited for on a PR's silent head, if any. Each one that reported on any commit the train has
 * read is, until its provider is gone for PRs: silent on `SILENT_HEADS` heads of this or other PRs pushed after its last
 * report on a PR head, or after its first report anywhere if none was on one. Each needs `CHECKS_START_WAIT_MS` (the time
 * after which the train says that no check started) as the head of an open PR, apart from the other's, so one outage over
 * a burst of pushes is one silence. The silent head has that time too. It starts again when the PR is reopened, marked
 * ready or gets another base (`STARTS`).
 *
 * Pushes to the default branch, batches' branches and branches with no PR say neither that a provider is gone nor that it
 * isn't: it may run on PRs alone, or there alone. A draft's heads aren't silence, as a provider may skip drafts, nor are a
 * fork's, whose pushes aren't told; a report on one counts. Where a list of the host's is cut off, a head counts only from
 * when CI on what is missing is over. A report the host gives no time for never makes a provider gone, nor does a host
 * that tells no pushes: there, only this PR's heads and the default branch say who reports.
 */
export async function otherCi(h: History, now: number, note = false): Promise<OtherCi> {
  const read = new Map<string, Seen[]>();
  const look = async (sha: string, at = now) => {
    if (!read.has(sha)) read.set(sha, reports(await h.checks(sha, now - at > OLD_MS ? at : undefined)).map((r) => ({ ...r, sha })));
    return read.get(sha)!;
  };
  const here = newest(await look(h.heads[0]!));
  if (here) return { waits: here, gone: [] };
  const { pull, pushes: own } = await h.pr();
  const listed = await h.pushes();
  const told = listed.pushes.length > 0;
  const { pulls, more } = told ? await h.pulls() : { pulls: [], more: false };
  const branches = Map.groupBy(listed.pushes, (p) => p.branch);
  const others = pulls.filter((p) => p.number !== pull.number && !p.head.ref.endsWith("train/batch"));
  const mine = headsOf(pull, own);
  const heads = [...mine, ...others.filter((p) => !isFork(p, h.repo)).flatMap((p) => headsOf(p, branches.get(p.head.ref) ?? []))];
  // Every commit listed as a PR's head, a fork's too, whatever else it is, and when something last happened on that PR.
  const listedHeads = [...heads, ...others.map((p) => ({ sha: p.head.sha, pull: p }))].map((x): [string, number] => [x.sha, time(x.pull.updated_at) ?? now]);
  const onPrs = new Map([...listedHeads.sort((a, b) => a[1] - b[1]), ...h.heads.map((sha): [string, number] => [sha, now])]);
  const elsewhere = new Set(listed.pushes.map((p) => p.sha)).difference(onPrs);
  const start = mine.find((x) => x.sha === h.heads[0])?.from ?? time(pull.updated_at) ?? now;
  const cut = Math.max(...[...(listed.more ? [listed.pushes.at(-1)?.at] : []), ...(more ? [time(pulls.at(-1)?.updated_at)] : [])].map((t) => (t ?? now) + CI_RUNNING_TIMEOUT_MS), 0);
  const reported = (check: Seen): Seen[] => [...[...read.values()].flat().filter((s) => same(s, check)), ...(h.known()?.get(keyOf(check))?.on.values() ?? [])];
  const onPr = (check: Seen) => newest(reported(check).filter((s) => !elsewhere.has(s.sha)));
  /** When each PR's checks could last start with no push, by its events. */
  const started = new Map<number, number>();
  const startOf = async (n: number) => {
    if (!started.has(n)) started.set(n, Math.max(0, ...((await h.acts(n))?.filter(([act]) => STARTS.has(act)).map(([, at]) => at || now) ?? [now])));
    return started.get(n)!;
  };
  /**
   * The heads `check` may have stayed silent on, the last to start first, by what is read so far: a head not read yet is
   * taken for silent, and one whose PR's events aren't for started when pushed. So these only get fewer.
   */
  const silent = (check: Seen): Head[] => {
    const all = reported(check);
    if (all.some((s) => s.at === undefined)) return [];
    const since = Math.max(cut, onPr(check)?.at ?? Math.min(h.known()?.get(keyOf(check))?.first ?? now, ...all.map((s) => s.at!)));
    return heads.map((x) => ({ ...x, from: Math.max(x.from, started.get(x.pull.number) ?? 0) }))
      .filter((x) => !x.pull.draft && x.at > since && Math.min(x.to, now) - x.from >= CHECKS_START_WAIT_MS && !read.get(x.sha)?.some((s) => same(s, check)))
      .sort((a, b) => b.from - a.from);
  };
  /** How many it surely did, each apart from the others. Events of PRs are read until that's `SILENT_HEADS`, or can't be `least`. */
  const silences = async (check: Seen, least = SILENT_HEADS): Promise<number> => {
    const [sure, unsure] = [new Set<string>(), [] as Head[]];
    let until = now;
    for (const x of silent(check)) {
      if (!started.has(x.pull.number)) unsure.push(x);
      else if (!sure.has(x.sha) && Math.min(x.to, until) - x.from >= CHECKS_START_WAIT_MS) {
        sure.add(x.sha);
        until = x.from;
      }
    }
    if (sure.size >= SILENT_HEADS || unsure.length === 0 || sure.size + unsure.length < least) return sure.size;
    await startOf(unsure[0]!.pull.number);
    return silences(check, least);
  };
  /** Each check known, by its last report, the newest first. */
  const found = () => {
    const seen = [...[...read.values()].flat(), ...(told ? [...(h.known()?.values() ?? [])].flatMap(({ on }) => [...on.values()].slice(0, 1)) : [])];
    return [...new Map(seen.map((s) => [keyOf(s), s])).values()].map((s) => newest(reported(s))!).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  };
  const shas = [...new Set([...h.heads, ...mine.map((x) => x.sha), ...(await h.main()), ...heads.map((x) => x.sha), ...onPrs.keys()])];
  for (let i = 0; i < shas.length; i += AT_ONCE) {
    await Promise.all(shas.slice(i, i + AT_ONCE).map((sha) => look(sha, onPrs.get(sha))));
    // What is still to be read can't end these waits: a report on a PR head only gets newer, and its silent heads fewer.
    const waits = note ? undefined : found().find((s) => !told || now - start < CHECKS_START_WAIT_MS || (onPr(s) && silent(s).length < SILENT_HEADS));
    if (waits) return { waits, gone: [] };
  }
  const all = found();
  for (const s of all) {
    if (told && (await silences(s)) >= SILENT_HEADS && now - Math.max(start, await startOf(pull.number)) >= CHECKS_START_WAIT_MS) continue;
    return { waits: s, gone: [], ...(note && told && { settles: (await silences(s, 1)) === 1 }) };
  }
  return { gone: all };
}

/** What a note says of a check, and `otherCi`'s `settles`. */
type Last = Seen & { settles?: boolean };

/**
 * The check a note about a silent head names, where it reported last on the PR, the default branch or other PRs: one of
 * those asked for by name (`wanted`: required, or the repo's file's), else the one `otherCi` waits for, else any.
 */
export async function lastSeen(h: History, now: number, wanted: string[]): Promise<Last | undefined> {
  const { waits, settles } = wanted.length > 0 ? {} as OtherCi : await otherCi(h, now, true);
  const asked = (s: Seen) => (waits ? same(s, waits) : wanted.length === 0 || wanted.some((w) => gatedName(w, s.check)));
  const seen: Seen[] = [];
  // All of them: checks don't finish in the order of their pushes.
  for (const sha of new Set([...h.heads, ...(await h.pr()).pushes.map((p) => p.sha), ...(await h.main()), ...(await h.pushes()).pushes.map((p) => p.sha)])) seen.push(...reports(await h.checks(sha), true).map((r) => ({ ...r, sha })));
  for (const { on } of h.known()?.values() ?? []) seen.push(...on.values());
  const last = newest(seen.filter(asked)) ?? newest(seen);
  return last && { ...last, settles };
}

const nameOf = (s: Seen) => `${s.check}${s.provider ? ` (${s.provider})` : ""}`;

/** What the train says of the checks it no longer waits for, with no full stop. */
export const goneText = (gone: Seen[]): string => `no longer waits for ${gone.map((s) => `${nameOf(s)}, last seen on ${short(s.sha)}`).join("; ")}`;

/** What a note says of `lastSeen`, with no full stop. */
export function seenText(seen: Last | undefined, wanted: string[]): string {
  const named = seen && (wanted.length === 0 || wanted.some((w) => gatedName(w, seen.check)));
  const waits = wanted.length > 0 && !named ? `It waits for ${wanted.join(", ")}, which no recent commit shows. ` : "";
  if (!seen) return waits ? waits.slice(0, -2) : "No earlier check is known on this repo";
  const minutes = `${CHECKS_START_WAIT_MS / 60_000} minutes`;
  const rule = seen.settles
    ? `one more push to a pull request that is ready and not a fork's settles it: once that one is silent for ${minutes} too, the train stops waiting for it`
    : `the train stops waiting for it after two pull request heads pushed since, each silent for ${minutes}`;
  return `${waits}The last check seen was ${nameOf(seen)}, on ${short(seen.sha)}${seen.settles === undefined ? "" : `. If its provider is gone, ${rule}`}`;
}
