// Whether any CI runs on a PR, for a head nothing reported on: a missing check may only not have started yet, so the
// train reads what would start one (the hub's service.ts `hasCi`, the same rule).
import { isOwn } from "fleetd/shared/git_host";
import { landBranch } from "./own_host.ts";
import type { Change } from "fleetd/contracts";
import { CI_HISTORY, type History, lastSeen, mayLack, otherCi, reports, type Seen, seenText } from "fleetd/hub/train/other_ci";
import { type Copies, prHasWorkflow, runsOnPr } from "fleetd/hub/train/pr_workflows";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import { perInstance, type Service } from "../area.ts";
import { reportedOn } from "./github.ts";
import type { Pull, TrainGithub } from "./host.ts";
import { baseOf } from "./main_ci.ts";
import { knownCi } from "./records.ts";
import { fastOf, settingsOf } from "./settings.ts";

/** A push's time and its PR's events come from two clocks of GitHub's: this far apart they may be the same moment. */
const PUSH_SLACK_MS = 5000;
/** Commits whose workflow files this instance keeps, as a commit's files never change; past it the oldest goes. */
const COMMITS_KEPT = 32;
const filesAt = perInstance(() => new Map<string, [string, string][]>());
/** How long what other commits than the PR's head show is kept, as on the hub: a repo may have a hundred PR heads to read. */
const HISTORY_TTL_MS = 10 * 60_000;
/** Per team and repo, what this instance read for `historyOf`, and since when. */
const histories = perInstance(() => new Map<string, [number, Map<string, unknown>]>());
/** The PR heads that showed no report a day after the last thing on their PR, and when that was: not read again until the next. */
const silentHeads = perInstance(() => new Map<string, number>());
const SILENT_KEPT = 10_000;
const keyOf = (team: string, repo: string) => `${team}\u0000${repo.toLowerCase()}`;

/** The heads the Change was reviewed at, where CI that reports only on PRs may have reported. */
export const earlierHeads = (change: Change) => (change.reviews ?? []).map((r) => r.prHeadSha).filter((h): h is string => typeof h === "string");

/** The files at a commit never change. Which of them the repo has switched off can. */
async function activeFiles(github: TrainGithub, service: Service, team: string, repo: string, sha: string, disabled: string[]) {
  const kept = filesAt(service);
  const key = `${keyOf(team, repo)}\u0000${sha}`;
  const files = kept.get(key) ?? (await github.workflowFiles(service, team, repo, sha));
  if (!kept.has(key) && kept.size >= COMMITS_KEPT) kept.delete(kept.keys().next().value as string);
  kept.set(key, files);
  return files.filter(([path]) => !disabled.includes(path));
}

/** The workflow files on the PR's head and on its base's tip, without those switched off in the repo's settings. */
async function copiesOf(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, head: string, disabled: string[]): Promise<Copies> {
  const at = (sha: string) => activeFiles(github, service, team, repo, sha, disabled);
  const tip = await github.branchSha(service, team, repo, pull.base.ref);
  const [baseFiles, headFiles] = await Promise.all([at(tip), at(head)]);
  return { base: baseFiles, head: headFiles, current: () => github.contains(service, team, repo, tip, head) };
}

/** Whether the PR's branch is the repo's own: a fork's pushes are its own repo's, not told here. */
const inRepo = (pull: Pull, repo: string) => pull.head.repo?.full_name?.toLowerCase() === repo.toLowerCase();

