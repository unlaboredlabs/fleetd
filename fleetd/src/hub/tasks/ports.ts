// Everything tasks call in the executor, node link, leads and the areas around them (crates/fleetd/src/hub/tasks/
// ports.rs, wire.rs `HubTaskPorts`). `hubTaskPorts(hub)` implements it over those areas; tests pass a fake. Each method
// is one cross-area call.
//
// Areas not ported yet are reached through `taskHooks(hub)`, which this area owns and other areas fill in when they
// start (the train, the reviews, steering; D355). Until one is filled in, a call answers as the Rust
// trait's default does.
import type {
  Brief,
  Decision,
  MachineId,
  ProjectRef,
  RepoId,
  Task,
  TaskId,
  TaskKind,
  ThreadRef,
  UsageParked,
  WorkMatch,
  WorkStep,
  WorkScope,
  Workstream,
  WorkstreamId,
  WorktreesKept,
} from "../../shared/contracts.ts";
import type { HubEvent } from "../../shared/contracts.ts";
import { CAP_CLAUDE_ACCOUNTS, CAP_DETACHED, CAP_EXACT_REVIEW, CAP_WORKTREE_SETUP } from "../../shared/node_link.ts";
import type { SessionChanges, SessionWorkspace, WorktreeBase, WorktreeSource } from "../../shared/sessions.ts";
import type { Hub } from "../api/hub.ts";
import { type LineKind, leadWakes } from "../api/leads.ts";
import { forTask as claudeForTask, orderRefusal, taskAccountKey } from "../claude_accounts/index.ts";
import { chat } from "../chat/index.ts";
import { ExecutorError, executors, READ_TIMEOUT_MS, STOP_TIMEOUT_MS } from "../executor/index.ts";
import {
  launch as executorLaunch,
  missingRuntime,
  sendBrief,
  sendWith,
  startedRun as executorStartedRun,
  threadModel,
} from "../executor/sessions.ts";
import { pendingQuestionText } from "../executor/thread_view.ts";
import { stepOf } from "../agents/paging.ts";
import { accessFor, deliverAtLaunch, refusal as githubRefusal } from "../github_app/sessions.ts";
import { deliverAtLaunch as hostTokenAtLaunch } from "../host_tokens/index.ts";
import { offlineBench } from "../train/bench.ts";
import { doneWhenText } from "../leads/digest.ts";
import { noteResult } from "../leads/owed.ts";
import { decisions } from "../ledger/decisions.ts";
import { link, NodeCommandError } from "../link/index.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { launchConnection } from "../connections/index.ts";
import { offClaude, orderRefusal as modelOrderRefusal, providerOf, taskKey as modelTaskKey } from "../model_accounts/index.ts";
import { forTask as onepasswordForTask } from "../onepassword/index.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { defaultEffortOf, pinned, servedWithCustom, speedHere, speedOf, unservedReason } from "../../shared/ai_models.ts";
import { offered, offering, pickProfile, profileFor, runsOn } from "../projects/picks.ts";
import { cachedServed, refreshServed, SERVED_SPAWN_WAIT_MS } from "../projects/served.ts";
import { profiles } from "../projects/profiles.ts";
import { cheapHelpersOn } from "../project_lead/store.ts";
import { routineProfile } from "./ladder.ts";
import { CLIMB_MODEL, climbOff, HELPER_TOOLS, LADDER_MODEL } from "./cheap_rules.ts";
import { resolveRunsOn, type SpawnAsk } from "./resolve.ts";
import { isoMs } from "../store/time.ts";
import { policy } from "../policy/index.ts";
import { taskSetup } from "../projects/settings.ts";
import { runOf } from "../reviews/run.ts";
import { reviewerError, type Reviewer } from "../reviews/plan.ts";
import { CHECKER_TOOLS } from "../reviews/screens_rules.ts";
import { store } from "../store/hub_store.ts";
import { changeRecords } from "../train/index.ts";
import { parsePrUrl } from "../../shared/git_host.ts";
import { parkedOf as parkedOfEvent } from "../usage/classify.ts";
import { usage } from "../usage/wire.ts";
import { work } from "../work/index.ts";
import { GhError } from "../train/github.ts";
import { agentRepo } from "../../shared/git_agent.ts";
import * as repos from "../repos/store.ts";
import { parseRepo, hostOf } from "../../shared/git_host.ts";
import { type HostApi, hostApi, type Hosts } from "../train/host_api.ts";
import type { MergeReads } from "./ci_wait.ts";
import { KEPT_STEPS } from "./kept_rules.ts";
import { type BranchPrError, githubRepo, hostError, openElseMerged, writersOpenPr } from "./pr.ts";
import { PortError, portError, type LaunchRequest, workspaceOf } from "./launch.ts";

export { PortError, portError, type LaunchRequest, type Worktree, workspaceOf } from "./launch.ts";

/** What a finished task thread changed. */
export type ThreadChanges = SessionChanges;

/** A rebuild of a thread's worktree: its source, and when the node did it. */
export type Rebuilt = [WorktreeSource, string | undefined];

/** A node command's result (`cmd_result`). */
export type CmdOutput = { exitCode?: number; outputTail: string };

/** Which "why you are woken" entry a task trigger is. */
export type WakeKind = "task_result" | "task_waiting" | "cap_raised" | "recovery" | "recovery_paused" | "quiet";

/** A held steer's id and its riders, sent with a task's next run (hub/steer `take_held`). */
export type HeldSteer = { id: string; riders: string[] };

