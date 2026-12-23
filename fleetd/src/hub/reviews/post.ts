// The agent reviewer's verdict on the PR itself, for the people who read it on GitHub: one comment per PR, never an
// approval or a request for changes, naming the commit it reviewed. A re-review edits that comment, keeping one line
// per earlier round, so a PR gets one comment however often it is reviewed. Marked, so it is never read back as a
// person's review (people.ts). A post GitHub refuses is logged and holds nothing.
import type { Database } from "bun:sqlite";
import type { Change } from "../../shared/contracts.ts";
import type { CommentId, HostApi } from "../train/host_api.ts";
import { earlierRounds, type Posted, reviewComment, type Round, roundsAfter } from "./comment.ts";
import { prKey } from "./verdicts.ts";

export { earlierRounds, type Posted, reviewComment, type Round, ROUNDS_KEPT, roundsAfter, SUMMARY_MAX } from "./comment.ts";

/** Posts the verdict on the Change's PR, or edits the comment an earlier round posted. */
export async function postVerdict(host: HostApi, db: Database, change: Change, v: Posted): Promise<void> {
  const key = prKey(change.prUrl);
  const row = db.query<{ comment_id: CommentId; rounds: string }, [string]>("SELECT comment_id, rounds FROM review_posts WHERE pr_key = ?1").get(key);
  let rounds: Round[] = [];
  try {
    rounds = row ? (JSON.parse(row.rounds) as Round[]) : [];
  } catch {}
  const earlier = earlierRounds(rounds, v.sha);
  const body = reviewComment(change.repo, v, earlier);
  const repo = change.repo;
  let id = row?.comment_id;
  // Someone deleted it: a new one.
  if (id !== undefined && !(await host.editReviewComment(repo, id, body, change.prNumber))) id = undefined;
  id ??= await host.postReviewComment(repo, change.prNumber, body);
  const kept = roundsAfter(earlier, v);
  db.query("INSERT OR REPLACE INTO review_posts (pr_key, comment_id, rounds) VALUES (?1, ?2, ?3)").run(key, id, JSON.stringify(kept));
}
