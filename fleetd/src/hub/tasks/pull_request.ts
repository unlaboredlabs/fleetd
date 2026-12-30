// The task supplies PR text and a target. Its order, repo, writer and app connection come from the hub.
import type { Change, ProjectRepo, Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { agentRepo } from "../../shared/git_agent.ts";
import { hostOf, isOwn, prUrl, repoOfKey } from "../../shared/git_host.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { requireOrderAccount } from "../leads/order_account.ts";
import { replyId } from "../reviews/people_rules.ts";
import { GhError } from "../train/github.ts";
import { type HostApi, supported } from "../train/host_api.ts";
import { trainArea } from "../train/index.ts";
import { sameRef } from "../train/seams.ts";
import { Locks } from "../train/mutex.ts";
import type { EnqueueCall } from "../train/service.ts";
import { type ChangeInput as Input, edits, failedJob, handle, handedIn, invalid, noDirectLanding, tailOf, targetForChange } from "./change.ts";
import type { Tasks } from "./index.ts";
import { taskHost } from "./ports.ts";

type PrHost = Pick<HostApi, "branchTip" | "pullsFor" | "openPullFor" | "defaultBranch" | "openPull" | "pull" | "editPull" |
  "people" | "replyToReview" | "postReviewComment" | "checkRuns" | "jobLog" | "statuses" | "reviewDecision"> & Partial<Pick<HostApi, "close" | "reopen">>;

type Ports = {
  host(repo: string): PrHost;
  pushed(): Promise<{ branch: string; head: string } | undefined>;
  resumeAutoPush(branch: string): Promise<void>;
  assigned(repo: string, n: number): Pick<Change, "projectRef" | "workstreamId" | "taskId"> | undefined;
  latest(repo: string, n: number): Change | undefined;
  enqueue(input: EnqueueCall): Promise<Change>;
  kick(repo: string): void;
  locks: Locks;
  // Recheck the live assignment after slow reads, before an app write.
  authorize(repo: string): void;
};

const denied = (why: string, fix: string) => new ToolError("forbidden", why, fix);
const pushFirst = () => denied("I couldn't match this branch to your pushed worktree.", "Check out your assigned branch or its numbered stack branch, push HEAD to that branch and retry.");
const inBot = (repos: ProjectRepo[], repo: string) => repos.some(r => r.repoKey && repoOfKey(r.repoKey)?.toLowerCase() === repo.toLowerCase());

export async function pullRequest(tasks: Tasks, caller: LeadCaller, id: string, input: Input) {
  const { hub } = tasks;
  const task = tasks.get(id);
  const r = caller.projectRef;
  if (!task?.threadRef || task.threadRef.threadId !== caller.threadId || task.projectRef.machineId !== r.machineId || task.projectRef.projectId !== r.projectId)
    throw denied("This call must come from the agent's own session.", "Use the tools of your current order.");
  const order = requireOrderAccount(hub, r, task.workstreamId);
  const current = () => {
    const now = tasks.get(id);
    if (!now || now.state !== "running" || now.threadRef?.threadId !== caller.threadId || now.workstreamId !== order.workstreamId ||
        now.repoId !== task.repoId || now.branch !== task.branch || now.kind !== task.kind || tasks.closedOrder(now))
      throw denied("This agent or its order is no longer active.", "Ask your lead to continue the work.");
    return tasks.reposOf(r);
  };
  const repos = current();
  const train = trainArea(hub).train;
  const thread = task.threadRef;
  return agentPullRequest(task, repos, order.startedBy?.name, input, {
    host: repo => taskHost(train, repo),
    locks: hub.area("pull_request_locks", () => new Locks()),
    pushed: async () => (await tasks.ports.changes(thread, true))?.pushed,
    resumeAutoPush: async branch => { await tasks.ports.changes(thread, false, branch); },
    authorize(repo) {
      requireOrderAccount(hub, r, task.workstreamId);
      const now = current();
      if (!inBot(now, repo) || agentRepo(now, task) !== agentRepo(repos, task))
        throw denied("The bot's repos changed.", "Ask your lead to check the repo and restart this task.");
    },
    assigned: (repo, n) => train.records.openFor(repo.toLowerCase(), n),
    latest: (repo, n) => train.records.latestFor(repo.toLowerCase(), n),
    enqueue: call => train.enqueueTaskPr(r, call),
    kick: repo => train.kick(repo.toLowerCase()),
  });
}

function hostError(error: unknown, name: string, url?: string): ToolError {
  if (error instanceof ToolError) return error;
  const status = error instanceof GhError ? error.answer?.status ?? ("status" in error ? error.status : undefined) : undefined;
  if (status === 404) return new ToolError("not_found", `${name} couldn't find that PR or branch.`, "Check the PR URL and that the branch was pushed.");
  if (status === 401 || status === 403 || (error instanceof GhError && ["auth", "missing"].includes(error.kind)))
    return denied(`fleetd can't access this repo on ${name}.`, "Ask your lead to check the app connection and its permissions for this repo.");
  return new ToolError("failed", `${name} couldn't complete the request.`, url ? `Check ${url} before trying again.` : "Check the branch and base, then retry.");
}

const byline = (starter?: string) => starter
  ? `Opened by fleetd for ${starter.replace(/\s+/g, " ").trim().replace(/[\\`*_<>[\]]/g, "\\$&")}.`
  : "Opened by fleetd.";

async function open(task: Task, repo: string, starter: string | undefined, input: Input, ports: Ports) {
  const { branch, title, body } = input;
  if (!branch || !title?.trim() || !body?.trim() || input.url) throw invalid("Give branch, title and body. Leave out url.");
  if (!task.branch || !(branch === task.branch || (branch.startsWith(task.branch + "-") && /^[1-9]\d*$/.test(branch.slice(task.branch.length + 1))))) throw pushFirst();
  // All parts share a checkout and pause the assigned branch.
  const assigned = task.branch;
  return ports.locks.of(repo + ":" + assigned).run(async () => {
    const host = ports.host(repo);
    const draft = input.draft ?? false;
    let pushed: Awaited<ReturnType<Ports["pushed"]>>;
    let base: string, number: number | undefined;
    try {
      pushed = await ports.pushed();
      if (!pushed || pushed.branch !== branch || await host.branchTip(repo, branch) !== pushed.head) throw pushFirst();
      base = input.base ?? await host.defaultBranch(repo);
      if (input.action === "ready") {
        const pulls = await host.pullsFor(repo, branch, "all");
        const prior = pulls.find(p => p.state === "open") ?? pulls[0];
        const owner = prior && ports.latest(repo, prior.number);
        if (prior?.state === "open") number = prior.number;
        else if (prior && !prior.merged && !prior.merged_at && owner && owner.state !== "merged") {
          if (!sameRef(owner.projectRef, task.projectRef) || owner.workstreamId !== task.workstreamId || owner.taskId !== task.taskId)
            throw denied("This PR is assigned to another writer.", "Use your own branch.");
          if (!host.reopen || prior.head.ref !== branch || prior.base.ref !== base || prior.draft !== draft ||
              (prior.head.repo ? prior.head.repo.full_name.toLowerCase() !== repo.toLowerCase() : hostOf(repo).id !== "origin"))
            throw invalid("Use the existing PR’s branch, base and draft status.");
          ports.authorize(repo);
          await host.reopen(repo, prior.number, "Handed in again by its writer.");
          number = prior.number;
        }
      } else number = await host.openPullFor(repo, branch);
      if (number === undefined) {
        ports.authorize(repo);
        number = await host.openPull(repo, branch, base, title, `${byline(starter)}\n\n${body}`, draft);
      }
    } finally {
      // Only a confirmed PR on the assigned branch makes a recheck unnecessary.
      if ((number === undefined || branch !== assigned) && (await host.pullsFor(repo, assigned, "all").catch(() => undefined))?.length === 0)
        await ports.resumeAutoPush(assigned);
    }
    const url = prUrl(repo, number);
    const pull = await host.pull(repo, number);
    // Origin refs contain only a branch and SHA. GitCafe also identifies the source repo, which can be a fork.
    const source = pull.head.repo?.full_name;
    if (pull.number !== number || pull.head.ref !== branch || pull.head.sha !== pushed.head ||
        (source ? source.toLowerCase() !== repo.toLowerCase() : hostOf(repo).id !== "origin")) throw pushFirst();
    if (pull.base.ref !== base || pull.draft !== draft) {
      throw denied(`${url} is ${pull.draft ? "draft" : "ready"} against ${pull.base.ref}.`,
        "Check the PR, then retry with the matching base and draft or ask your lead to correct it.");
    }
    ports.authorize(repo);
    try {
      const change = await ports.enqueue({
        prUrl: url, taskId: task.taskId, workstreamId: task.workstreamId,
        authorizeExisting(existing) {
          if (existing.workstreamId !== task.workstreamId || existing.taskId !== task.taskId)
            throw denied("This PR is already assigned to another agent or order.", "Ask your lead about the existing PR.");
        },
      });
      // These hosts do not send a webhook for the app's own actions.
      ports.kick(repo);
      return input.action === "open" ? { url, number, state: change.state } : handedIn({ ...change, prNumber: number, prUrl: url }, draft);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError("failed", `The PR is open at ${url}, but I couldn't confirm it is on the train.`, "Retry open with the same branch. If it still fails, give your lead the PR URL.");
    }
  });
}