/** The work area's observed changes: writers' paths, and writers whose node didn't say in time. */
export type Observed = { paths: Map<TaskId, string[]>; unknown: Set<TaskId> };

/** The matcher's intent; the work area builds and reads it. */
export type WorkIntent = unknown;

/** What tasks read from the work area (`work(hub)`). */
export type WorkArea = {
  scopeOf(r: ProjectRef): WorkScope | undefined;
  bindFromRoot(r: ProjectRef): Promise<WorkScope | undefined>;
  scopeOfRepo(repoId: RepoId): WorkScope | undefined;
  observe(scope: WorkScope, timeoutMs: number): Promise<Observed>;
  checkObserved(scope: WorkScope, intent: WorkIntent, paths: Map<TaskId, string[]>): WorkMatch[];
  matcher: {
    intent(project: ProjectRef, scope: WorkScope, title: string, prompt: string, pr: string | undefined, paths: string[]): WorkIntent;
  };
};

/** The repo policy file, as the policy area reads it. */
export type PolicyFile = { tools?: { allow: string[]; deny: string[] }; branchPrefix?: string };

/**
 * What other areas fill in on tasks when they start (`Object.assign(taskHooks(hub), { … })`), each absent until then.
 */
export type TaskHooks = {
  /**
   * The train: a finished task's PR was set after its `task.completed`, its readers of the git hosts, and where
   * an upstream PR stands, for a `wait_ci` with `merged` (absent: such a wait waits).
   */
  train?: Hosts & {
    onTaskPr(taskId: TaskId): void;
    entering?(prUrl: string): boolean;
    repoWithoutCi?(repo: string, base: string, branch?: string): Promise<boolean>;
    merges?: MergeReads;
  };
  /** The reviews area: whether a task is one of the train's reviewers, and a PR's still-open blocking findings. */
  reviews?: { isReviewer(taskId: TaskId): boolean; openBlocking(prUrl: string): string };
  /** hub/steer: a steer held for the task's next run, putting one back, and the steers a cut run never ran. */
  steer?: {
    takeHeld(taskId: TaskId, thread: ThreadRef, clientRequestId: string | { runId: string }, message: string): HeldSteer | undefined;
    rehold(id: string, failure?: string): void;
    holdUnrun(taskId: TaskId, runId: string): string[];
    /** A message from one task to another, as `agent_message` sends it. */
    tell(from: Task, to: TaskId, text: string): Promise<void>;
  };
};

/** The tasks area's hooks: `taskHooks(hub).train = …` from the train area's start, and so on. */
export const taskHooks = (hub: Hub): TaskHooks => hub.area<TaskHooks>("task_hooks", () => ({}));

