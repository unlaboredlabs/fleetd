// What the train and the review gate take from other hub areas: tasks,
// workstreams, the event log and wakes. One port, so the logic tests run on a fake and the hub provides it from its
// services (`HubHost`, hub_host.ts).
import type { AiCompany, AiModel, Brief, Change, Effort, KnownAiSpeed, KnownHubEventType, Merger, MergeMode, ModelChip, ProjectRef, RiskRules, TaskScreens, UserStep } from "../../shared/contracts.ts";
import type { RunsOn } from "../../shared/ai_models.ts";
import type { ReviewLimitNotice } from "../api/lead_lines.ts";
import type { Slot } from "../reviews/plan.ts";
import type { Lane } from "../reviews/panel_rules.ts";

/** The parts of a Task the train and reviews read. */
export type TaskView = {
  taskId: string;
  projectRef: ProjectRef;
  workstreamId: string;
  /** "write", "review", ... */
  kind: string;
  /** "done", "failed", "running", ... */
  state: string;
  /** Parked on a usage limit: it goes on by itself once the limit resets. */
  parked?: boolean;
  /** When it ended, once it did. */
  endedAt?: string;
  pr?: string;
  /** `result.prUrl`. */
  prUrl?: string;
  /** `result.tail`. */
  resultTail?: string;
  /** The profile it runs on. */
  profile?: string;
  /** Resolved model id it runs on (e.g. "claude-opus-5-5"). */
  model?: string;
  /** Actual thread value, not a coerced level. */
  effort?: string;
  /** Resolved AI company ("claude" | "google" | "openai"). */
  company?: AiCompany;
};

/** A write task under way (queued, running or idle) as the watch reads it: what it was asked, its title and prompt,
 * and the PR it was pointed at, if any. */
export type WorkView = { taskId: string; workstreamId: string; text: string; pr?: string; notDuplicateOf?: string[] };

export type WorkstreamView = {
  workstreamId: string;
  projectRef: ProjectRef;
  hasBrief: boolean;
  /** Neither done nor stopped: tasks, reviewers included, run only for an open workstream. */
  open: boolean;
  stopped?: boolean;
  /** Opened by the train for a PR's `fleetd-train` label (label.ts): it closes when the PR merges or closes. */
  fromLabel?: boolean;
  /** Opened by the train as a fix order (`train-fix:...`): closes when its check passes on a newer commit. */
  fromFix?: boolean;
  /** Marked as an incident: never closed automatically. */
  incident?: boolean;
};

export type EventView = { seq: number; eventType: string; data: unknown };

/** A review task as Tasks.spawn takes it; `profile` or `model`+`reasoning` pins an assigned reviewer to its exact profile. */
export type ReviewSpawn = {
  projectRef: ProjectRef;
  chips?: ModelChip[];
  taskId?: string;
  by: string;
  workstreamId: string;
  title: string;
  prompt: string;
  pr: string;
  profile?: string;
  model?: string;
  reasoning?: Effort;
  speed?: KnownAiSpeed;
  company?: AiCompany;
  lane?: Lane;
  onReviewCreated?: (taskId: string) => void;
  /** A check on screens (reviews/screens.ts): a QA review that tries the order's user steps on the PR's app. */
  screens?: TaskScreens;
  /** A routine job (tasks/ladder.ts): on Sonnet while its bot's cheap-helpers switch is on. */
  routine?: boolean;
};

/** A write task as Tasks.spawn takes it, pointed at the PR `pr` its prompt hands it, past that PR's own Change. */
export type WriterSpawn = ReviewSpawn & { notDuplicateOf: string[]; notDuplicateWhy: string };

/** Whose token a machine's git gets for a repo's host: a bot's that has the repo. */
export type GitLogin = { projectRef: ProjectRef; repo: string };
/** How a command the train ran on a node ended: its exit code (undefined when it timed out or could not run). */
export type NodeRun = { exitCode?: number; outputTail: string };

/** Where the train's state and CI spans go (src/hub/time). */
export interface TimeSink {
  close(prefix: string, atMs: number): void;
  span(span: Record<string, unknown>): void;
}

