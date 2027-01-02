// What the GitHub area reads of the merge train's reviews, in one place: the review gate's verdicts on a PR (the hub's
// hub/reviews/verdicts.ts, `review_verdicts`) and what holds a Change in review (`review_bindings`, `review_people`).
// Read only, as the hub's PR views read them: the train area writes them.
import type { Change, PrCouncil } from "fleetd/contracts";
import type { ReviewHold } from "fleetd/hub/prs/join";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { isoMs } from "fleetd/hub/store/time";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import { isOwn } from "fleetd/shared/git_host";
import type { Tx } from "../area.ts";
import { together } from "../db.ts";

/** Agent verdicts read per PR. */
const PR_VERDICTS = 30;

export type Verdict = { blocking: number; nonBlocking: number; summary: string; resolved?: { id?: string; status?: string }[] };

/**
 * Agent verdicts on the PR, newest first: task id, head sha, at, verdict.
 * Only what the asker sees: the page of a pull request shows its reviews to the bot's people.
 */
export async function verdicts(tx: Tx, prUrl: string): Promise<{ taskId: string; sha: string; at: string; verdict: Verdict }[]> {
  const rows = await tx<{ task_id: string; sha: string; at_ms: string; data: Verdict }[]>`
    select task_id, sha, at_ms, data from review_verdicts where pr_key = ${prKey(prUrl)} order by n desc limit ${PR_VERDICTS}`;
  return rows.map((r) => ({ taskId: r.task_id, sha: r.sha, at: isoMs(Number(r.at_ms)), verdict: r.data }));
}

/**
 * What holds each open Change's current change in review (the hub's hub/prs `fillHolds`): the blocking findings bound
 * to its patch (its head's, before the patch is known) that the lead didn't resolve, and people's open reviews on
 * GitHub, as the gate's last read of the PR kept them. Both went to its writer. A Change with a council counts its open
 * must-fix findings instead. A Change nothing holds has no entry.
 */
export async function holds(tx: Tx, changes: Change[], councils: ReadonlyMap<string, PrCouncil> | Promise<ReadonlyMap<string, PrCouncil>> = new Map()): Promise<Map<string, ReviewHold>> {
  const out = new Map<string, ReviewHold>();
  const open = changes.filter((c) => !TERMINAL_STATES.includes(c.state));
  if (open.length === 0) return out;
  const [bound, people, decided] = await together(
    tx<{ change_id: string; patch_id: string; pr_head_sha: string; blocking: string }[]>`
    select t.change_id, b.patch_id, b.pr_head_sha, b.blocking from review_bindings b join review_tasks t on t.task_id = b.task_id
    where t.change_id = any(${tx.array(open.map((c) => c.changeId), "text")}) and t.role <> 'resolved' and b.blocking > 0`,
    tx<{ pr_key: string; data: unknown }[]>`
    select pr_key, data from review_people where pr_key = any(${tx.array([...new Set(open.map((c) => prKey(c.prUrl)))], "text")})`,
    Promise.resolve(councils),
  );
  const openOf = new Map(people.map((r) => [r.pr_key, Array.isArray(r.data) ? r.data.length : 0]));
  const direct = open.filter((c) => isOwn(c.prNumber));
  const threads = direct.length ? await tx<{ id: string; held: string }[]>`
    select c.data ->> 'changeId' as id, count(1) as held from changes c
    join change_threads t on t.repo = c.repo and t.number = c.pr_number and t.team_id = c.team_id
    where c.n = any(${tx.array(direct.map((c) => Number(c.changeId.slice(1))), "bigint")})
      and t.data #> '{comments,0,by,person}' is not null and t.data -> 'resolved' is null group by id` : [];
  const local = new Map(threads.map((r) => [r.id, Number(r.held)]));
  for (const c of open) {
    const patch = c.patchId ?? "";
    // The council's open must-fixes when it has one: what the writer was told to fix, deduped across companies.
    const council = decided.get(c.changeId);
    const blocking =
      council !== undefined
        ? council.findings.filter((f) => f.bucket === "must" && f.state === "open").length
        : bound
            .filter((b) => b.change_id === c.changeId && (b.patch_id === patch || (patch === "" && b.pr_head_sha === c.headSha)))
            .reduce((n, b) => n + Number(b.blocking), 0);
    const held = (openOf.get(prKey(c.prUrl)) ?? 0) + (local.get(c.changeId) ?? 0);
    if (blocking > 0 || held > 0) out.set(c.changeId, { blocking, people: held });
  }
  return out;
}