/** What the hub's other_ci.ts reads of the PR's repo, whose default branch is `main`. */
function historyOf(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, earlier: readonly string[], main: string): History {
  const [all, key, now] = [histories(service), keyOf(team, repo), service.clock.now()];
  const kept = async <T>(what: string, read: () => Promise<T>): Promise<T> => {
    for (const [old, [since]] of all) if (now - since >= HISTORY_TTL_MS) all.delete(old);
    const known = all.get(key)?.[1] ?? new Map<string, unknown>();
    if (!all.has(key)) all.set(key, [now, known]);
    if (!known.has(what)) known.set(what, await read());
    return known.get(what) as T;
  };
  const head = pull.head.sha.toLowerCase();
  if (isOwn(pull.number)) pull = { ...pull, head: { ...pull.head, ref: landBranch(pull.number) } };
  return {
    repo,
    heads: [head, ...earlier.map((h) => h.toLowerCase())],
    pr: async () => ({ pull, pushes: inRepo(pull, repo) ? (await github.pushes(service, team, repo, pull.head.ref)).pushes : [] }),
    acts: (n) => kept(`acts ${n}`, () => github.pullEvents(service, team, repo, n, 0)),
    main: () => kept("commits", () => github.recentCommits(service, team, repo, main, CI_HISTORY)),
    pulls: () => kept("pulls", () => github.recentPulls(service, team, repo)),
    open: () => kept("open", async () => (await github.openPulls(service, team, repo)).map((p) => p.head.sha.toLowerCase())),
    pushes: () => kept("pushes", () => github.pushes(service, team, repo)),
    known: () => reportedOn(service, team, repo),
    checks: async (sha, quiet) => {
      const silent = silentHeads(service);
      if (quiet !== undefined && silent.get(`${key}@${sha}`) === quiet) return { runs: [], statuses: [] };
      const read = () => github.checks(service, team, repo, sha);
      const shown = sha === head ? await read() : await kept(`checks ${sha}`, read);
      if (quiet !== undefined && reports(shown).length === 0 && !mayLack(shown)) silent.set(`${key}@${sha}`, quiet);
      if (silent.size > SILENT_KEPT) silent.delete(silent.keys().next().value as string);
      return shown;
    },
  };
}

/** The check a note about the PR's silent head names (`seen`; none: no commit of the repo shows any), and what it says of it. */
export async function lastCheck(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, earlier: readonly string[]): Promise<{ seen: Seen | undefined; text: string }> {
  const { required, settings } = await fastOf(github, service, team, repo, pull.base.ref);
  const wanted = [...new Set([...required.names, ...(settings?.fastChecks ?? [])])].filter((c) => c !== TRAIN_CONTEXT);
  const history = historyOf(github, service, team, repo, pull, earlier, pull.base.repo?.default_branch ?? pull.base.ref);
  const seen = await lastSeen(history, service.clock.now(), wanted);
  return { seen, text: seenText(seen, wanted) };
}

/** Whether a workflow file of the PR's base or head runs on it; what GitHub doesn't tell for sure counts as one that does. */
async function runsWorkflow(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, head: string, disabled: string[]): Promise<boolean> {
  const base = pull.base.ref;
  if (isOwn(pull.number)) {
    const branch = landBranch(pull.number);
    const files = await activeFiles(github, service, team, repo, head, disabled);
    const runs = (pushed?: string[]) => runsOnPr(files, { base, head: branch, ...(pushed ? { pushed } : {}) }, (event) => event === "push");
    const result = runs();
    if (result !== "pushed") return result !== false;
    const push = await github.headPush(service, team, repo, branch, head);
    return !push || runs(await github.pushedFiles(service, team, repo, base, head, push.before)) !== false;
  }
  const copies = await copiesOf(github, service, team, repo, pull, head, disabled);
  const push = async () => (inRepo(pull, repo) ? await github.headPush(service, team, repo, pull.head.ref, head) : undefined);
  return await prHasWorkflow(copies, { base, head: pull.head.ref }, {
    paths: async () => (await github.pullFiles(service, team, repo, pull.number))?.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path])),
    pushed: async () => {
      const made = await push();
      return made && (await github.pushedFiles(service, team, repo, base, head, made.before));
    },
    acts: async () => {
      const made = await push();
      const opened = Date.parse(String(pull.created_at));
      const since = made && (await github.pullEvents(service, team, repo, pull.number, made.at - PUSH_SLACK_MS));
      if (!made || !since || Number.isNaN(opened)) return undefined;
      return new Set([...since.map(([act]) => act), ...(made.at <= opened + PUSH_SLACK_MS ? ["opened"] : []), ...(made.at >= opened - PUSH_SLACK_MS ? ["synchronize"] : [])]);
    },
  });
}

