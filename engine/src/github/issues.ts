// Issues as orders (fleetd/hub/issues): a GitHub issue in one of a bot's repos that a person with write access labels
// `fleetd` opens one order in that bot, the issue fenced as its text (its rules.ts says how it reads, and keeps its
// words from ever standing for the person's). The issue gets a comment when the order opens and one when each of its
// PRs lands; the PR's description gets `Fixes #N` as it joins the train, and a batch's squash says it too, so GitHub
// closes the issue even when the PR landed in a batch. An issue closed while its order is open and nothing of it landed
// tells the lead, who asks the person whether to stop.
//
// The hub polls each watched repo once a minute, and so does a self-hosted fleetd, which no webhook reaches
// (over `labelled` and `closed` here). fleetd's cloud doesn't: its App sends `issues` webhooks
// (./webhook.ts), read by the rules' `fromWebhook` into the hub's own events and queued as `github.issue`
// (./issue_rows.ts `deliver`). Beyond the hub, which is one team's: one installation of the App can be bound to several
// teams, so a labelling goes to one team only, the one where the labeller's GitHub account is connected to one of its
// people (the one they joined first, when several), and one no team takes, from a person who could have opened an
// order, gets one comment on how to connect GitHub (`unlinkedComment`). What the hub does in memory, and here:
// - its one chain of decisions: each issue's deliveries hold its key, so two of one issue never decide at once, on any
//   instance; a delivery GitHub sends twice finds its labelling in `issue_orders` and does nothing. Each write of a row
//   after a call to GitHub reads it again locked (`update`), so the started and landed jobs never lose each other's.
// - its one chain for a PR: a PR's jobs hold its key, so its landing told twice comments once.
// - its poll's retry of a started comment owed: `github.issue_started`, a job tried again with the jobs' backoff until
//   the comment is on the issue or the order closed.
// - its follower of the train's events: the train queues `github.issue_fixes` as a PR of an issue's order joins it and
//   `github.issue_landed` as one lands (./issue_rows.ts `queued`, `landed`), each tried again until GitHub took it.
// From when each bot takes a repo's issues (`issues_since_ms`) is the self-hosted poll's alone: a webhook's labelling was
// just made, never one from before the bot took them. `issue_watch` is the hub's poll's.
import { prUrl } from "fleetd/shared/git_host";
import {
  canWrite,
  closedLine,
  closes,
  type IssueEvent,
  type IssueRow,
  type IssueSeen,
  isLogin,
  type Labelling,
  landedComment,
  orderText,
  refusal,
  startedComment,
  triage,
  withFixes,
} from "fleetd/hub/issues/rules";
import type { Clock } from "fleetd/shared/clock";
import type { ProjectRef } from "fleetd/contracts";
import { addJob, eventsFirst, outsideJob, type Service, type Tx } from "../area.ts";
import { autoStart } from "../leads/start.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { intake, workstreamGet } from "../orders/workstreams.ts";
import { anyMerged } from "../train/records.ts";
import type { Deps } from "./app.ts";
import { type Auth, type Github, GithubError, rateLimitedUntil, unanswered } from "./client.ts";
import { forRepo, whole } from "./index.ts";
import { botFor, get, type Kept, type Landed, landed, ofOrder, put, STARTED_JOB, type Unlinked } from "./issue_rows.ts";
import { NoLogin } from "./login.ts";

/** Each issue's deliveries hold this key: one decides at a time. */
const keyOf = (repo: string, n: number) => `issue:${repo}#${n}`;

async function orderOpen(tx: Tx, workstreamId: string | undefined): Promise<boolean> {
  if (workstreamId === undefined) return false;
  return (await workstreamGet(tx, workstreamId))?.state === "open";
}

/** One call to GitHub as the team's App on `repo`. */
async function github<T>(deps: Deps, service: Service, team: string, repo: string, work: (g: Github, auth: Auth) => Promise<T>): Promise<T> {
  const at = await forRepo(service, team, repo, undefined, deps);
  if (!at) throw new Error(`the workspace's GitHub App isn't installed on ${repo}`);
  return work(at.github, at.auth);
}

/** Whether `login` may push to `repo` (GitHub answers 404 for one who isn't a collaborator at all). */
async function writes(g: Github, auth: Auth, repo: string, login: string): Promise<boolean> {
  if (!isLogin(login)) return false;
  try {
    return canWrite(whole<{ permission?: unknown; role_name?: unknown }>(await g.rest("GET", `/repos/${repo}/collaborators/${login}/permission`, { auth, reads: true })));
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return false;
    throw error;
  }
}