export async function agentPullRequest(task: Task, repos: ProjectRepo[], starter: string | undefined, input: Input, ports: Ports): Promise<Record<string, unknown>> {
  const target = targetForChange(task, repos, input);
  const { repo } = target;
  const url = "url" in target ? target.url : undefined;
  const { action } = input;
  const name = hostOf(repo).name;
  try {
    if (target.branch !== undefined) return await open(task, repo, starter, input, ports);
    const n = target.number;
    if (n && isOwn(n)) throw noDirectLanding();
    if (!n || !url) throw invalid("Give a pull request in this workspace.");
    const authorizeWrite = () => {
      ports.authorize(repo);
      const owner = ports.assigned(repo, n);
      if (repo.toLowerCase() !== agentRepo(repos, task)?.toLowerCase() || !owner || !sameRef(owner.projectRef, task.projectRef) ||
          owner.workstreamId !== task.workstreamId || owner.taskId !== task.taskId)
        throw denied("This PR isn't assigned to you in this order.", "Use your own PR URL or ask your lead to check its train assignment.");
    };
    if (action === "edit" || action === "comment" || action === "withdraw") authorizeWrite();
    const host = ports.host(repo);
    const pull = await host.pull(repo, n);
    if (pull.number !== n) throw new ToolError("failed", `${name} returned a different PR.`, "Check the PR URL and retry.");
    if (action === "withdraw") {
      if (!host.close || pull.state !== "open" || pull.merged) throw invalid("Choose an open change.");
      authorizeWrite();
      await host.close(repo, n, "Withdrawn by its writer.");
      ports.kick(repo);
      return { url, withdrawn: true };
    }
    if (action === "edit") {
      const fields = edits(input, pull.body);
      authorizeWrite();
      await host.editPull(repo, n, fields);
      ports.kick(repo);
      return { url, edited: fields.map(([field]) => field) };
    }
    if (action === "comment") {
      if (!input.body?.trim()) throw invalid("Give the comment in body.");
      if (input.replyTo !== undefined) {
        const findings = (await host.people(repo, [n])).get(n);
        if (!host.replyToReview || !findings?.some(f => replyId(f) === input.replyTo))
          throw denied("I couldn't find that open thread on this PR.", "Use view to get its reply id or leave out replyTo for a PR comment.");
        authorizeWrite();
        await host.replyToReview(repo, n, input.replyTo, input.body);
      } else {
        authorizeWrite();
        await host.postReviewComment(repo, n, input.body);
      }
      return { url, commented: true };
    }
    const checks = await host.checkRuns(repo, pull.head.sha, pull.base.ref);
    if (action === "log") {
      const job = failedJob(checks, input.job);
      const link = job.html_url || url;
      const missing = { url: link, message: `${name} didn't provide a log for this check. See ${link}.` };
      if (!job.job_id && hostOf(repo).id === "gitcafe") return missing;
      try {
        const log = supported(await host.jobLog(repo, job.job_id ?? job.id), "show the log of a check");
        const tail = tailOf(log);
        if (tail) return { url: link, tail };
      } catch (error) {
        if (!(error instanceof GhError)) throw error;
      }
      return missing;
    }
    if (action !== "view") throw invalid("Choose open, edit, comment, view or log.");
    const decision = await host.reviewDecision(repo, n);
    // Independent reviewers judge the diff without reading PR comments.
    const reviews = task.kind === "review" ? undefined : (await host.people(repo, [n])).get(n);
    const statuses = await host.statuses(repo, pull.head.sha);
    return {
      url, title: pull.title, state: pull.merged ? "merged" : pull.state, draft: pull.draft, base: pull.base, head: pull.head,
      reviewDecision: typeof decision === "object" ? `${name} can't confirm approval. See ${url}.` : decision,
      ...(task.kind !== "review" && { reviews: reviews?.map(f => ({ ...f, replyTo: replyId(f) })) ?? `${name} didn't return reviews. See ${url}.` }),
      checks: checks.map(c => ({ job: handle(c), name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url })), statuses,
    };
  } catch (error) {
    throw hostError(error, name, url);
  }
}
