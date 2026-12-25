// The hub's `TrainHost`: the train and reviews reach other areas only
// through here. What isn't on main yet is read with `hub.peek(name)` under the names the lead set (D355), and answers
// as if there were nothing while it is absent: Tasks' spawn, message and cancel (`tasks`), the order intake (`intake`,
// the leads area's), the project policy's branch prefix (`policy`), the work ledger's landings (`work`) and machine
// roles (`machine_roles`).
import { repoKeyOf, repoOfKey } from "../../shared/git_host.ts";
import type { AiModel, Brief, Change, KnownHubEventType, Merger, MergeMode, ProjectRef, RiskRules, Task, UserStep, Workstream } from "../../shared/contracts.ts";
import { CAP_COMMIT_DIFF } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { offlineBench } from "./bench.ts";
import { leadWakes, trainLine } from "../api/leads.ts";
import type { ReviewLimitNotice } from "../api/lead_lines.ts";
import { chat } from "../chat/index.ts";
import { executors } from "../executor/index.ts";
import { sealedFor } from "../host_tokens/index.ts";
import { leads } from "../leads/index.ts";
import { reviewChips } from "../leads/chips.ts";
import { busy } from "../leads/stalled.ts";
import { link as nodeLink } from "../link/index.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { launchConnection } from "../connections/index.ts";
import { localUsageKey, orderRefusal, providerOf, taskKey } from "../model_accounts/index.ts";
import { orderRefusal as claudeRefusal, taskAccountKey } from "../claude_accounts/index.ts";
import { usage } from "../usage/wire.ts";
import { workstreamGet, workstreamNumber } from "../orders/workstreams.ts";
import { archived, mergeModeOf, mergesOf, riskRulesOf } from "../project_lead/store.ts";
import { offered, pickProfile, profileFor, runsOn } from "../projects/picks.ts";
import { profiles } from "../projects/profiles.ts";
import { companyOf, defaultEffortOf, pinned, type RunsOn, speedFlags } from "../../shared/ai_models.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { roster, type Reviewer, type Slot } from "../reviews/plan.ts";
import { frozenCandidate } from "../reviews/candidate.ts";
import { time as timeArea } from "../time/index.ts";
import type { EventView, GitLogin, NodeRun, ReviewSpawn, TaskView, TimeSink, TrainHost, WorkstreamView, WorkView, WriterSpawn } from "./host.ts";
import { isLabelBrief } from "./label.ts";
import { mentionsPr } from "./held_rules.ts";
import { readySource, readyText } from "./ready_text.ts";
import { proofSteps, visibleSteps } from "../leads/steps.ts";
import * as seams from "./seams.ts";
import { Repeats, warnHourly } from "./repeats.ts";
import { TRAIN_BY, writersBranch } from "./service.ts";

/** The caller a task operation is made as: the project, and `by` on whatever it writes. */
export type TaskCaller = { projectRef: ProjectRef; by: string; chips?: ReturnType<typeof reviewChips> };

/** `hub.peek("tasks")`, the tasks area's service (T2343). */
export type TasksPort = {
  spawn(
    caller: TaskCaller,
    input: { workstreamId: string; title: string; kind: "review" | "write"; prompt: string; pr: string; profile?: string; notDuplicateOf?: string[]; notDuplicateWhy?: string },
  ): Promise<Task>;
  message(caller: TaskCaller, taskId: string, text: string): Promise<Task>;
  queuedForUsage?(task: Task): boolean;
  holdMessage(taskId: string, text: string): Promise<void>;
  waitingOn(taskId: string, except?: string): string | undefined;
  cancel(caller: TaskCaller, taskId: string, reason?: string): Promise<unknown>;
};

/** `hub.peek("intake")`, the leads area's order intake. */
type TrainIntake = { projectRef: ProjectRef; text: string; clientRequestId: string; channel: "train"; by: string };
export type IntakePort = {
  submit(input: TrainIntake): Promise<{ workstreamId: string }> | { workstreamId: string };
  openBriefed?(input: TrainIntake, brief: Brief): { workstreamId: string; stopped?: true };
  close?(r: ProjectRef, workstreamId: string, reason: string, by: string): Promise<unknown>;
};

/** `hub.peek("issues")`, issues as orders (hub/issues). */
export type IssuesPort = { fixesFor(workstreamId: string, repo: string): string | undefined };