export interface TrainHost {
  task(taskId: string): TaskView | undefined;
  /** The project's write tasks that are running or done, with their branches. */
  writers(projectRef: ProjectRef): [string, string][];
  prWriters(change: Change, after: number): { taskId: string; pr?: string | null; prUrl?: string | null; createdAt?: string }[];
  /** The newest write task of the project that has the PR as its own, whatever became of it: for a PR not on the train. */
  prTask?(projectRef: ProjectRef, prUrl: string): string | undefined;
  /** Why the agent hasn't begun what it was last told, and its title: queued, or its computer not up; undefined once it runs. */
  notStarted?(taskId: string): { title: string; why: string } | undefined;
  /** Tasks.message from `by`; throws its message. */
  messageTask(projectRef: ProjectRef, by: string, taskId: string, text: string): Promise<void>;
  /** What an ended task still waits on that may wake it by itself (its wait_ci, a Monitor), besides its waits on the
   * PR `except`; undefined for none. */
  waitingOn?(taskId: string, except?: string): string | undefined;
  /** Keeps `text` for the task's next run, whatever starts it, without starting it (Tasks.holdMessage). */
  holdMessage?(projectRef: ProjectRef, by: string, taskId: string, text: string): Promise<void>;
  /** Tasks.cancel from `by`, with `reason` as its result; throws its message. */
  cancelTask(projectRef: ProjectRef, by: string, taskId: string, reason: string): Promise<void>;
  /** Tasks.spawn of a review task; throws its message. */
  spawnReview(spawn: ReviewSpawn): Promise<TaskView>;
  /** Tasks.spawn of a write task; throws its message. Absent: a PR whose writer can't go on is its lead's. */
  spawnWriter?(spawn: WriterSpawn): Promise<TaskView>;
  workstream(workstreamId: string): WorkstreamView | undefined;
  orderBusy(projectRef: ProjectRef, workstreamId: string): boolean;
  /** EventLog.append at now, on the project. */
  appendEvent(projectRef: ProjectRef, eventType: KnownHubEventType, summary: string, data: unknown): void;
  eventsHead(): number;
  /** EventLog.wait: the events after `cursor` of these types, and the new cursor. */
  eventsWait(cursor: number, types: string[], timeoutSec: number, signal?: AbortSignal): Promise<{ events: EventView[]; cursor: number }>;
  /** The project's checkout (`workspaceRoot`) on its machine; undefined once the project is removed. */
  projectRoot(projectRef: ProjectRef): string | undefined;
  /**
   * Whether the project is known to be removed: never when its lookup fails, so a store error can't take a live
   * project's work off the train (it is looked at again on the next pass). Absent: it has no checkout left.
   */
  projectRemoved?(projectRef: ProjectRef): boolean;
  /**
   * Why the workspace's train holds: the workspace moved to fleetd cloud (or is moving), where its trains run now, so
   * this one touches no PR, label or branch on GitHub (transfer/move.ts `moveHold`). Undefined, or absent: it runs.
   */
  moved?(): string | undefined;
  /** Whether the project is archived (its lead stopped, its chat read-only): its repo's train moves to a live bot. Absent: never. */
  projectArchived?(projectRef: ProjectRef): boolean;
  /** The project's repos on GitHub, each `owner/name` lowercased, with the node checkout holding its files. */
  githubRepos(projectRef: ProjectRef): [string, ProjectRef][];
  /** The projects still on their machines that have `repo` as one of their repos. */
  repoProjects(repo: string): ProjectRef[];
  /**
   * Runs `argv` in `cwd` on the machine of `checkout`, at most `timeoutSec`; throws why it can't run there now. `login`:
   * a `git` that talks to the repo's host, with the workspace's own token there where it has one for machines.
   */
  nodeRun(checkout: ProjectRef, cwd: string, argv: string[], timeoutSec: number, login?: GitLogin): Promise<NodeRun>;
  /**
   * The whole diff of commit `sha` from the checkout's own git, against its merge base with commit `from` or its first
   * parent: all of it, or it throws why not. Absent: git can't be asked, so a repo whose host gives no diff waits.
   */
  commitDiff?(checkout: ProjectRef, login: GitLogin, sha: string, from?: string): Promise<string>;
  /**
   * Who merges the project's PRs (its Who merges) and its risk rules: where people merge, the train reviews them and
   * keeps them up to date, and merges only one its rules let merge itself (merge_rules.ts `decide`). Throws when it
   * can't be read. Absent: fleetd merges.
   */
  whoMerges?(projectRef: ProjectRef): { merges: Merger; rules: RiskRules };
  /** How the train merges the project's PRs (verify.ts, lanes.ts): absent, test, then merge. */
  mergeMode?(projectRef: ProjectRef): MergeMode;
  /** The profile the bot's Agents pick runs on. */
  defaultProfile?(r: ProjectRef): string | undefined;
  /** The models the workspace offers (filtered to accounts usable for `workstreamId` when given). */
  offeredModels?(r?: ProjectRef, workstreamId?: string): AiModel[];
  reviewFallback?(change: Change): { picks: string[]; models: AiModel[] };
  assignedReviewers?(change: Change): Slot[] | undefined;
  /** Profile name for a resolved model + reasoning run (`projects/picks.ts` `profileFor`). */
  profileFor?(on: RunsOn): string;
  /** The workstream brief's goal text (passed to reviewers without the PR description). */
  workstreamGoal?(workstreamId: string): string | undefined;
  /** The brief's visible user steps (passed to reviewers like the goal); never its hidden ones. */
  workstreamSteps?(workstreamId: string): string[];
  /** Every user step of the order, hidden ones too, for the proof run alone (leads/steps.ts `proofSteps`): null while
   * its bot doesn't check changes on screens, or it has none. Never into a prompt, a PR or a commit. */
  proofSteps?(workstreamId: string): UserStep[] | null;
  /** A link to a screen check's clip (its task's Linux desktop recording) that only the workspace's members open: fleetd
   * cloud's web app's route to the session. Undefined while the task has no desktop session. Absent (a hub on its own,
   * which has no web app): the PR's line says where in fleetd the clip is instead (screens_rules.ts clipPart). */
  clipLink?(taskId: string): string | undefined;
  /** A review decision may need a bot's first lead; ordinary train events never start one. */
  wakeLead(projectRef: ProjectRef, line: string, startIfAbsent?: "review", workstreamId?: string, notice?: string | ReviewLimitNotice): Promise<void>;
  /** Newest timestamp strictly after `sinceMs` when the project's lead wrote a chat note naming PR `prNumber`/`prUrl`. */
  leadNoteAfter?(projectRef: ProjectRef, prNumber: number, prUrl: string, sinceMs: number): number | undefined;
  /** One transient status / Activity line for the project (`chat.activity`); never throws. Absent: none. */
  tellPerson?(projectRef: ProjectRef, text: string): void;
  /** Says in the project's chat, once per change, that its PR is ready and the person's to merge, with a card that merges
   * it; `checked`: checks ran on it and passed. False or absent: no chat said it, so the lead does. */
  readyToMerge?(change: Change, title: string, checked: boolean): boolean;
  /** A PR merged, by whoever, or closed: what its chat still asks the person about merging it is over. Never throws. */
  mergeOver?(projectRef: ProjectRef, prNumber: number, prUrl: string): void;
  /** The project's branch prefix (its policy's `branchPrefix`, default `fleetd/`); undefined when unreadable now. */
  branchPrefix(projectRef: ProjectRef): Promise<string | undefined>;
  /** The `Fixes` line a PR of `workstreamId` in `repo` lands with, when the order is a GitHub issue's (hub/issues). */
  issueFixes?(workstreamId: string, repo: string): string | undefined;
  /** Opens an order for the project's lead (channel `train`) with `text`; the same `requestId` finds the first. */
  openOrder(projectRef: ProjectRef, text: string, requestId: string): Promise<string>;
  /**
   * Opens an order with its brief set at once, for a PR labelled `fleetd-train` (label.ts): the same `requestId` finds
   * the first while it is open, and `stopped` answers one a person stopped, opening none. Absent: the train takes no
   * PR by its label.
   */
  openBriefedOrder?(projectRef: ProjectRef, text: string, requestId: string, brief: Brief): Promise<{ workstreamId: string; stopped?: true }>;
  /** Closes an order as its lead's `close` does; throws its refusal. */
  closeOrder?(projectRef: ProjectRef, workstreamId: string, reason: string): Promise<void>;
  /** Whether the work ledger's landing scanner watches `repo`'s `base`. */
  landingsWatched(repo: string, base: string): boolean;
  /** Where the train's state and CI spans go; none in tests. */
  time(): TimeSink | undefined;
  /** The write tasks under way in the project's open orders. Absent: none. */
  tasksUnderWay?(projectRef: ProjectRef): WorkView[];
}