export interface TaskPorts {
  isConnected(machineId: MachineId): boolean;
  /** Whether a connected node can guarantee an assigned review's model, effort and checkout. */
  exactReview?(machineId: MachineId): boolean;
  /** The runtime the linked node on the machine runs a release without, which a task on `profile` (or going on in
   * `thread`, there) needs: "Codex" for an OpenAI model. Undefined: it has it, or no node is linked to say. */
  missingRuntime?(machineId: MachineId, profile: string, thread?: ThreadRef): string | undefined;
  /** Resolves once the machine has a live node link. */
  awaitLive(machineId: MachineId, signal: AbortSignal): Promise<void>;
  /** When the machine's current node link went live, in ms; undefined while it has none. */
  liveSince(machineId: MachineId): number | undefined;
  /** When the node of the machine's live link said it had reported every run its restart cut off. */
  caughtUp(machineId: MachineId): { atMs: number; head: number } | undefined;
  /** The thread, and where its worktree's branch started when it has one. Throws a PortError. */
  launch(machineId: MachineId, request: LaunchRequest): Promise<{ threadId: string; base?: WorktreeBase }>;
  send(thread: ThreadRef, message: string, clientRequestId: string, taskAttempt?: number): Promise<void>;
  /** `send` that waits at most 15 s for the node, never two minutes: for a send made under the tasks lock. */
  sendBrief(thread: ThreadRef, message: string, clientRequestId: string): Promise<void>;
  /** A send as a steer's run: at the turn's boundary, with its id and riders. */
  sendSteer(thread: ThreadRef, message: string, clientRequestId: string, steer: HeldSteer, taskAttempt?: number): Promise<void>;
  /** What the node rebuilt the thread's worktree from the last time it was gone, and when. */
  recreatedFrom(thread: ThreadRef): Rebuilt | undefined;
  /** The run the thread is on, not a send queued behind it; undefined when unknown. */
  startedRun(thread: ThreadRef): string | undefined;
  /** Ends the thread's claude process; resolves only once the node saw it exit. `superseded`: the task moved to a newer threadRef, so the node refuses to run this one again. */
  stop(thread: ThreadRef, opts?: { superseded?: boolean }): Promise<void>;
  /** The node deletes the thread's worktree and the build output in it; fine too when it has no such session. */
  removeWorktree(thread: ThreadRef, superseded?: boolean): Promise<void>;
  /** Stops a `removeWorktree` under way: the task goes on in that worktree. */
  stopRemoval?(thread: ThreadRef): Promise<void>;
  /** The task ended: its agent's claude (and a VM's box) goes, unless the node sees it may still go on by itself. */
  stopIdle(thread: ThreadRef): Promise<void>;
  /** Why the disk guard or the usage brake holds new agents on the machine. */
  paused(machineId: MachineId): string | undefined;
  /** The machine's node runs read and review tasks in worktrees of their own. */
  detachedWorktrees(machineId: MachineId): boolean;
  /** Each step's summary, output tail and time, newest first; empty when unreadable. */
  actionTexts(thread: ThreadRef, limit: number): Promise<[string, string | undefined, string?][]>;
  /** The default branch at `cwd`; undefined when it has no branch with a commit. Throws a PortError. */
  defaultBranch(machineId: MachineId, cwd: string): Promise<string | undefined>;
  /** What the thread changed; undefined when the node could not say. */
  changes(thread: ThreadRef, detail?: boolean, pushed?: boolean, resumeAutoPush?: string): Promise<ThreadChanges | undefined>;
  /**
   * The PR whose head is `branch` in the repo at `remote`: its open one; else task `taskId`'s newest open one from another
   * of its branches (`writersOpenPr`); else its merged one. Throws a BranchPrError. `confirmed` is told the branch's own
   * answer (open, else merged) once it is read, before the writer's other branches are.
   */
  branchPr(remote: string, branch: string, taskId: TaskId, confirmed?: (pr: string | undefined) => void): Promise<string | undefined>;
  /** The train queues a finished task's PR found after its `task.completed`. */
  prFound(taskId: TaskId): void;
  /** Whether the train is still reading the PR, so has no Change of it yet. */
  prEntering?(prUrl: string): boolean;
  /** Whether fleetd knows no CI runs on PRs into `baseBranch` of the task's repo (false when CI exists or is unread). */
  repoWithoutCi?(r: ProjectRef, repoId: RepoId | undefined, baseBranch: string, branch?: string): Promise<boolean>;
  /** What the thread waits on a human for, if anything. */
  pendingQuestion(thread: ThreadRef): Promise<string | undefined>;
  /**
   * Executors' view of the thread: its latest assistant message whole, which its summary keeps only the ends of.
   * Undefined when the node could not say; plain ports never can.
   */
  latestText?(thread: ThreadRef): Promise<string | undefined>;
  /** The user message the node recorded for this run, even if the runner rolled it back. */
  runInput?(thread: ThreadRef, runId: string): Promise<string | undefined>;
  /** Whether a command the agent runs in the background may still be running, its end to wake the agent
   * (thread_view.ts `backgroundRunning`); undefined when unread, and from plain ports. */
  backgroundRunning?(thread: ThreadRef, nowMs: number): Promise<boolean | undefined>;
  /** The thread's newest KEPT_STEPS steps, newest first, as agent_work reads them; undefined when unread. */
  workSteps?(thread: ThreadRef): Promise<WorkStep[] | undefined>;
  /** A node command (`cmd_check`); undefined when the node could not run it. */
  runCommand(machineId: MachineId, cwd: string, argv: string[], timeoutSec: number): Promise<CmdOutput | undefined>;
  workstream(id: WorkstreamId): Workstream | undefined;
  /** A reviewer recovering into the same thread must still have its assigned profile and a capable node. */
  checkReviewResume?(task: Task, thread: ThreadRef): void;
  /** Refreshes the cached served-model lists before `spawnProfile`, with no lock held. */
  refreshModels?(): Promise<void>;
  /** The profile a spawn in the project runs on (tasks/resolve.ts `resolveRunsOn`). Throws the refusal's words. */
  spawnProfile(r: ProjectRef, ask: SpawnAsk): string;
  /**
   * The ladder's next step for a routine task of `r` on `profile` (tasks/ladder.ts): the bot's Agents pick while its
   * cheap-helpers switch is on and it runs on the first step, else undefined.
   */
  climbProfile?(r: ProjectRef, profile: string | undefined): string | undefined;
  /** `fold`: a later wake line with the same fold replaces this one while it is held or pending (`Trigger.fold`). */
  wake(r: ProjectRef, kind: WakeKind, text: string, fold?: string, workstreamId?: WorkstreamId, ask?: { taskId: TaskId; questionId: string }): void;
  /** A helper's answer to its writer, as a message from it (tasks/helpers.ts); absent, the lead is woken with it. */
  tellWriter?(helper: Task, writer: TaskId, text: string): Promise<void>;
  /** The brief's done-when lines as text, for the task prompt's "Done when:". */
  doneWhenText(brief: Brief): string;
  /** The key of the account a task of `order` on `profile` would run on, on the machine: whose usage pause holds it.
   * Claude's, or Google's for a profile on Antigravity (model_accounts). */
  claudeAccountKey(r: ProjectRef, order: WorkstreamId, machineId: MachineId, profile?: string): string | undefined;
  /** Why the order's agents on `profile` have no account to run on: its message and fix. */
  /** Why the order's work can't run, on `machine` when given (else on any machine), with what to do. */
  claudeRefusal(r: ProjectRef, order: WorkstreamId, profile?: string, machine?: string): [string, string] | undefined;
  /** Why a task of `kind` on `repo` can't open the order's PRs: its message and fix. */
  githubRefusal(r: ProjectRef, order: WorkstreamId, kind: TaskKind, repo: RepoId | undefined): [string, string] | undefined;
  /** A line for the person in the project's chat. */
  tellPerson(r: ProjectRef, text: string): void;
  /** One chat line listing the worktrees a nightly cleanup kept. */
  tellKept(r: ProjectRef, kept: WorktreesKept, text: string): void;
  /** The active global decision on `key`. */
  globalDecision(key: string): string | undefined;
  /** The decisions `text` (a task's brief) names by id or key. */
  decisionsCited(r: ProjectRef, text: string): Decision[];
  /** The project's repo policy file. Throws a ToolError for a broken one, `machine_offline` when unread. */
  policy(r: ProjectRef): Promise<PolicyFile>;
  /** The usage pause holding new turns of `account` on the machine. */
  usageGate(machineId: MachineId, account: string | undefined): string | undefined;
  /** The parking a `thread.usage_limited` event describes, as usage keeps it. */
  parkedOf(event: HubEvent): UsageParked | undefined;
  takeHeld(taskId: TaskId, thread: ThreadRef, clientRequestId: string | { runId: string }, message: string): HeldSteer | undefined;
  rehold(id: string, failure?: string): void;
  holdUnrun(taskId: TaskId, runId: string): string[];
  /** The work area. */
  work(): WorkArea | undefined;
}