/** `hub.peek("policy")`, the project policy file (T2256's integrations/policy). */
export type PolicyPort = { get(r: ProjectRef): Promise<{ branchPrefix?: string }> };
export type WorkPort = { watches(scope: { repoKey: string; base: string }): boolean };
export type MachineRolesPort = { agents(machineId: string): boolean };

const DEFAULT_BRANCH_PREFIX = "fleetd/";
/** The most open orders, and tasks of each, `writers` reads: far past any project's real count. */
const WRITERS_MAX = 1_000;

const notPorted = (what: string) => new Error(`${what} isn't running on this workspace`);

/** A task as the train reads it. */
export function taskView(task: Task, model?: string): TaskView {
  const view: TaskView = { taskId: task.taskId, projectRef: task.projectRef, workstreamId: task.workstreamId, kind: task.kind, state: task.state };
  const result = (task as { result?: { prUrl?: string; tail?: string } }).result;
  if (task.pr !== undefined) view.pr = task.pr;
  if (result?.prUrl !== undefined) view.prUrl = result.prUrl;
  if (result?.tail !== undefined) view.resultTail = result.tail;
  if (task.profile !== undefined) view.profile = task.profile;
  if (task.parked !== undefined) view.parked = true;
  if (model !== undefined) {
    view.model = model;
    view.company = companyOf(model);
  }
  return view;
}

/** How long a checkout may take to give one commit's diff, a fetch of what it lacks included. */
const COMMIT_DIFF_TIMEOUT_MS = 150_000;

export class HubHost implements TrainHost {
  /** The projects whose policy the train couldn't read: each error warns once, then at most hourly. */
  private readonly policyUnread = new Repeats();

  constructor(private readonly hub: Hub) {}

  time(): TimeSink | undefined {
    const sink = timeArea(this.hub).sink;
    return {
      close: (prefix, atMs) => sink.close(prefix, atMs),
      span: (span) => sink.span({ src: "h", status: "ok", ...span } as never),
    };
  }

  async branchPrefix(r: ProjectRef): Promise<string | undefined> {
    // A project removed while its train or PRs were in flight has no policy left to read: nothing to warn of.
    if (this.projectRemoved(r)) return undefined;
    const policy = this.hub.peek<PolicyPort>("policy");
    if (!policy) return DEFAULT_BRANCH_PREFIX;
    const key = seams.refKey(r);
    try {
      const prefix = (await policy.get(r)).branchPrefix;
      if (this.policyUnread.clear(key)) console.info(`train: policy of ${key} read again for the branch prefix`);
      return prefix ?? DEFAULT_BRANCH_PREFIX;
    } catch (error) {
      warnHourly(this.policyUnread, this.hub.clock.now(), [key], (error as Error).message, `train: policy of ${key} not read for the branch prefix: ${(error as Error).message}`);
      return undefined;
    }
  }

  issueFixes(workstreamId: string, repo: string): string | undefined {
    return this.hub.peek<IssuesPort>("issues")?.fixesFor(workstreamId, repo);
  }

  async openOrder(r: ProjectRef, text: string, requestId: string): Promise<string> {
    const intake = this.hub.peek<IntakePort>("intake");
    if (!intake) throw notPorted("the order intake");
    return (await intake.submit({ projectRef: r, text, clientRequestId: requestId, channel: "train", by: TRAIN_BY })).workstreamId;
  }

  async openBriefedOrder(r: ProjectRef, text: string, requestId: string, brief: Brief): Promise<{ workstreamId: string; stopped?: true }> {
    const intake = this.hub.peek<IntakePort>("intake");
    if (!intake?.openBriefed) throw notPorted("the order intake");
    return intake.openBriefed({ projectRef: r, text, clientRequestId: requestId, channel: "train", by: TRAIN_BY }, brief);
  }

  async closeOrder(r: ProjectRef, workstreamId: string, reason: string): Promise<void> {
    const intake = this.hub.peek<IntakePort>("intake");
    if (!intake?.close) throw notPorted("the order intake");
    await intake.close(r, workstreamId, reason, TRAIN_BY);
  }

