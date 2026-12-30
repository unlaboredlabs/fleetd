// The merge train and reviews (the hub's hub/train, reviews). A Change is a row
// (./records.ts), put on its train by `enqueue` (./changes.ts), which the lead's channel (./lead_calls.ts) and a
// write task's result call; the review gate (./reviews.ts) takes it to `ready`, and the repo's train (./merge.ts)
// merges it; the watch (./watch.ts) follows the base after a merge. `trainArea` takes what the train
// reaches in other areas and GitHub (./host.ts, and the watch's ./watched.ts), so tests give stand-ins; `area` is the
// service's own.
import changeThreads from "../../migrations/202612301905_train_change_threads.sql" with { type: "text" };
import hostPr from "../../migrations/202612301900_train_host_pr.sql" with { type: "text" };
import { CLOSE_DRAFT, closeDraft } from "./draft.ts";
import repoLanding from "../../migrations/202612301830_train_repo_landing.sql" with { type: "text" };
import history from "../../migrations/202612301700_train_change_history.sql" with { type: "text" };
import { openOnHost, stopChange, undoChange } from "./actions.ts";
import ownChanges from "../../migrations/202612301245_train_own_changes.sql" with { type: "text" };
import { type Area, outside as outsideTool } from "../area.ts";
import { ADMIT_JOB, changesList, ENQUEUE_JOB, enqueueJob, FUNDING_ADMIT_JOB, prMerge, prPriority, type TrainDeps } from "./changes.ts";
import { reviewAmend } from "./amend.ts";
import { amendmentContract, REVIEW_AMEND_REVISION, REVIEW_AUTO_WAIT, REVIEW_DELIVERY, REVIEW_FUNDING, REVIEW_KEY_DISPATCH, REVIEW_LIMIT_NOTICE, REVIEW_MANDATES, REVIEW_PARTIAL, REVIEW_PLANS } from "./planned.ts";
import { TRAIN } from "./deps.ts";
import { scheduleStep, STEP_JOB, stepJob } from "./merge.ts";
import { PEOPLE_JOB, peopleJob } from "./people.ts";
import { READY_JOB, readyJob } from "./ready.ts";
import { POST_JOB, postJob } from "./post.ts";
import { REGEN_JOB, regenJob, wake as wakeRegens } from "./regen.ts";
import { START_REVIEW_LEAD, startReviewLead } from "./review_lead.ts";
import { toolChoose } from "./council.ts";
import { admitJob, CANCEL_JOB, cancelJob, councilGate, FUNDING_PASS_JOB, KEY_PASS_JOB, lookAt, NUDGE_JOB, nudgeJob, PASS_JOB, passJob, REQUIRED_SPAWN_JOB, RESTORED_SPAWN_JOB, SPAWN_JOB, spawnJob } from "./reviews.ts";
import { defaultThreads, prComment, prThreadResolve } from "./threads.ts";
import { AFTER, WATCH_JOB, watchJob } from "./watch.ts";
import * as screens from "./screens.ts";
import type { AfterDeps } from "./watched.ts";
import { each, everyBot } from "../seeing.ts";

export function trainArea(deps: TrainDeps, after: AfterDeps = AFTER): Area {
  const threads = deps.threads ?? defaultThreads();
  return {
    name: "train",
    migrations: [
      { name: "202612301245_train_own_changes", sql: ownChanges },
      { name: "202612301700_train_change_history", sql: history },
      { name: "202612301830_train_repo_landing", sql: repoLanding },
      { name: "202612301900_train_host_pr", sql: hostPr },
      { name: "202612301905_train_change_threads", sql: changeThreads },
    ],
    abilities: [
      REVIEW_LIMIT_NOTICE, REVIEW_PLANS, REVIEW_MANDATES, REVIEW_FUNDING, REVIEW_PARTIAL, REVIEW_DELIVERY, REVIEW_AUTO_WAIT, REVIEW_KEY_DISPATCH,
      ...(amendmentContract ? [REVIEW_AMEND_REVISION] : []),
    ],
    // The hub's review gate (./reviews.ts): its passes, spawns, posts and people's reads are the jobs below; its train
    // (./merge.ts) is the step per repo, the watch after a merge, the regeneration and the re-runs beside it.
    loops: ["reviews", "train"],
    tools: {
      ...(amendmentContract ? { review_amend: { outside: reviewAmend.bind(null, deps) } } : {}),
      pr_priority: prPriority,
      pr_merge: prMerge,
      pr_hold: outsideTool((call, input) => stopChange(deps, call, input, input.hold ? "held" : "released")),
      pr_withdraw: outsideTool((call, input) => stopChange(deps, call, input, "withdrawn")),
      pr_open_on_host: outsideTool((call, input) => openOnHost(deps, call, input)),
      pr_undo: outsideTool((call, input) => undoChange(deps, after, call, input)),
      pr_comment: outsideTool((call, input) => prComment(threads, call, input)),
      pr_thread_resolve: outsideTool((call, input) => prThreadResolve(threads, call, input)),
      changes_list: ({ tx, caller }, input) => changesList(tx, deps.host, caller, input),
      review_choose: outsideTool((call, input) => toolChoose(call.service, call.team, councilGate(deps, call.service, call.team), call.caller, input as unknown as Record<string, unknown>)),
    },
    jobs: each(everyBot("a repository's merge train carries every bot's changes, in one order"), {
      [CLOSE_DRAFT]: closeDraft(deps.github),
      [START_REVIEW_LEAD]: startReviewLead, [ADMIT_JOB]: admitJob(deps, after.reverts), [PASS_JOB]: passJob(deps), [SPAWN_JOB]: spawnJob(deps), [REQUIRED_SPAWN_JOB]: spawnJob(deps),
      [FUNDING_ADMIT_JOB]: admitJob(deps, after.reverts), [FUNDING_PASS_JOB]: passJob(deps), [KEY_PASS_JOB]: passJob(deps), [RESTORED_SPAWN_JOB]: spawnJob(deps),
      [STEP_JOB]: stepJob(deps), [POST_JOB]: postJob(deps), [CANCEL_JOB]: cancelJob(deps), [NUDGE_JOB]: nudgeJob, [PEOPLE_JOB]: peopleJob(deps, (tx, team, service, change) => lookAt(tx, team, service, deps, change)), [WATCH_JOB]: watchJob(deps, after), [REGEN_JOB]: regenJob(deps, (tx, repo, atMs) => scheduleStep(tx, repo, atMs)), [READY_JOB]: readyJob(deps), [ENQUEUE_JOB]: enqueueJob(deps), [screens.SCREENS_JOB]: screens.screensJob(deps), [screens.SCREENS_WATCH_JOB]: screens.watchJob(deps), [screens.SCREENS_POST_JOB]: screens.postJob(deps) }),
    // A regeneration waiting for its machine goes again at the machine's next `machine.linked` or `machine.online`.
    events: wakeRegens,
  };
}

export const area: Area = trainArea(TRAIN);