const seenAt = (issue: IssueSeen) => (issue.updatedAt !== undefined ? { seenAt: issue.updatedAt } : {});

/** The bot that takes a repo's issues now, and since when: labels from before are old to it. */
export type Taker = { r: ProjectRef; sinceMs: number };
class Changed extends Error {}

/**
 * A labelling: the order it opens, or why it was left. What it did, for the log. `takes`: the bot that takes it, for a
 * labelling the poll read; undefined while none does. A webhook's was just made, never from before the bot took them.
 *
 * What it writes stands only if that bot takes the issue still, asked again with the team's events counter held: every
 * call that changes the answer has that counter as it commits, so it is
 * seen here or comes after the order. This relies on read committed, where each statement reads what was committed as
 * it began: the question is a statement of its own after the wait for the counter. No bot's row is locked for it.
 */
export async function labelled(deps: Deps, service: Service, team: string, clock: Clock, issue: IssueSeen, labelling: Labelling, { unlinked = false, takes }: { unlinked?: boolean; takes?: (tx: Tx) => Promise<Taker | undefined> } = {}): Promise<string> {
  const repo = issue.repo;
  const decide = async (tx: Tx, lock: boolean) => {
    // The row first: whatever changed while another held it is seen by what is asked after.
    const was = await get(tx, repo, issue.number, lock);
    const taker = await takes?.(tx);
    const r = takes ? taker?.r : await botFor(tx, repo);
    const seen = r ? triage(was?.row, labelling, taker?.sinceMs ?? Number.NEGATIVE_INFINITY, await orderOpen(tx, was?.row.workstreamId)) : "again";
    return { r, was, seen, taker };
  };
  const stands = async (tx: Tx, taker: Taker | undefined) => {
    if (!takes) return;
    await eventsFirst(tx);
    if (!Bun.deepEquals(await takes(tx), taker)) throw new Changed();
  };
  const first = await service.db.transaction(team, (tx) => decide(tx, false));
  if (!first.r) return "not watched";
  if (first.seen === "again") return "again";
  const pushes = first.seen === "check" && !labelling.actorIsBot && (await github(deps, service, team, repo, (g, auth) => writes(g, auth, repo, labelling.actor)));
  const done = await service.db.transaction(team, async (tx) => {
    const { r, was, seen, taker } = await decide(tx, true);
    if (!r) return "not watched";
    if (seen === "again") return "again";
    // A labeller who is ignored (no write access, a bot, a closed issue) hears nothing, connected or not.
    const refused = seen === "old" ? "it was labelled before fleetd watched the repo" : refusal(issue, labelling, pushes, true);
    // One no team with the repo has: left, and told once how to connect GitHub, after its row is written, so a retry
    // finds the labelling decided and never comments twice.
    const why = refused ?? (unlinked ? `${labelling.actor} hasn't connected GitHub to a fleetd workspace that has ${repo}` : undefined);
    if (why !== undefined) {
      // A row of an order keeps its order: the newer labelling is only noted as left. It is filed under the bot that
      // takes it, as its order is open no more: its labeller and reason go with that bot (src/projects/erase.ts).
      const row: IssueRow = { ...(was?.row ?? {}), state: was?.row.state === "order" ? "order" : "left", labellingId: labelling.id, labelledAt: labelling.at, labelledBy: labelling.actor, why, ...seenAt(issue) };
      await put(tx, { repo, number: issue.number, projectRef: r, row });
      await stands(tx, taker);
      return refused === undefined ? { unlinked: why } : `left: ${why}`;
    }
    const { workstreamId } = await intake(tx, clock, {
      projectRef: r,
      text: orderText(issue, labelling),
      clientRequestId: `issue:${repo}#${issue.number}:${labelling.id}`,
      channel: "issue",
      by: `github:${labelling.actor}`,
    });
    const row: IssueRow = { state: "order", labellingId: labelling.id, labelledAt: labelling.at, labelledBy: labelling.actor, workstreamId, ...seenAt(issue) };
    await put(tx, { repo, number: issue.number, projectRef: r, row });
    await addJob(tx, STARTED_JOB, { repo, number: issue.number });
    await stands(tx, taker);
    return { r, workstreamId };
  }).catch((error: unknown) => {
    if (error instanceof Changed) return "its bot changed as it was decided: the next look decides again";
    throw error;
  });
  if (typeof done === "string") return done;
  if ("unlinked" in done) {
    await github(deps, service, team, repo, (g, auth) => g.rest("POST", `/repos/${repo}/issues/${issue.number}/comments`, { auth, body: { body: unlinkedComment(labelling.actor) } }));
    return `left: ${done.unlinked}`;
  }
  await autoStart(service, team, done.r).catch((error: unknown) => console.warn(`issues: the lead of ${done.r.machineId}/${done.r.projectId} not started for ${done.workstreamId}:`, (error as Error).message));
  return `opened ${done.workstreamId}`;
}