  task(taskId: string): TaskView | undefined {
    try {
      const t = seams.task<Task>(this.hub.db.conn, taskId);
      if (!t || t.integrationOwner) return undefined;
      const waiting = t.kind === "review" && this.hub.peek<TasksPort>("tasks")?.queuedForUsage?.(t);
      const parked = waiting ? { parked: true } : {};
      if (t.kind === "review" && t.threadRef) {
        const thread = store(this.hub).threadGet(t.threadRef)?.thread;
        if (thread) return { ...taskView(t, thread.model), ...parked, effort: thread.effort };
      }
      let profile;
      if (t.profile !== undefined) {
        try {
          profile = profiles(this.hub).byName(t.profile);
        } catch {}
      }
      return { ...taskView(t, profile?.model), ...parked, effort: profile?.effort };
    } catch (error) {
      console.warn(`train: task ${taskId} not read: ${error}`);
      return undefined;
    }
  }

  /**
   * The write tasks of the project's open orders that are running, idle, done or failed, with their branches: every
   * one of a long-running order, not only the newest hundred of the project.
   */
  writers(r: ProjectRef): [string, string][] {
    let orders: string[];
    try {
      orders = seams.openWorkstreams(this.hub.db.conn, r, WRITERS_MAX);
    } catch (error) {
      console.warn(`train: open orders not read: ${error}`);
      return [];
    }
    const writers: [string, string][] = [];
    for (const workstreamId of orders) {
      try {
        for (const t of seams.tasks<Task>(this.hub.db.conn, { projectRef: r, workstreamId, limit: WRITERS_MAX })) {
          if (t.kind === "write" && !t.integrationOwner && ["running", "idle", "done", "failed"].includes(t.state) && t.branch !== undefined) writers.push([t.taskId, t.branch]);
        }
      } catch (error) {
        console.warn(`train: writers not read: ${error}`);
      }
    }
    return writers;
  }

  handoffBranch(projectRef: ProjectRef, repo: string, branch: string): boolean {
    for (const [taskId] of branch.matchAll(/T[1-9]\d*(?=-)/g)) {
      const task = seams.task<Task>(this.hub.db.conn, taskId);
      if (task?.integrationOwner && task.branch && writersBranch(taskId, task.branch, branch) &&
          (seams.sameRef(task.projectRef, projectRef) || this.repoProjects(repo).some(project => seams.sameRef(task.projectRef, project)))) return true;
    }
    return false;
  }

  prWriters(change: Change, after: number) {
    const { machineId, projectId } = change.projectRef;
    return this.hub.db.all<{ taskId: string; pr: string | null; prUrl: string | null; createdAt: string }>(
      `SELECT 'T' || n AS taskId, json_extract(data, '$.pr') AS pr, json_extract(data, '$.result.prUrl') AS prUrl, json_extract(data, '$.createdAt') AS createdAt
       FROM tasks WHERE machine_id = ?1 AND project_id = ?2 AND n > ?4
       AND state NOT IN ('failed', 'cancelled') AND json_extract(data, '$.kind') = 'write'
       AND json_extract(data, '$.integrationOwner') IS NULL
       AND (workstream_id = ?3 OR (
         EXISTS (SELECT 1 FROM json_each(tasks.data, '$.notDuplicateOf') WHERE value = ?5)
         AND EXISTS (SELECT 1 FROM workstreams w WHERE w.n = CAST(substr(tasks.workstream_id, 2) AS INTEGER)
           AND w.machine_id = ?1 AND w.project_id = ?2 AND w.state = 'open')))
       ORDER BY workstream_id = ?3 DESC, n DESC`,
      [machineId, projectId, change.workstreamId, after, `T${after}`]);
  }

  notStarted(taskId: string): { title: string; why: string } | undefined {
    const task = seams.task<Task>(this.hub.db.conn, taskId);
    if (task?.state === "queued") return { title: task.title, why: `It is queued: ${task.queuedReason ?? "it waits for a slot"}.` };
    if (task?.state === "running" && task.threadRef && executors(this.hub).waitsToStart(task.threadRef)) return { title: task.title, why: "Its computer hasn't started it yet." };
    return undefined;
  }

  /** The write tasks of the project's open orders that are queued, running or idle, each with its title and prompt. */
  tasksUnderWay(r: ProjectRef): WorkView[] {
    const out: WorkView[] = [];
    try {
      for (const workstreamId of seams.openWorkstreams(this.hub.db.conn, r, WRITERS_MAX)) {
        for (const t of seams.tasks<Task & Pick<WorkView, "notDuplicateOf">>(this.hub.db.conn, { projectRef: r, workstreamId, limit: WRITERS_MAX })) {
          if (t.kind === "write" && ["queued", "running", "idle"].includes(t.state)) {
            out.push({ taskId: t.taskId, workstreamId, text: `${t.title}\n${t.prompt}`, ...(t.pr !== undefined ? { pr: t.pr } : {}),
              ...(t.notDuplicateOf ? { notDuplicateOf: t.notDuplicateOf } : {}) });
          }
        }
      }
    } catch (error) {
      console.warn(`train: tasks under way not read: ${error}`);
    }
    return out;
  }