const WAKE_LINES: Record<WakeKind, LineKind> = {
  task_result: "task_result",
  task_waiting: "task_waiting",
  cap_raised: "cap_raised",
  recovery: "recovery",
  recovery_paused: "recovery_paused",
  quiet: "quiet",
};

/** What `machine`'s live node said of Claude accounts (claude_accounts `node_accounts`). */
const nodeAccounts = (hub: Hub, m: MachineId) =>
  link(hub).can(m, CAP_CLAUDE_ACCOUNTS) ? "runs" : link(hub).lacks(m, CAP_CLAUDE_ACCOUNTS) ? "too_old" : "offline";

/** The read the hub's executor makes of a project root (`project_for_root`). */
function projectAt(hub: Hub, m: MachineId, root: string): string {
  const p = store(hub)
    .projectsList(m)
    .find((p) => p.workspaceRoot === root);
  if (p) return p.projectId;
  const ck = hub.db.conn
    .query<{ node_project_id: string }, [string, string]>(
      "SELECT node_project_id FROM project_checkouts WHERE run_machine_id = ? AND workspace_root = ? ORDER BY updated_ms DESC LIMIT 1",
    )
    .get(m, root);
  if (ck) return ck.node_project_id;
  throw new PortError(false, `no bot on ${m} has its workspace root at ${root}`);
}

/** An unconnected host must never fall back to the GitHub app, even for a read. */
export function taskHost(hosts: Hosts, repo: string) {
  const host = hostApi(hosts, repo);
  if (host === hosts.github && hostOf(repo).id !== "github") throw new GhError("missing", `fleetd isn't connected to ${hostOf(repo).name}`);
  return host;
}