/** No required checks but the train's own and none the repo asks the train to wait for. */
async function noChecksRequired(github: TrainGithub, service: Service, team: string, repo: string, base: string) {
  const [required, settings] = await Promise.all([
    github.required(service, team, repo, base),
    settingsOf(github, service, team, repo, base, true),
  ]);
  return required.complete && required.names.every((c) => c === TRAIN_CONTEXT) && settings?.fastChecks.length === 0;
}

/** A previous read can tell a launch to keep the CI instructions. Only a full read can switch them off. */
export async function reviewWithoutCi(github: TrainGithub, service: Service, team: string, change: Change, pull: Pull): Promise<boolean> {
  const { repo, headSha } = change;
  if (pull.state !== "open" || pull.draft || pull.head.sha.toLowerCase() !== headSha) return false;
  for (const { on } of reportedOn(service, team, repo).values()) if (on.has(headSha)) return false;
  // On the first PR the watch may not have recorded the default branch yet. The PR's target can be a stack branch.
  const main = await service.db.transaction(team, async (tx) => {
    if (await knownCi(tx, repo, pull.base.ref)) return;
    return pull.base.repo?.default_branch || await baseOf(tx, repo);
  });
  return !!main && withoutCi(github, service, team, repo, pull, earlierHeads(change), main);
}

type WriterRule = (branch: string) => boolean;
const writers = perInstance(() => new Map<string, { since: number; read: Promise<WriterRule | undefined> }>());

/** Share even an in-flight read between writers. Cache the base's evidence, never one writer's branch decision. */
export function writerWithoutCi(github: TrainGithub, service: Service, team: string, repo: string, base: string): Promise<WriterRule | undefined> {
  const kept = writers(service);
  const key = `${keyOf(team, repo)}\u0000${base}`;
  const now = service.clock.now();
  for (const [k, item] of kept) if (now - item.since >= HISTORY_TTL_MS) kept.delete(k);
  const old = kept.get(key);
  if (old) {
    // A requirement learned since this read (even by another instance) takes precedence.
    return old.read.then(async (rule) => {
      if (!rule || await service.db.transaction(team, (tx) => knownCi(tx, repo, base))) return;
      return rule;
    }).catch(() => undefined);
  }
  const read = writerRule(github, service, team, repo, base).catch(() => {
    if (kept.get(key)?.read === read) kept.delete(key);
    return undefined;
  });
  if (kept.size >= COMMITS_KEPT) kept.delete(kept.keys().next().value as string);
  kept.set(key, { since: now, read });
  return read;
}

/** The hub's repoWithoutCi rule before a writer has a PR. Unknown paths or events count as CI. */
async function writerRule(github: TrainGithub, service: Service, team: string, repo: string, base: string): Promise<WriterRule | undefined> {
  const known = reportedOn(service, team, repo);
  if (known.size || await service.db.transaction(team, (tx) => knownCi(tx, repo, base))) return;
  const [clear, rules, tip] = await Promise.all([
    noChecksRequired(github, service, team, repo, base),
    github.ciRules(service, team, repo, base),
    github.branchSha(service, team, repo, base),
  ]);
  if (!clear || rules.waits || !rules.disabled) return;
  const files = await activeFiles(github, service, team, repo, tip, rules.disabled);
  if (runsOnPr(files, { base, head: "" }, (event) => event !== "push") !== false) return;

  // External providers can report only on PRs or only on the base. Sample both, as on the hub.
  const [commits, { pulls }] = await Promise.all([
    github.recentCommits(service, team, repo, base, CI_HISTORY),
    github.recentPulls(service, team, repo),
  ]);
  if (!commits.length) return;
  const half = Math.ceil(CI_HISTORY / 2);
  const heads = pulls.filter((p) => !p.head.ref.endsWith("train/batch")).slice(0, half).map((p) => p.head.sha);
  const shas = new Set([...heads, ...[tip, ...commits].slice(0, half)]);
  const checks = await Promise.all([...shas].map((sha) => github.checks(service, team, repo, sha)));
  if (checks.some((shown) => mayLack(shown) || reports(shown).length)) return;
  return (branch) => !known.size && runsOnPr(files, { base, head: branch }) === false;
}