  private tasks(): TasksPort {
    const tasks = this.hub.peek<TasksPort>("tasks");
    if (!tasks) throw notPorted("Tasks");
    return tasks;
  }

  async messageTask(r: ProjectRef, by: string, taskId: string, text: string): Promise<void> {
    const task = await this.tasks().message({ projectRef: r, by }, taskId, text);
    if (task?.state === "failed" || task?.state === "cancelled" || task?.state === "done") {
      throw new Error(`The writer did not resume (${task.state}).`);
    }
  }

  waitingOn(taskId: string, except?: string): string | undefined {
    return this.hub.peek<TasksPort>("tasks")?.waitingOn(taskId, except);
  }

  async holdMessage(_r: ProjectRef, _by: string, taskId: string, text: string): Promise<void> {
    await this.tasks().holdMessage(taskId, text);
  }

  async cancelTask(r: ProjectRef, by: string, taskId: string, reason: string): Promise<void> {
    await this.tasks().cancel({ projectRef: r, by }, taskId, reason);
  }

  async spawnReview(spawn: ReviewSpawn): Promise<TaskView> {
    let reviewProfile = spawn.profile;
    const chips = spawn.chips ?? reviewChips(this.hub, spawn);
    const checker = spawn.screens && chips[0];
    if (checker) {
      reviewProfile = this.profileFor(pinned({ model: checker.model, reasoning: checker.effort ?? defaultEffortOf(checker.model), ...speedFlags(checker.speed) }, true));
    } else if (reviewProfile === undefined && spawn.model !== undefined) {
      const on = pinned({ model: spawn.model, reasoning: spawn.reasoning ?? defaultEffortOf(spawn.model), ...speedFlags(spawn.speed) }, true);
      if (spawn.reasoning && on.effort !== spawn.reasoning) throw new Error("This reviewer does not support the requested effort.");
      reviewProfile = this.profileFor(on);
    }
    const task = await this.tasks().spawn(
      { projectRef: spawn.projectRef, by: spawn.by, chips },
      {
        workstreamId: spawn.workstreamId,
        title: spawn.title,
        kind: "review",
        prompt: spawn.prompt,
        pr: spawn.pr,
        ...(reviewProfile !== undefined ? { reviewProfile } : {}),
        ...(spawn.onReviewCreated ? { onReviewCreated: spawn.onReviewCreated } : {}),
        ...(spawn.screens !== undefined ? { screens: spawn.screens, qa: true } : {}),
        ...(spawn.routine === true ? { routine: true } : {}),
      },
    );
    return this.task(task.taskId) ?? taskView(task);
  }

  async spawnWriter(spawn: WriterSpawn): Promise<TaskView> {
    const { projectRef, by, ...input } = spawn;
    return taskView(await this.tasks().spawn({ projectRef, by }, { ...input, kind: "write" }));
  }

  workstream(id: string): WorkstreamView | undefined {
    try {
      const row = this.hub.db.conn
        .query<{ data: string; client_request_id: string | null }, [number]>("SELECT data, client_request_id FROM workstreams WHERE n = ?")
        .get(workstreamNumber(id));
      if (!row) return undefined;
      const w = JSON.parse(row.data) as Workstream;
      return {
        workstreamId: w.workstreamId,
        projectRef: w.projectRef,
        hasBrief: w.brief != null,
        open: w.state === "open",
        stopped: w.state === "stopped",
        fromLabel: isLabelBrief(w.brief),
        fromFix: Boolean(row.client_request_id?.startsWith("train-fix:")),
        incident: w.brief?.incident !== undefined,
      };
    } catch (error) {
      console.warn(`train: workstream ${id} not read: ${error}`);
      return undefined;
    }
  }

  orderBusy(projectRef: ProjectRef, workstreamId: string): boolean {
    return busy(this.hub.db, projectRef, workstreamId, isoMs(this.hub.clock.now()));
  }

