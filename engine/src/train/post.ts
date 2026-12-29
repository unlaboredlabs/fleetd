// The agent reviewer's verdict on the PR itself (the hub's hub/reviews/post.ts), for the people who read it on GitHub:
// one comment per PR, never an approval or a request for changes, naming the commit it reviewed. A re-review edits
// that comment, keeping one line per earlier round (the hub's comment text, imported), so a PR gets one comment however
// often it is reviewed. A post GitHub refuses is logged and holds nothing.
//
// What the hub does in memory, and what does here: its posts go one after another on a promise chain. Here a post is
// a job (`train.post`) the verdict's binding adds; it holds no transaction while GitHub answers, and the PR's lease
// `review.post:<repo>#<n>` keeps two posts of one PR from both making a comment. The comment's id and rounds are the
// `review_posts` row (`comment_ref` where the PR's host names comments by text).
import { earlierRounds, type Round, reviewComment, roundsAfter } from "fleetd/hub/reviews/comment";
import { verdictText } from "fleetd/hub/reviews/finding_text";
import type { ReviewFinding } from "fleetd/hub/reviews/verdict_input";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { addJob, outsideJob, type Tx } from "../area.ts";
import type { TrainDeps } from "./changes.ts";
import { GithubUnavailable } from "./host.ts";
import { LeaseLost, take } from "./lease.ts";
import { verdict as panelVerdict } from "./panel.ts";
import * as records from "./records.ts";

export const POST_JOB = "train.post";
/** How long a post that found its PR's lease held waits before it tries again. */
const BUSY_SECONDS = 5;

/** Posts the review panel's merged verdict on the patch, at `sha`, on the Change's PR, in a job of its own. */
export async function schedulePanelPost(tx: Tx, changeId: string, patchId: string, sha: string): Promise<void> {
  await addJob(tx, POST_JOB, { changeId, patchId, sha, panel: true });
}

/** `train.post`: the verdict on the PR, a new comment or the PR's one comment edited. */
export const postJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { changeId, taskId, sha, patchId, panel } = job.data as { changeId: string; taskId?: string; sha: string; patchId?: string; panel?: boolean };
    const { db } = service;
    const read = await db.transaction(team, async (tx) => {
      const change = await records.get(tx, changeId);
      if (!change) return undefined;
      const lease = await take(tx, service, team, `review.post:${change.repo}#${change.prNumber}`);
      if (!lease) {
        await addJob(tx, POST_JOB, job.data, BUSY_SECONDS);
        return undefined;
      }
      // A panel's verdict is its lanes' findings merged (./panel.ts); a reviewer's, as it recorded it.
      const merged = panel === true && patchId !== undefined ? await panelVerdict(tx, change, patchId, sha) : undefined;
      const [recorded] =
        panel === true
          ? []
          : await tx<{ blocking: string; data: { nonBlocking?: number; summary?: string; findings?: ReviewFinding[] } }[]>`
              select blocking, data from review_verdicts where task_id = ${taskId ?? ""} and sha = ${sha} order by n desc limit 1`;
      const verdict = merged
        ? { sha, blocking: merged.blocking, nonBlocking: merged.nonBlocking, summary: merged.text }
        : recorded
          ? { sha, blocking: Number(recorded.blocking), nonBlocking: recorded.data.nonBlocking ?? 0, summary: summaryText(recorded.data) }
          : undefined;
      const [posted] = await tx<{ comment_id: string; comment_ref: string | null; rounds: string }[]>`select comment_id, comment_ref, rounds from review_posts where pr_key = ${prKey(change.prUrl)}`;
      return { change, lease, verdict, posted };
    });
    if (!read) return;
    const { change, lease, verdict, posted } = read;
    lease.start();
    try {
      if (!verdict) return;
      const v = verdict;
      let rounds: Round[] = [];
      try {
        rounds = posted ? (JSON.parse(posted.rounds) as Round[]) : [];
      } catch {}
      const earlier = earlierRounds(rounds, sha);
      let id: number | string;
      try {
        const words = reviewComment(change.repo, v, earlier);
        id =
          posted && posted.comment_ref !== null
            ? await deps.github.comment(service, team, change.repo, change.prNumber, words, undefined, posted.comment_ref)
            : await deps.github.comment(service, team, change.repo, change.prNumber, words, posted ? Number(posted.comment_id) : undefined);
      } catch (error) {
        // GitHub away is tried again; a refusal holds nothing (the hub logs it).
        if (error instanceof GithubUnavailable) throw error;
        console.warn(`reviews: ${panel === true ? "the review panel" : taskId}'s verdict not posted on ${change.prUrl}: ${(error as Error).message}`);
        return;
      }
      await db.transaction(team, async (tx) => {
        if (!(await lease.holds(tx))) throw new LeaseLost(`the post on ${change.prUrl} lost its lease`);
        await tx`insert into review_posts (pr_key, comment_id, comment_ref, rounds)
          values (${prKey(change.prUrl)}, ${typeof id === "number" ? id : 0}, ${typeof id === "number" ? null : id}, ${JSON.stringify(roundsAfter(earlier, v))})
          on conflict (team_id, pr_key) do update set comment_id = excluded.comment_id, comment_ref = excluded.comment_ref, rounds = excluded.rounds`;
      });
    } finally {
      await lease.release();
    }
  });

/** A verdict's words on the PR (the hub's `summaryOf`): its findings listed, blocking first, then its summary. */
export function summaryText(data: { summary?: unknown; findings?: unknown }): string {
  if (typeof data.summary !== "string") return "(the verdict had no summary)";
  return verdictText({ summary: data.summary, ...(Array.isArray(data.findings) ? { findings: data.findings as ReviewFinding[] } : {}) });
}