/** A close: the lead hears of it while its order is open and nothing of it landed. `unread`: told of a PR of the order that couldn't be read, which without it throws. While one may be read later and none is seen to have landed, the close is left for the next look. */
export async function closed(deps: Deps, service: Service, team: string, clock: Clock, issue: IssueSeen, by: string | undefined, unread?: (pr: Pr, error: unknown) => void): Promise<string> {
  // Closed by its own PR's `Fixes` line, or after part of the work landed: the lead sees the landing already. Landed is
  // the train's record of its merge, or GitHub's word that one of the order's PRs merged: a person merging it on GitHub
  // (as a bot's PRs are by default) reaches the train only at its next pass, and GitHub's close of the issue from the
  // `Fixes` line comes within seconds, before that and before the landed comment.
  const first = await service.db.transaction(team, async (tx) => {
    const k = await get(tx, issue.repo, issue.number);
    const w = k?.row.workstreamId;
    if (!k || k.row.state !== "order" || w === undefined || k.row.closedTold) return "not an open order";
    if (!(await orderOpen(tx, w))) return "its order is closed";
    if ((k.row.landed ?? []).length > 0 || (await anyMerged(tx, k.projectRef, w))) return { k, w, prs: [] as Pr[], landed: true };
    return { k, w, prs: await prsOf(tx, k, w), landed: false };
  });
  if (typeof first === "string") return first;
  const merged: Landed[] = [];
  let later = false;
  for (const pr of first.prs) {
    const pull = await github(deps, service, team, pr.repo, async (g, auth) => whole<{ merged?: boolean; merge_commit_sha?: string | null }>(await g.rest("GET", `/repos/${pr.repo}/pulls/${pr.prNumber}`, { auth, reads: true }))).catch((error: unknown) => {
      if (!unread) throw error;
      unread(pr, error);
      later ||= unanswered(error) || rateLimitedUntil(error) !== undefined || error instanceof NoLogin;
      return null;
    });
    if (pull?.merged) merged.push({ workstreamId: first.w, ...pr, ...(pull.merge_commit_sha ? { mergedSha: pull.merge_commit_sha } : {}) });
  }
  if (later && merged.length === 0) return "left until its PRs are read";
  return service.db.transaction(team, async (tx) => {
    const k = await get(tx, issue.repo, issue.number, true);
    if (!k || k.row.closedTold || k.row.workstreamId !== first.w) return "not an open order";
    await put(tx, { ...k, row: { ...k.row, closedTold: true } });
    // A person's merge the train hasn't read yet: its landed comment goes now (the train's, when it reads it, finds it said).
    for (const m of merged) await landed(tx, m);
    if (first.landed || merged.length > 0) return "landed already";
    await wakeLead(tx, clock, k.projectRef, { kind: "line", line: "issue", text: closedLine(issue, first.w, by) });
    return `told the lead of ${first.w}`;
  });
}

/** The PRs of the issue's order the train holds, each once. */
async function prsOf(tx: Tx, k: Kept, w: string): Promise<Pr[]> {
  const rows = await tx<{ repo: string; pr_number: string }[]>`
    select distinct repo, pr_number from changes where machine_id = ${k.projectRef.machineId} and project_id = ${k.projectRef.projectId}
      and data ->> 'workstreamId' = ${w} order by repo, pr_number`;
  return rows.map((r) => ({ repo: r.repo, prNumber: Number(r.pr_number) }));
}