/** The real ports, over the hub's areas. */
export function hubTaskPorts(hub: Hub): TaskPorts {
  const ex = () => executors(hub);
  const hooks = () => taskHooks(hub);
  const call = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (error) {
      throw portError(error);
    }
  };
  return {
    isConnected: (m) => ex().isConnected(m),
    exactReview: (m) => link(hub).can(m, CAP_EXACT_REVIEW),
    // The model the launch or send below runs: the thread's own where it goes on, else its profile's.
    missingRuntime: (m, profile, thread) => missingRuntime(hub, m, (thread && threadModel(hub, thread)) ?? profileModel(hub, profile)),
    awaitLive: (m, signal) => ex().awaitLive(m, signal),
    liveSince: (m) => ex().liveSince(m),
    caughtUp: (m) => ex().caughtUp(m),

    launch: (m, request) =>
      call(async () => {
        const assigned = assignedReviewer(hub, request);
        // A new worktree is set up first, by a node that can, with its repo's commands; a check on screens's build after.
        const canSetup = request.worktree !== undefined && link(hub).can(m, CAP_WORKTREE_SETUP);
        const repoSetup = canSetup ? taskSetup(hub, request.projectRef, request.repoId) : undefined;
        const build = canSetup ? request.screens?.build : undefined;
        const setup = build !== undefined ? { ...repoSetup, commands: [...(repoSetup?.commands ?? []), build] } : repoSetup;
        // The checkout it runs in, where its order's GitHub token goes.
        const on: ProjectRef = { machineId: m, projectId: request.projectId };
        const bench = offlineBench(hub);
        if (bench) {
          if (!request.orderId || request.screens) throw new PortError(false, "Offline Bench requires a trial-local task");
          bench.dispatch(request.projectRef, request.orderId, on);
          if (bench.privateGit && request.kind === "review" && !assigned) throw new PortError(false, "Missing private review assignment.");
          if (bench.privateGit && request.kind === "write" && request.worktree?.branch !== bench.privateGit.branch) {
            throw new PortError(false, "Unbound private writer branch.");
          }
        }
        let prompt = request.prompt;
        let workspace: SessionWorkspace | undefined;
        const w = request.worktree;
        if (w) {
          // The head the merge train has for the PR: a node with that commit asks no remote.
          workspace = workspaceOf(w, (pr) => {
            if (bench?.privateGit) return bench.privateReviewHead(request.reviewTask ?? "", pr);
            const parsed = parsePrUrl(pr);
            return parsed ? changeRecords(hub).openFor(parsed.repo, parsed.number)?.headSha : undefined;
          });
        }
        // A moved GitCafe or Origin writer cannot read PRs with its contents-only token.
        // On these hosts the hub also handles every writer's request to open one.
        if (workspace?.type === "worktree" && request.gitTools) {
          workspace.stopAutoPush = true;
          try {
            const repo = agentRepo(repos.of(hub.db.conn, request.projectRef), request);
            const train = hooks().train;
            if (repo && train) workspace.stopAutoPush = (await taskHost(train, repo).pullsFor(repo, workspace.branch, "all")).length > 0;
          } catch { /* no answer, no automatic push */ }
        }
        if (assigned && (workspace?.type !== "detached" || workspace.head !== assigned.headSha)) {
          throw new PortError(false, "This review requires a detached checkout of the assigned PR head.");
        }
        // Its order's starter's Claude account: refused when they have none here. One on Antigravity runs on their
        // Google account instead, which the launch works out (executor/sessions.ts).
        const account =
          offClaude(modelOf(hub, request.projectRef, request.profile))
            ? undefined
            : claudeForTask(hub.db, (machine) => nodeAccounts(hub, machine), request.projectRef, request.orderId, m);
        if (account && "message" in account) throw new PortError(false, `${account.message} ${account.fix}`);
        // Its order's GitHub token (D187); a writer that can't have its starter's isn't run on the machine's login. A check
        // on screens has no use for it. One that only reads or reviews gets a token that can only read.
        const access = accessFor(hub, m, request.kind);
        if (request.orderId !== undefined && request.screens === undefined) {
          try {
            const pending = await deliverAtLaunch(hub, request.projectRef, request.orderId, request.repoId, request.kind === "write", on, access);
            if (pending !== undefined) prompt = `${prompt}\n\n${pending}`;
          } catch (e) {
            const why = e instanceof Error ? e.message : String(e);
            if (request.kind === "write") {
              const offline = e instanceof NodeCommandError && e.reason === "offline";
              throw new PortError(offline, `The order's GitHub token couldn't be handed over: ${why}.`);
            }
            console.warn(`github: no token for the order's agents (${request.orderId}): ${why}`);
          }
          // The same on GitCafe and Origin (host_tokens): a machine whose fleetd is too old for them is told to update.
          try {
            const pending = await hostTokenAtLaunch(hub, request.projectRef, request.orderId, request.repoId, on, access);
            if (pending !== undefined) prompt = `${prompt}\n\n${pending}`;
          } catch (e) {
            const why = e instanceof Error ? e.message : String(e);
            if (request.kind === "write") {
              const offline = e instanceof NodeCommandError && e.reason === "offline";
              throw new PortError(offline, `The order's git token couldn't be handed over: ${why}.`);
            }
            console.warn(`git hosts: no token for the order's agents (${request.orderId}): ${why}`);
          }
        }
        const onepassword = bench ? undefined : onepasswordForTask(hub.db, request.orderId, m);
        return executorLaunch(
          hub,
          m,
          {
            projectId: request.projectId,
            prompt,
            ...(request.systemPrompt !== undefined ? { systemPrompt: request.systemPrompt } : {}),
            profile: request.profile,
            runtimeMode: "full-access",
            title: request.title,
            clientRequestId: request.clientRequestId,
          },
          {
            ...(workspace ? { workspace } : {}),
            usageProjectRef: request.projectRef,
            ...(request.gitTools ? { gitTools: request.gitTools } : {}),
            ...(request.task ? { task: request.task } : {}),
            role: "worker",
            ...(request.chip ? { chip: request.chip } : {}),
            ...(request.steer ? { steer: request.steer } : {}),
            ...(assigned ? { exactReview: true as const, model: [assigned.model, assigned.effort] as [string, Reviewer["effort"]] } : {}),
            mcpRole: request.kind === "write" ? "writer" : "reviewer",
            ...(request.orderId !== undefined ? { orderId: request.orderId } : {}),
            ...(access === "read" ? { repoAccess: "read" as const } : {}),
            ...(setup ? { setup } : {}),
            ...(account ? { claudeAccount: account } : {}),
            ...(onepassword !== undefined ? { onepassword } : {}),
            ...(request.place !== undefined ? { place: request.place } : {}),
            ...(request.size !== undefined ? { size: request.size } : {}),
            ...(request.fresh ? { fresh: true } : {}),
            // A check on screens works through its desktop alone: no shell, no files, no code.
            ...(request.screens !== undefined ? { onlyTools: CHECKER_TOOLS, desktopStart: request.screens.start } : {}),
            // A helper looks and runs commands in its own worktree: no tool that edits, no fleetd call.
            ...(request.helper === true ? { onlyTools: HELPER_TOOLS } : {}),
          },
        );
      }),
    send: (thread, message, id, taskAttempt) => call(async () => void (await sendWith(hub, thread, message, id, { taskAttempt }))),
    sendBrief: (thread, message, id) => call(async () => void (await sendBrief(hub, thread, message, id))),
    sendSteer: (thread, message, id, steer, taskAttempt) =>
      call(async () => void (await sendWith(hub, thread, message, id, { mode: "boundary", steer: steer.id, riders: steer.riders, taskAttempt }))),
    recreatedFrom: (thread) => ex().tracked(thread)?.recreatedFrom,
    startedRun: (thread) => executorStartedRun(hub, thread),
    stop: (thread, opts) =>
      call(
        async () =>
          void (await ex().call(
            thread.machineId,
            "stop",
            { op: "stop", sessionId: thread.threadId, removeWorktree: false, ...(opts?.superseded ? { superseded: true } : {}) },
            STOP_TIMEOUT_MS,
          )),
      ),
    stopIdle: (thread) =>
      call(async () => void (await ex().call(thread.machineId, "stop", { op: "stop", sessionId: thread.threadId, idle: true }, STOP_TIMEOUT_MS))),
    removeWorktree: async (thread, superseded) => {
      try {
        await ex().call(thread.machineId, "stop", { op: "stop", sessionId: thread.threadId, removeWorktree: true, ...(superseded ? { superseded } : {}) }, STOP_TIMEOUT_MS);
      } catch (error) {
        if (error instanceof ExecutorError && error.kind === "thread_not_found") return;
        throw portError(error);
      }
    },
    // The node takes any interrupt of the session for it; with a run named that never was, none that runs by then ends.
    stopRemoval: (thread) =>
      call(async () => void (await ex().call(thread.machineId, "interrupt", { op: "interrupt", sessionId: thread.threadId, runId: "removal" }, READ_TIMEOUT_MS))),
    paused: (m) => link(hub).paused(m),
    detachedWorktrees: (m) => link(hub).can(m, CAP_DETACHED),
    actionTexts: async (thread, limit) => {
      try {
        return (await ex().views.actions(thread, limit, false, true)).map((a) => [a.summary, a.outputTail, a.at]);
      } catch {
        return [];
      }
    },
    defaultBranch: (m, cwd) =>
      call(async () => {
        const out = await ex().call(m, "read", { op: "default_branch", projectId: projectAt(hub, m, cwd) }, READ_TIMEOUT_MS);
        if (out.kind !== "default_branch") throw new PortError(false, "the node sent no default branch");
        return out.branch;
      }),
    changes: async (thread, detail, pushed, resumeAutoPush) => {
      try {
        const out = await ex().call(thread.machineId, "read", { op: "changes", sessionId: thread.threadId, ...(detail ? { detail } : {}), ...(pushed ? { pushed } : {}), ...(resumeAutoPush && { resumeAutoPush }) }, READ_TIMEOUT_MS);
        if (out.kind !== "changes") return undefined;
        return {
          ...(out.branch !== undefined ? { branch: out.branch } : {}),
          ...(out.worktreePath !== undefined ? { worktreePath: out.worktreePath } : {}),
          paths: out.paths,
          ...(out.pushed && { pushed: out.pushed }),
          ...(out.diff && { diff: out.diff }),
          ...(out.upstream && { upstream: out.upstream }),
        };
      } catch {
        return undefined;
      }
    },
    branchPr: async (remote, branch, taskId, confirmed) => {
      if (offlineBench(hub)?.privateGit) throw { kind: "no_reader" } satisfies BranchPrError;
      const parsed = parseRepo(remote);
      const repo = parsed && hostOf(parsed).id !== "github" ? parsed : githubRepo(remote);
      if (repo === undefined) throw { kind: "no_reader" } satisfies BranchPrError;
      const train = hooks().train;
      const name = hostOf(repo).name;
      if (!train) throw { kind: "unread", why: `the train's ${name} reader isn't running yet` } satisfies BranchPrError;
      let host: HostApi;
      try {
        host = taskHost(train, repo);
      } catch {
        throw { kind: "refused", why: `Check the bot's connection to ${name}.` } satisfies BranchPrError;
      }
      const list = async <T>(read: Promise<T[]>): Promise<T[]> => {
        try {
          return await read;
        } catch (error) {
          const e = error as { kind?: string; message?: string };
          const answer = error instanceof GhError ? error.answer : undefined;
          console.warn(`tasks: branch PR not read (${remote} ${branch}): ${answer ? `${answer.status} ${answer.message}` : e.message}`);
          if (answer) throw hostError(answer.status, answer.message, hostOf(repo).name);
          if (name !== "GitHub" && (e.kind === "auth" || e.kind === "missing"))
            throw { kind: "refused", why: `Check the bot's connection to ${name}.` } satisfies BranchPrError;
          if (e.kind === "auth") throw { kind: "refused", why: "gh not logged in" } satisfies BranchPrError;
          if (e.kind === "missing") throw { kind: "refused", why: "gh not installed" } satisfies BranchPrError;
          throw { kind: "unread", why: e.message ?? String(error) } satisfies BranchPrError;
        }
      };
      const own = await list(host.pullsFor(repo, branch, "all"));
      if (own.some((p) => p.state === "open")) return openElseMerged(repo, own);
      confirmed?.(openElseMerged(repo, own));
      // None open on its branch: a resumed writer's newer PR from another of its branches, before the merged one.
      // That read failing leaves the branch's own answer, as before: never a link in the report instead.
      const open = await list(host.openPulls(repo)).catch(() => []);
      return writersOpenPr(repo, taskId, branch, open) ?? openElseMerged(repo, own);
    },
    prFound: (taskId) => {
      const train = hooks().train;
      if (train) queueMicrotask(() => train.onTaskPr(taskId));
    },
    prEntering: (prUrl) => hooks().train?.entering?.(prUrl) ?? false,
    repoWithoutCi: async (r, repoId, baseBranch, branch) => {
      if (offlineBench(hub)) return true;
      const repo = agentRepo(repos.of(hub.db.conn, r), { projectRef: r, repoId });
      if (!repo) return false;
      return (await hooks().train?.repoWithoutCi?.(repo, baseBranch, branch)) ?? false;
    },
    pendingQuestion: async (thread) => {
      const pending = ex().tracked(thread)?.pending;
      return pending ? pendingQuestionText(pending) : undefined;
    },
    latestText: (thread) => ex().views.latestText(thread).catch(() => undefined),
    runInput: async (thread, runId) => {
      const message = (await ex().views.view(thread).catch(() => undefined))?.view.messages.get(runId);
      return message?.role === "user" ? message.text : undefined;
    },
    backgroundRunning: (thread, nowMs) => ex().views.backgroundRunning(thread, nowMs).catch(() => undefined),
    workSteps: async (thread) => {
      try {
        const work = await ex().views.work(thread, undefined, KEPT_STEPS);
        return work.rows.flatMap(([id, row]) => {
          const step = stepOf(id, row);
          return step ? [step] : [];
        });
      } catch {
        return undefined;
      }
    },
    runCommand: async (m, cwd, argv, timeoutSec) => {
      try {
        const out = (await link(hub).commands.run(m, { cwd, argv, timeoutSec })) as { exitCode?: number | null; outputTail?: string };
        return { ...(typeof out.exitCode === "number" ? { exitCode: out.exitCode } : {}), outputTail: out.outputTail ?? "" };
      } catch {
        return undefined;
      }
    },
    workstream: (id) => workstreamGet(hub.db.conn, id),
    refreshModels: async () => {
      await refreshServed(hub, { waitMs: SERVED_SPAWN_WAIT_MS });
    },
    checkReviewResume: (task, thread) => {
      if (!ex().isConnected(thread.machineId)) throw PortError.offline(thread.machineId);
      const slot = assignedReviewer(hub, { reviewTask: task.taskId, profile: task.profile ?? "" });
      const bench = offlineBench(hub);
      if (bench?.privateGit && (!slot || bench.privateReviewHead(task.taskId, task.pr ?? "") !== slot.headSha)) {
        throw new PortError(false, "Missing private review assignment.");
      }
      if (slot && !link(hub).can(thread.machineId, CAP_EXACT_REVIEW)) {
        throw new PortError(false, "Update the node before resuming the assigned review.");
      }
    },
    spawnProfile: (r, ask) => spawnProfile(hub, r, ask),
    climbProfile: (r, profile) => {
      // Off, a bot's tasks end as they always have, whatever model a lead named.
      if (!cheapHelpersOn(hub.db.conn, r) || modelOf(hub, r, profile) !== LADDER_MODEL) return undefined;
      // Up to Opus, never to the Agents pick: a pick of Haiku (bare or routed) or Sonnet is no step up.
      const off = climbOff(offered(hub));
      if (off !== undefined) {
        console.warn(`tasks: ${r.projectId}'s routine job ends failed: ${off}`);
        return undefined;
      }
      try {
        return profileFor(hub.db.conn, pinned({ model: CLIMB_MODEL, reasoning: defaultEffortOf(CLIMB_MODEL) }), isoMs(hub.clock.now()));
      } catch (error) {
        console.warn(`tasks: the ladder's next step not read (${r.projectId}):`, error);
        return undefined;
      }
    },
    tellWriter: async (helper, writer, text) => {
      const steer = hooks().steer;
      if (steer === undefined) throw new Error("the steer area isn't started");
      await steer.tell(helper, writer, text);
    },
    wake: (r, kind, text, fold, workstreamId, ask) => {
      leadWakes(hub).trigger(r, { kind: "line", line: WAKE_LINES[kind], text, ...(ask ? { ask } : {}), ...(fold !== undefined ? { fold } : {}), ...(workstreamId ? { workstreamId } : {}) });
      // A research order's last result: its answer is owed to the person until the lead settles it.
      if (kind === "task_result" && workstreamId) noteResult(hub, r, workstreamId);
    },
    doneWhenText: (brief) => doneWhenText(brief.doneWhen, 2000),
    claudeAccountKey: (r, order, m, profile) => {
      const model = modelOf(hub, r, profile);
      return offClaude(model) ? modelTaskKey(hub.db, model, order, m) : taskAccountKey(hub.db, r, order, m);
    },
    claudeRefusal: (r, order, profile, machine) => {
      const model = modelOf(hub, r, profile);
      // An added endpoint's removed while the task waited, or its key isn't on the machine: as its launch would say.
      const on = isConnectionModel(model) && machine !== undefined ? launchConnection(hub, model, machine) : undefined;
      if (isConnectionModel(model)) return on && "message" in on ? [on.message, on.fix] : undefined;
      const refused = providerOf(model) !== undefined ? modelOrderRefusal(hub.db, model, order, machine) : orderRefusal(hub.db, r, order, machine);
      return refused ? [refused.message, refused.fix] : undefined;
    },
    githubRefusal: (r, order, kind, repo) => {
      if (offlineBench(hub)?.privateGit) return undefined;
      const refused = githubRefusal(hub, r, order, kind, repo);
      return refused ? [refused.message, refused.fix] : undefined;
    },
    tellPerson: (r, text) => {
      try {
        chat(hub).activity(r, { kind: "worktree", tone: "warning", label: text });
      } catch (error) {
        console.warn("an activity for the person was not recorded:", error);
      }
    },
    tellKept: (r, kept, text) => {
      try {
        const detail = kept.items.map((i) => `${i.title}: ${i.path}`).join("; ");
        chat(hub).activity(r, { kind: "worktree", label: text, ...(detail ? { detail } : {}) });
      } catch (error) {
        console.warn("the worktrees kept were not recorded:", error);
      }
    },
    globalDecision: (key) => {
      try {
        return decisions(hub).globalValue(key);
      } catch {
        return undefined;
      }
    },
    decisionsCited: (r, text) => {
      try {
        return decisions(hub).cited(r, text);
      } catch (error) {
        // Unread, the prompt goes without them: the agent can still search.
        console.warn("the brief's decisions were not read:", error);
        return [];
      }
    },
    policy: (r) => policy(hub).get(r),
    // A hub that moved to fleetd cloud (hub/transfer/move.ts) starts no agents here: they run there.
    usageGate: (m, account) => hub.peek<{ hold(): string | undefined }>("hub_move")?.hold() ?? usage(hub).gateFor(m, account),
    parkedOf: (event) => {
      const parked = parkedOfEvent(event) as UsageParked | undefined;
      if (!parked || event.machineId === undefined || event.threadId === undefined) return parked;
      // The usage layer's own park of it, once applied, also knows when it tries a limit with no reset again.
      const own = usage(hub).parkedOf({ machineId: event.machineId, threadId: event.threadId }) as UsageParked | undefined;
      return own && own.since === parked.since && own.checkAt !== undefined ? { ...parked, checkAt: own.checkAt } : parked;
    },
    takeHeld: (...args) => hooks().steer?.takeHeld(...args),
    rehold: (id, failure) => hooks().steer?.rehold(id, failure),
    holdUnrun: (taskId, run) => hooks().steer?.holdUnrun(taskId, run) ?? [],
    work: () => work(hub),
  };
}

