// `train.start` (crates/fleetd/src/hub/serve start_loops): the train follows finished writers and removed projects and
// runs each repo's loop; its lead calls and its project_get fields go in with it.
import type { Hub } from "../api/hub.ts";
import { stopHooks } from "../chat/stop.ts";
import { executorHooks } from "../executor/hooks.ts";
import { reviewedHeads } from "../reviews/verdicts.ts";
import { registerLeadCalls } from "./calls.ts";
import { trainArea } from "./index.ts";
import { hostOf, parsePrUrl } from "../../shared/git_host.ts";
import { hostApi } from "./host_api.ts";
import { prsGithub } from "../prs/index.ts";
import { openBlocking } from "../reviews/read.ts";
import { statusInputs } from "../status/rows.ts";
import { type TaskHooks, taskHooks } from "../tasks/ports.ts";
import { stateOf, upstream, writerOf } from "./next.ts";
import { keepPushes } from "./pushes.ts";

/** Trains in a project_get outcome (api limits `TRAINS`). */
const TRAINS = 10;

export function start(hub: Hub): void {
  const { train, reviews } = trainArea(hub);
  registerLeadCalls(hub);
  // A status row's warning while main's CI is red (rows.rs `hub.train.main_ci_note`).
  statusInputs(hub).mainCiNote = (repo) => train.mainCiNote(repo);
  // What tasks reach the train and its review gate by, as the Rust hub's `hub.train` and `hub.reviews`: a finished
  // writer's PR found after its result, the train's GitHub reader (agents' `wait_ci` polls and branch PR reads), where
  // an upstream PR stands (`wait_ci` with `merged`), and the reviewers and a PR's still-open blocking findings.
  Object.assign(taskHooks(hub), {
    train: {
      onTaskPr: (taskId: string) => void train.onTaskPr(taskId).catch((error) => console.warn(`train: ${taskId}'s PR not queued:`, error)),
      entering: (prUrl: string) => train.entering(prUrl),
      repoWithoutCi: (repo: string, base: string, branch?: string) => train.repoWithoutCi(repo, base, branch),
      github: train.github,
      get gitcafe() {
        return train.gitcafe;
      },
      get origin() {
        return train.origin;
      },
      merges: {
        upstream: (url) => upstream(train, url),
        writer: (url) => writerOf(train, url),
        state: (url) => stateOf(train, url),
        mainFailing: (repo) => {
          const ci = train.mainCi(repo);
          return ci?.state === "red" ? ci.failing : [];
        },
      },
    },
    reviews: { isReviewer: (taskId: string) => reviews.isReviewer(taskId), openBlocking: (pr: string) => openBlocking(hub.db, pr, train.options.bench) },
  } satisfies Pick<TaskHooks, "train" | "reviews">);
  // The head a review task reviewed when its verdict doesn't say: the head recorded when the task was spawned,
  // falling back to its patch's newest head (pre-migration rows), else its PR's head now.
  reviewedHeads(hub).of = async (task) => {
    const bench = train.options.bench;
    if (bench?.privateGit) {
      bench.dispatch(task.projectRef, task.workstreamId, task.projectRef);
      return bench.privateReviewHead(task.taskId, task.pr ?? "");
    }
    const direct = hub.db.conn
      .query<{ head_sha: string | null }, [string]>("SELECT head_sha FROM review_tasks WHERE task_id = ?1")
      .get(task.taskId);
    if (direct?.head_sha) return direct.head_sha;
    const round = hub.db.conn
      .query<{ head_sha: string }, [string]>(
        `SELECT p.head_sha FROM review_tasks t JOIN review_patch_ids p ON p.change_id = t.change_id AND p.patch_id = t.patch_id
           WHERE t.task_id = ?1 ORDER BY p.rowid DESC LIMIT 1`,
      )
      .get(task.taskId);
    if (round) return round.head_sha;
    const pr = task.pr !== undefined ? parsePrUrl(task.pr) : undefined;
    if (!pr) return undefined;
    const head =
      hostOf(pr.repo).id === "github"
        ? (await prsGithub(hub).detail(pr.repo, pr.number)).value?.pull.headRefOid.toLowerCase()
        : await hostApi(train, pr.repo).pull(pr.repo, pr.number).then((p) => p.head.sha.toLowerCase(), () => undefined);
    return head !== undefined && /^[0-9a-f]{40}$/.test(head) ? head : undefined;
  };
  executorHooks(hub).extendProjectGet((_hub, r) => {
    const own = train.records.trains().filter((t) => t.projectRef.machineId === r.machineId && t.projectRef.projectId === r.projectId);
    const trains = own.slice(0, TRAINS).map((t) => train.state(t.repo));
    return { fields: trains.length > 0 ? { trains } : {}, ...(own.length > TRAINS ? { truncated: true } : {}) };
  });
  // A writer's `gh pr create` (any command of a write task that prints a PR URL) starts the train's ready pass at once,
  // so the slice is queued and reviewed while the writer works on (calls.rs `watch_writer_prs`).
  executorHooks(hub).onPrFound((thread) => {
    if (train.options.bench?.privateGit) return;
    const row = hub.db.conn
      .query<{ data: string }, [string, string]>("SELECT data FROM tasks WHERE machine_id = ? AND thread_id = ?")
      .get(thread.machineId, thread.threadId);
    if (!row) return;
    const task = JSON.parse(row.data) as { kind?: string; projectRef?: { machineId: string; projectId: string } };
    if (task.kind === "write" && task.projectRef) void train.writerOpenedPr(task.projectRef);
  });
  // An agent that takes a PR over pushes to its branch: what the train says about the PR goes to it from then on.
  executorHooks(hub).onPushed((thread, pushes) => keepPushes(hub.db, thread, pushes));
  // A stopped order's PRs leave the train (chat_stop, project_stop), through the chat area's hook.
  stopHooks(hub).takeLeftovers = (r, workstreamId, why) => train.takeLeftovers(r, workstreamId, why).map((c) => c.prNumber);
  train.start();
}