/** `github.issue`: one delivery, a labelling or a close. */
export const issueJob = (deps: Deps) =>
  outsideJob(
    async ({ service, team, clock }, job) => {
      const event = job.data as IssueEvent & Partial<Unlinked>;
      const did = event.kind === "labelled" ? await labelled(deps, service, team, clock, event.issue, event.labelling, { unlinked: event.unlinked === true }) : await closed(deps, service, team, clock, event.issue, event.by);
      console.info(`issues: ${event.issue.repo}#${event.issue.number}: ${did}`);
    },
    { key: (job) => keyOf((job.data as IssueEvent).issue.repo, (job.data as IssueEvent).issue.number) },
  );

type Issue = { repo: string; number: number };
export type Pr = { repo: string; prNumber: number };

/** Writes `change` over the issue's row as it is now, locked: two jobs of one row never lose each other's write. */
async function update(service: Service, team: string, at: Issue, change: (k: Kept) => Kept | undefined): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const k = await get(tx, at.repo, at.number, true);
    const next = k ? change(k) : undefined;
    if (next) await put(tx, next);
  });
}

/** The comment on an issue whose labeller no team with the repo has: how to connect GitHub, and to label it again. */
export const unlinkedComment = (login: string) =>
  `fleetd didn't take this issue as an order: ${login}'s GitHub account isn't connected to a fleetd workspace that has this repo. ` +
  "Connect GitHub in fleetd (Settings › Account › GitHub), then label the issue `fleetd` again.";

/** `github.issue_started`: the comment that the issue's order started, until it is on the issue or the order closed. */
export const startedJob = (deps: Deps) =>
  outsideJob(async ({ service, team }, job) => {
    const at = job.data as Issue;
    const owed = await service.db.transaction(team, async (tx) => {
      const k = await get(tx, at.repo, at.number);
      const w = k?.row.workstreamId;
      if (!k || k.row.state !== "order" || k.row.started || w === undefined || !(await orderOpen(tx, w))) return undefined;
      const [p] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from projects where machine_id = ${k.projectRef.machineId} and project_id = ${k.projectRef.projectId}`;
      return { w, bot: p?.title ?? k.projectRef.projectId };
    });
    if (!owed) return;
    await github(deps, service, team, at.repo, (g, auth) => g.rest("POST", `/repos/${at.repo}/issues/${at.number}/comments`, { auth, body: { body: startedComment(at, owed.w, owed.bot) } }));
    await update(service, team, at, (k) => (k.row.workstreamId === owed.w ? { ...k, row: { ...k.row, started: true } } : undefined));
  });

/** A PR's jobs hold this key. */
const prKey = (job: { data: unknown }) => `issue-pr:${(job.data as Pr).repo}#${(job.data as Pr).prNumber}`;

/** `github.issue_fixes`: a PR of an issue's order joined the train; its description gets the `Fixes` line it lacks. */
export const fixesJob = (deps: Deps) =>
  outsideJob(async ({ service, team }, job) => {
    const { workstreamId, repo, prNumber } = job.data as { workstreamId: string; repo: string; prNumber: number };
    const k = await service.db.transaction(team, (tx) => ofOrder(tx, workstreamId));
    if (!k) return;
    await github(deps, service, team, repo, async (g, auth) => {
      // Cut off halfway it is tried again: written back, it would take the place of the whole description.
      const body = whole<{ body?: string | null }>(await g.rest("GET", `/repos/${repo}/pulls/${prNumber}`, { auth, reads: true })).body ?? "";
      if (closes(body, k, repo)) return;
      await g.rest("PATCH", `/repos/${repo}/pulls/${prNumber}`, { auth, body: { body: withFixes(body, k, repo) } });
    });
  }, { key: prKey });

/** `github.issue_landed`: a PR of an issue's order landed; one comment on the issue for it. */
export const landedJob = (deps: Deps) =>
  outsideJob(async ({ service, team }, job) => {
    const d = job.data as Landed;
    const k = await service.db.transaction(team, (tx) => ofOrder(tx, d.workstreamId));
    const url = prUrl(d.repo, d.prNumber);
    if (!k || (k.row.landed ?? []).includes(url)) return;
    await github(deps, service, team, k.repo, (g, auth) =>
      g.rest("POST", `/repos/${k.repo}/issues/${k.number}/comments`, { auth, body: { body: landedComment(d.repo, k.repo, d.prNumber, d.mergedSha, d.batchPr) } }),
    );
    await update(service, team, k, (now) => ((now.row.landed ?? []).includes(url) ? undefined : { ...now, row: { ...now.row, landed: [...(now.row.landed ?? []), url] } }));
  }, { key: prKey });