/**
 * The profile a spawn runs on: an assigned reviewer on its exact profile; a routine job the
 * ladder's first step while its bot's switch is on (tasks/ladder.ts); a lead's profile from before Settings › AI, when
 * it names no model, on it while the workspace has it; else what `resolveRunsOn` says, made when no profile has its
 * model and level yet.
 */
export function spawnProfile(hub: Hub, r: ProjectRef, ask: SpawnAsk): string {
  const listed = cachedServed(hub);
  const workspace = offering(hub, listed);
  const { models, on } = workspace;
  // A model ID added in Settings › AI runs though the endpoint's list leaves it out: it worked on a call when added.
  const served = servedWithCustom(listed, on.custom);
  const offersSuffix = () => {
    const names = models.filter((m) => m.refused === undefined && m.fast !== true).map((m) => `\`${m.id}\``);
    return names.length > 0 ? `; it offers ${names.join(", ")}` : "";
  };
  if (ask.kind === "review" && ask.reviewProfile !== undefined) {
    const reviewProfile = profiles(hub).byName(ask.reviewProfile);
    if (!reviewProfile) throw new Error("The assigned reviewer profile no longer exists.");
    const why = unservedReason(reviewProfile.model, served);
    if (why !== undefined) throw new Error(`${why}${offersSuffix()}`);
    return ask.reviewProfile;
  }
  if (ask.routine === true && ask.model === undefined && ask.reasoning === undefined && ask.speed === undefined) {
    const routine = routineProfile(hub.db.conn, r, models, isoMs(hub.clock.now()));
    if (routine !== undefined) return routine;
  }
  const legacy = ask.kind !== "review" && ask.model === undefined && ask.reasoning === undefined && ask.speed === undefined ? ask.profile : undefined;
  const legacyProfile = legacy !== undefined ? profiles(hub).byName(legacy) : undefined;
  if (legacyProfile !== undefined) {
    const why = unservedReason(legacyProfile.model, served);
    if (why !== undefined) throw new Error(`${why}${offersSuffix()}`);
    return legacyProfile.name;
  }
  const runs = resolveRunsOn(ask, runsOn(hub, r, "agents", listed), models, served, workspace);
  return profileFor(hub.db.conn, runs, isoMs(hub.clock.now()));
}