/**
 * Whether no CI runs on the PR at its head and none is asked for, so it may merge on its review alone: `neverStarts`,
 * no check its base requires but the train's own, and none its `.fleetd/train.json` waits for. `goneChecks` says which.
 */
export async function withoutCi(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, earlier: readonly string[], main?: string): Promise<boolean> {
  return (await goneChecks(github, service, team, repo, pull, earlier, false, main)) !== undefined;
}

/**
 * The checks no longer waited for on a PR that no CI runs on (`withoutCi`), none where it never had any; undefined when
 * it waits, or for a read that failed. `fresh`, for a merge: never by what other commits showed up to `HISTORY_TTL_MS`
 * ago; the rest is always read afresh.
 */
export async function goneChecks(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, earlier: readonly string[], fresh = false, main?: string): Promise<Seen[] | undefined> {
  try {
    if (!await noChecksRequired(github, service, team, repo, pull.base.ref)) return undefined;
  } catch {
    return undefined;
  }
  const gone = await silentGone(github, service, team, repo, pull, earlier, main);
  if (!gone || !fresh) return gone;
  histories(service).delete(keyOf(team, repo));
  return await silentGone(github, service, team, repo, pull, earlier);
}

/**
 * Whether nothing will ever report on the PR's head, whatever its base asks for: no rule that waits for a run (an
 * organization's required workflow, a scan), no workflow file that runs on this PR (one that only deploys on pushes to
 * main doesn't), nothing but the train on its head, and no other provider (CircleCI, Vercel) that reported in the repo
 * before, on an earlier head of it (`earlier`) say, and isn't gone since (the hub's `otherCi`). GitHub
 * Actions' own runs count only on the head: elsewhere the workflow files account for them, or they are GitHub's (Pages,
 * Dependabot). Any read that fails, or a default branch not known yet, is a PR with CI: it waits.
 */
export async function neverStarts(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, earlier: readonly string[]): Promise<boolean> {
  return (await silentGone(github, service, team, repo, pull, earlier)) !== undefined;
}

/** `neverStarts`, with the checks whose provider is gone; undefined when it doesn't hold. */
async function silentGone(github: TrainGithub, service: Service, team: string, repo: string, pull: Pull, earlier: readonly string[], reviewMain?: string): Promise<Seen[] | undefined> {
  const head = pull.head.sha.toLowerCase();
  const base = pull.base.ref;
  try {
    const main = reviewMain ?? await service.db.transaction(team, (tx) => baseOf(tx, repo));
    if (main === undefined) return undefined;
    const rules = await github.ciRules(service, team, repo, base);
    if (rules.waits || !rules.disabled) return undefined;
    const [workflow, own] = await Promise.all([
      runsWorkflow(github, service, team, repo, pull, head, rules.disabled),
      github.checks(service, team, repo, head),
    ]);
    if (workflow || reports(own, true).length > 0) return undefined;
    const history = historyOf(github, service, team, repo, pull, earlier, main);
    const checks: History["checks"] = async (sha, quiet) => (sha === head ? own : await history.checks(sha, quiet));
    const { gone } = await otherCi({ ...history, checks }, service.clock.now());
    // The head again, last: something may have reported on it while the other commits were read.
    return !gone || reports(await github.checks(service, team, repo, head), true).length > 0 ? undefined : gone;
  } catch {
    return undefined;
  }
}