  appendEvent(r: ProjectRef, eventType: KnownHubEventType, summary: string, data: unknown): void {
    try {
      seams.emit(this.hub, r, eventType, summary, data);
    } catch (error) {
      console.warn(`train: event ${eventType} not appended: ${error}`);
    }
  }

  eventsHead(): number {
    return seams.events(this.hub).head();
  }

  async eventsWait(cursor: number, types: string[], timeoutSec: number, signal?: AbortSignal): Promise<{ events: EventView[]; cursor: number }> {
    try {
      const page = await seams.events(this.hub).wait({ cursor, types: types as never, timeoutSec }, signal ?? this.hub.shutdown.signal);
      return { events: page.events.map((e) => ({ seq: e.seq, eventType: e.type, data: e.data ?? null })), cursor: Math.max(page.cursor, cursor) };
    } catch (error) {
      console.warn(`train: events not read: ${error}`);
      await seams.sleep(1000, this.hub.shutdown.signal);
      return { events: [], cursor };
    }
  }

  whoMerges(r: ProjectRef): { merges: Merger; rules: RiskRules } {
    return { merges: mergesOf(this.hub.db.conn, r), rules: riskRulesOf(this.hub.db.conn, r) };
  }

  frozenCandidate(change: Change): boolean {
    const { machineId, projectId } = change.projectRef;
    const variable = this.hub.db.conn.query<{ value: string }, [string, string]>(
      "SELECT value FROM project_env WHERE machine_id = ? AND project_id = ? AND kind = 'plain' AND name = 'SPEED_FROZEN_CANDIDATE'",
    ).get(machineId, projectId);
    return frozenCandidate(variable?.value ?? process.env.FLEETD_FROZEN_CANDIDATE, change.repo, change.prNumber);
  }

  mergeMode(r: ProjectRef): MergeMode {
    return mergeModeOf(this.hub.db.conn, r);
  }

  offeredModels(_r?: ProjectRef, workstreamId?: string): AiModel[] {
    if (offlineBench(this.hub)?.privateGit) return [{ id: "gpt-6.3-astra", name: "Astra", company: "openai", efforts: ["medium"], defaultEffort: "medium" }];
    const all = offered(this.hub);
    if (workstreamId === undefined) return all;
    return all.filter((m) => orderRefusal(this.hub.db, m.id, workstreamId) === undefined);
  }

  reviewFallback({ projectRef, workstreamId }: Change) {
    const { db } = this.hub;
    const machine = projectRef.machineId;
    const picks = [runsOn(this.hub, projectRef, "agents").model, runsOn(this.hub, projectRef, "leads").model];
    const models = this.offeredModels(projectRef, workstreamId).filter(({ id }) => {
      const provider = providerOf(id);
      if (isConnectionModel(id)) {
        const on = launchConnection(this.hub, id, machine);
        return on !== undefined && !("message" in on) && usage(this.hub).gateFor(machine, localUsageKey(id)) === undefined;
      }
      if (provider ? orderRefusal(db, id, workstreamId, machine) : claudeRefusal(db, projectRef, workstreamId, machine)) return false;
      const account = provider ? taskKey(db, id, workstreamId, machine) : taskAccountKey(db, projectRef, workstreamId, machine);
      return usage(this.hub).gateFor(machine, account) === undefined;
    });
    return { picks, models };
  }

  assignedReviewers(change: Change): Slot[] | undefined {
    if (!change.taskId || !change.branch) return undefined;
    const row = this.hub.db.conn.query<{ reviewers: string; branch: string | null }, [number, string, string, string]>(
      `SELECT reviewers, json_extract(data, '$.branch') AS branch FROM tasks
       WHERE n = ? AND machine_id = ? AND project_id = ? AND workstream_id = ?
         AND reviewers IS NOT NULL AND json_extract(data, '$.kind') = 'write'`,
    ).get(Number(change.taskId.slice(1)), change.projectRef.machineId, change.projectRef.projectId, change.workstreamId);
    // When the branch lookup is unavailable the PR URL may be only a link in the writer's result.
    if (!row?.branch || !writersBranch(change.taskId, row.branch, change.branch)) return undefined;
    // Rows saved while reviewers carried their requesters keep them beside the list: only the list counts.
    const saved: Reviewer[] | { reviewers: Reviewer[] } = JSON.parse(row.reviewers);
    return roster(Array.isArray(saved) ? saved : saved.reviewers);
  }

  profileFor(on: RunsOn): string {
    return profileFor(this.hub.db.conn, on, isoMs(this.hub.clock.now()));
  }