/** The model a task on `profile` runs (the bot's Agents pick's for none); undefined when the profiles can't be read. */
export function modelOf(hub: Hub, r: ProjectRef, profile: string | undefined): string | undefined {
  try {
    return profiles(hub).chosen(profile ?? pickProfile(hub, r, "agents")).model;
  } catch {
    return undefined;
  }
}

/** The model a launch on `profile` runs, as the executor's launch reads it; undefined when the profiles can't be read. */
function profileModel(hub: Hub, profile: string): string | undefined {
  try {
    return profiles(hub).chosen(profile).model;
  } catch {
    return undefined;
  }
}

/** A queued or resumed review must not follow a renamed profile to the default model. */
export function assignedReviewer(hub: Hub, request: Pick<LaunchRequest, "reviewTask" | "profile">): (Reviewer & { headSha: string }) | undefined {
  if (!request.reviewTask) return;
  const row = hub.db.conn.query<{ change_id: string }, [string]>("SELECT change_id FROM review_tasks WHERE task_id = ?").get(request.reviewTask);
  if (!row) return; // manual review
  const run = runOf(hub.db.conn, row.change_id);
  const slot = run?.slots.find(s => s.taskId === request.reviewTask);
  const change = changeRecords(hub).get(row.change_id);
  const profile = profiles(hub).byName(request.profile);
  if (!run || run.settled || !slot || slot.failure || !change || change.headSha !== run.headSha ||
      !profile || profile.model !== slot.model || profile.effort !== slot.effort || speedOf(profile) !== speedHere(slot.model, slot.speed, true) ||
      reviewerError([slot], offered(hub))) {
    throw new PortError(false, "This review assignment is stale or no longer available.");
  }
  return { model: slot.model, effort: slot.effort, ...(slot.speed ? { speed: slot.speed } : {}), headSha: run.headSha };
}