  workstreamGoal(id: string): string | undefined {
    try {
      const goal = workstreamGet(this.hub.db.conn, id)?.brief?.goal;
      return typeof goal === "string" && goal.trim() !== "" ? goal.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  workstreamSteps(id: string): string[] {
    try {
      return visibleSteps(workstreamGet(this.hub.db.conn, id)?.brief);
    } catch {
      return [];
    }
  }

  proofSteps(id: string): UserStep[] | null {
    return proofSteps(this.hub, id);
  }

  /** The profile the bot's Agents pick runs on: a writer on another is riskier. */
  defaultProfile(r: ProjectRef): string | undefined {
    try {
      return pickProfile(this.hub, r, "agents");
    } catch {
      return undefined;
    }
  }

  moved(): string | undefined {
    return this.hub.peek<{ hold(): string | undefined }>("hub_move")?.hold();
  }

  projectArchived(r: ProjectRef): boolean {
    try {
      return archived(this.hub.db.conn, r);
    } catch (error) {
      console.debug(`train: project ${seams.refKey(r)} not read; taken as not archived: ${error}`);
      return false;
    }
  }

  projectRemoved(r: ProjectRef): boolean {
    try {
      return seams.project(this.hub.db.conn, r) === undefined;
    } catch (error) {
      console.debug(`train: project ${seams.refKey(r)} not read; taken as still there: ${error}`);
      return false;
    }
  }

  projectRoot(r: ProjectRef): string | undefined {
    return seams.project<{ workspaceRoot?: string }>(this.hub.db.conn, r)?.workspaceRoot;
  }

  githubRepos(r: ProjectRef): [string, ProjectRef][] {
    const target = offlineBench(this.hub)?.privateGit;
    if (target) return seams.sameRef(r, target.project) ? [[target.slug, target.project]] : [];
    try {
      return seams
        .reposOf(this.hub.db.conn, r)
        .flatMap((x) => {
          const repo = x.repoKey === undefined ? undefined : repoOfKey(x.repoKey);
          return repo ? [[repo, x.checkout]] : [];
        });
    } catch (error) {
      console.warn(`train: the repos of ${seams.refKey(r)} not read: ${error}`);
      return [];
    }
  }

  repoProjects(repo: string): ProjectRef[] {
    const target = offlineBench(this.hub)?.privateGit;
    if (target) return repo === target.slug ? [target.project] : [];
    try {
      const seen = new Set<string>();
      return seams
        .reposWithKey(this.hub.db.conn, repoKeyOf(repo))
        .map((x) => x.project)
        .filter((p) => {
          const k = seams.refKey(p);
          if (seen.has(k) || this.projectRoot(p) === undefined) return false;
          seen.add(k);
          return true;
        });
    } catch (error) {
      console.warn(`train: the projects of ${repo} not read: ${error}`);
      return [];
    }
  }

  landingsWatched(repo: string, base: string): boolean {
    if (offlineBench(this.hub)?.privateGit) return false;
    return this.hub.peek<WorkPort>("work")?.watches({ repoKey: repoKeyOf(repo), base }) ?? false;
  }

  /** The machine of a repo's checkout, by name, ready to be asked; throws why it can't be. */
  private checkoutMachine(checkout: ProjectRef): string {
    if (offlineBench(this.hub)) throw new Error("Offline Bench: the train cannot run node commands");
    const m = checkout.machineId;
    const name = seams.machine(this.hub.db.conn, m)?.name ?? m;
    if (seams.link(this.hub).linkId(m) === undefined) throw new Error(`${name}, where the repo's checkout is, is offline`);
    const roles = this.hub.peek<MachineRolesPort>("machine_roles");
    if (roles && !roles.agents(m)) throw new Error(`${name}, where the repo's checkout is, takes no agent work`);
    return name;
  }

  async commitDiff(checkout: ProjectRef, login: GitLogin, sha: string, from?: string): Promise<string> {
    const m = checkout.machineId;
    const name = this.checkoutMachine(checkout);
    if (!nodeLink(this.hub).can(m, CAP_COMMIT_DIFF)) throw new Error(`${name}, where the repo's checkout is, needs an update of fleetd to read it`);
    const token = await sealedFor(this.hub, m, login.projectRef, login.repo);
    const call = { op: "commit_diff" as const, projectId: checkout.projectId, sha, ...(from === undefined ? {} : { from }), ...(token === undefined ? {} : { token }) };
    const out = await executors(this.hub).call(m, "read", call, COMMIT_DIFF_TIMEOUT_MS);
    if (out.kind !== "commit_diff") throw new Error(`${name} sent no diff`);
    return out.diff;
  }

  async nodeRun(checkout: ProjectRef, cwd: string, argv: string[], timeoutSec: number, login?: GitLogin): Promise<NodeRun> {
    const m = checkout.machineId;
    this.checkoutMachine(checkout);
    const link = seams.link(this.hub);
    const token = login && (await sealedFor(this.hub, m, login.projectRef, login.repo));
    const out = (await link.commands.run(m, { cwd, argv, timeoutSec, ...(token === undefined ? {} : { token }) })) as { exitCode?: number | null; outputTail?: string };
    const run: NodeRun = { outputTail: out.outputTail ?? "" };
    if (typeof out.exitCode === "number") run.exitCode = out.exitCode;
    return run;
  }

  async wakeLead(r: ProjectRef, line: string, startIfAbsent?: "review", workstreamId?: string, notice?: string | ReviewLimitNotice): Promise<void> {
    const reviewLimit = typeof notice === "object" ? notice : undefined;
    // Labelled PRs open already briefed, so neither an intent nor the draft-order sweep starts their lead.
    if (startIfAbsent === "review") {
      const lead = await leads(this.hub).autoStart(r, line, workstreamId ? { kind: "background", continuations: [workstreamId] } : undefined);
      if (lead.kind === "started") return reviewLimit?.accepted();
      if (lead.kind === "held") throw lead.error;
    }
    if (reviewLimit) {
      const { fold } = reviewLimit;
      if (!leads(this.hub).wakes.onItsWay(r, trigger => trigger.kind === "line" && trigger.fold === fold)) {
        leadWakes(this.hub).trigger(r, { kind: "line", line: "train", text: line, workstreamId, fold, reviewLimit });
      }
    } else if (typeof notice === "string") {
      const mainRed = notice;
      const area = leads(this.hub);
      if (area.records.leadGet(r) && !area.wakes.onItsWay(r, (trigger) => trigger.kind === "line" && trigger.mainRed === mainRed)) {
        leadWakes(this.hub).trigger(r, { kind: "line", line: "train", text: line, mainRed, fold: `main-red:${mainRed}` });
      }
    } else leadWakes(this.hub).trigger(r, trainLine(line, workstreamId));
  }

  leadNoteAfter(r: ProjectRef, prNumber: number, prUrl: string, sinceMs: number): number | undefined {
    try {
      const rows = this.hub.db.conn
        .query<{ created_ms: number; data: string }, [string, string, number]>(
          `SELECT created_ms, data FROM chat_messages
             WHERE machine_id = ?1 AND project_id = ?2 AND held = 0 AND created_ms > ?3
               AND json_extract(data, '$.author') = 'lead'
             ORDER BY created_ms DESC LIMIT 200`,
        )
        .all(r.machineId, r.projectId, sinceMs);
      for (const row of rows) {
        const msg = JSON.parse(row.data) as { text?: unknown; state?: unknown };
        if (msg.state === "streaming" || typeof msg.text !== "string") continue;
        if (mentionsPr(msg.text, prNumber, prUrl)) return row.created_ms;
      }
      return undefined;
    } catch (error) {
      console.warn(`train: lead chat notes for ${seams.refKey(r)} not read: ${error}`);
      return undefined;
    }
  }

  readyToMerge(change: Change, title: string, checked: boolean): boolean {
    try {
      chat(this.hub).add(change.projectRef, { author: "lead", text: readyText(change.repo, change.prNumber, title, checked), source: readySource(change) });
      return true;
    } catch (error) {
      console.warn(`train: ${change.changeId}'s person was not told in the chat that it is ready:`, error);
      return false;
    }
  }

  mergeOver(r: ProjectRef, prNumber: number, prUrl: string): void {
    try {
      chat(this.hub).mergeOver(r, prNumber, prUrl);
    } catch (error) {
      console.warn(`train: the chat's questions about ${prUrl} were not closed:`, error);
    }
  }

  tellPerson(r: ProjectRef, text: string): void {
    try {
      chat(this.hub).activity(r, { kind: "train", label: text });
    } catch (error) {
      console.warn("train: an activity line for the person was not posted:", error);
    }
  }
}
