// The change tool keeps pull_request as its wire op. Only the authenticated session chooses a writer,
// order and checkout. The train's host reads both kinds of change by number, even after a setting flips.
import type { Change, ProjectRef, Task } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { peopleFinding } from "fleetd/hub/reviews/findings";
import { type PersonFinding, readPeople } from "fleetd/hub/reviews/people_rules";
import { type ChangeInput, draftMutation, edits, failedJob, handle, handedIn, invalid, tailOf, targetForChange } from "fleetd/hub/tasks/change";
import { agentRepo } from "fleetd/shared/git_agent";
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, hostOf, isOwn, prUrl } from "fleetd/shared/git_host";
import type { Caller, Service, Tx } from "../area.ts";
import { forRepo, GithubError } from "../github/index.ts";
import { changed } from "../github/told.ts";
import { supported } from "../github/unsupported.ts";
import { hostClient, onGithub } from "../hosts/index.ts";
import { requireOrderAccount } from "../leads/requester.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { repos } from "../projects/store.ts";
import { executors } from "../tasks/executor/index.ts";
import { taskRow } from "../tasks/calls/ask.ts";
import { withdrawByWriter, withChange } from "./actions.ts";
import { anyAfter } from "./any_host.ts";
import type { TrainDeps } from "./changes.ts";
import { caller as githubCaller } from "./github.ts";
import { ready } from "./hand_in.ts";
import type { Pull } from "./host.ts";
import { take } from "./lease.ts";
import { scheduleStep } from "./merge.ts";
import { emit } from "./note.ts";
import * as own from "./own.ts";
import * as records from "./records.ts";
import { schedulePass } from "./reviews.ts";
import { defaultThreads, listThreads, prComment } from "./threads.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const denied = () => new ToolError("forbidden", "Use your own change in your current order.");

async function session(tx: Tx, caller: LeadCaller) {
  const task = caller.agent.kind === "task" && await taskRow(tx, caller.agent.taskId);
  if (!task || !task.threadRef || task.threadRef.threadId !== caller.threadId || task.state !== "running" || !same(task.projectRef, caller.projectRef)) throw denied();
  const order = await workstreamGet(tx, task.workstreamId);
  if (!order || order.state !== "open" || !same(order.projectRef, task.projectRef)) throw denied();
  await requireOrderAccount(tx, order);
  return { task, thread: task.threadRef, list: await repos.of(tx, caller.projectRef) };
}

async function assigned(tx: Tx, task: Task, owner?: Change) {
  if (!owner || !same(task.projectRef, owner.projectRef) || task.workstreamId !== owner.workstreamId || task.taskId !== await records.currentWriter(tx, owner)) throw denied();
}

export async function agentChange(deps: TrainDeps, service: Service, team: string, caller: LeadCaller, input: ChangeInput) {
  try {
    return await run(deps, service, team, caller, input);
  } catch (error) {
    if (error instanceof GithubError && error.status === 404)
      throw new ToolError("not_found", "GitHub couldn't find the pull request or branch.", "Check the pull request number, branch name and repository access.");
    if (error instanceof GithubError && error.status === 422)
      throw new ToolError("invalid", "GitHub refused the pull request changes.", "Check the base branch, pushed commits and pull request fields.");
    throw error;
  }
}

async function run(deps: TrainDeps, service: Service, team: string, caller: LeadCaller, input: ChangeInput) {
  const { db, clock } = service;
  const { task, thread, list } = await db.transaction(team, tx => session(tx, caller));
  const target = targetForChange(task, list, input);
  const repo = target.repo.toLowerCase();
  const args = [service, team, repo] as const;
  const { github } = deps;
  const { action } = input;
  const authorize = async (tx: Tx) => {
    const now = await session(tx, caller);
    if (task.workstreamId !== now.task.workstreamId || task.kind !== now.task.kind || task.branch !== now.task.branch ||
        agentRepo(now.list, now.task)?.toLowerCase() !== repo) throw denied();
  };
  if (target.branch !== undefined) {
    const { branch, title, body } = target;
    const base = input.base ?? await anyAfter().defaultBranch(...args);
    const lease = await db.transaction(team, tx => take(tx, service, team, `hand-in:${repo}:${branch}`));
    if (!lease) throw new ToolError("failed", "This branch is already being handed in. Try again shortly.");
    lease.start();
    // A direct change has no PR for the node's backup loop to detect. Pause and drain it before
    // publishing the record. The node only backs up the assigned branch, never a stack branch.
    let paused = false;
    const backups = (pause: boolean) => executors(service).call(team, thread.machineId, "read", {
      op: "changes", sessionId: thread.threadId, ...(pause ? { pushed: true } : { resumeAutoPush: branch }),
    }, 60_000);
    const beforeDirect = async (tip: string) => {
      if (branch !== task.branch) return;
      paused = true;
      const out = await backups(true);
      if (out.kind !== "changes" || out.pushed?.branch !== branch || out.pushed.head !== tip)
        throw new ToolError("invalid", "I couldn't match this branch to your pushed worktree.", "Push your checked commit and retry.");
    };
    try {
      const change = await ready(deps, service, team, task.projectRef, { repo, branch, title, body, base, draft: input.draft, taskId: task.taskId }, { authorize, beforeDirect });
      return handedIn(change, input.draft);
    } catch (error) {
      // A lost enqueue reply can still leave a submitted change. Only resume a never-submitted branch.
      if (paused && await db.transaction(team, async tx => !(await own.from(tx, repo, branch)).length))
        await backups(false).catch(() => {});
      throw error;
    } finally {
      await lease.release();
    }
  }

  const number = await db.transaction(team, tx => own.canonical(tx, repo, target.number));
  const url = prUrl(repo, number);
  const threads = deps.threads ?? defaultThreads();
  if (action === "view" || action === "log") {
    const pull = await github.pull(...args, number);
    const linked = isOwn(number) && await db.transaction(team, tx => own.get(tx, repo, number));
    // CI on a writer’s branch is not CI on the commit the train made.
    const sha = linked ? linked.landedSha ?? linked.landing?.sha : pull.head.sha;
    const { runs, statuses } = sha ? await github.checks(...args, sha, pull.base.ref) : { runs: [], statuses: [] };
    if (action === "log") {
      const job = failedJob(runs, input.job);
      let log: string | undefined;
      if (job.job_id || hostOf(repo).id !== "gitcafe") {
        try {
          log = supported(await github.jobLog(...args, job.id, job.job_id), "read this check's log");
        } catch {
          // A check may have no Actions job, or its log may have expired or exceeded the read limit.
        }
      }
      const tail = log && tailOf(log);
      return { url: job.html_url || url, ...(tail ? { tail } : { message: "No log is available for this check." }) };
    }
    const checks = runs.map(c => ({ job: handle(c), name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url }));
    const result = { url, title: pull.title, state: pull.merged ? "merged" : pull.state, draft: pull.draft, base: pull.base, head: pull.head, checks, statuses };
    if (task.kind === "review") return result;
    if (!onGithub(repo)) return { ...result, reviews: (await (await hostClient(...args)).people(repo, [number])).get(number) };
    const reviews = (await db.transaction(team, tx => records.latestFor(tx, repo, number)))?.reviews;
    // Review summaries have no thread, and the train doesn't poll queued drafts.
    const read = await github.people(...args, [number]);
    const findings: Map<number, PersonFinding[]> = read instanceof Map ? read : readPeople(read, [number]);
    const people = findings.get(number)?.filter(f => f.kind === "changes").map(peopleFinding) ?? [];
    const discussion = await listThreads(threads, ...args, number);
    if (linked && linked.hostPr) discussion.push(...await listThreads(threads, ...args, linked.hostPr));
    const view = { ...result, reviews, people, threads: discussion, reviewDecision: await github.reviewDecision(...args, number) };
    if (view.reviewDecision === "CHANGES_REQUESTED" && !people.length && !discussion.some(t => t.path && !t.resolved)) {
      return { ...view, message: `A review asking for changes is older than the last 100 reviews and can be read at ${url}.` };
    }
    return view;
  }

  return withChange(service, team, { repo, number }, (_, change, tx) => assigned(tx, task, change), async actionTarget => {
    const pull = await github.pull(...args, number);
    if (pull.state !== "open" || pull.merged || pull.head.ref !== actionTarget.change?.branch) throw denied();
    await db.transaction(team, async tx => {
      await authorize(tx);
      await assigned(tx, task, await records.openFor(tx, repo, number));
    });
    const agent: Caller = { keyId: task.taskId, name: task.title, prefix: "", createdAt: task.createdAt, grants: [{ role: "operate", machines: [task.projectRef.machineId] }] };
    const call = { service, team, clock, caller: agent };
    if (action === "withdraw") {
      await withdrawByWriter(deps, call, actionTarget, { taskId: task.taskId, title: task.title });
      return { url, withdrawn: true };
    }
    if (action === "comment") {
      if (!input.body?.trim()) throw invalid("Give the comment in body.");
      if (onGithub(repo)) {
        await prComment(threads, call, { repo, number, text: input.body, replyTo: input.replyTo }, undefined, task.taskId);
      } else {
        const host = await hostClient(...args);
        if (!input.replyTo) await host.postReviewComment(repo, number, input.body);
        else {
          const findings = (await host.people(repo, [number])).get(number);
          if (!host.replyToReview || !findings?.some(f => (f.threadId ?? f.replyTo?.toString()) === input.replyTo)) throw invalid("Choose a thread from view.");
          await host.replyToReview(repo, number, input.replyTo, input.body);
        }
      }
      return { url, commented: true };
    }
    if (action !== "edit") throw denied();
    const fields = edits(input, pull.body);
    if (input.base === pull.head.ref) throw invalid("Choose a different base branch.");
    if (isOwn(number) && input.base && input.base !== pull.base.ref) {
      // The public head may already be a squash. Check the writer's actual tip, just as at hand-in.
      const tip = await github.branchSha(...args, pull.head.ref);
      const onto = await github.branchSha(...args, input.base);
      if (await github.contains(...args, tip, onto)) throw new ToolError("invalid", `${pull.head.ref} adds nothing to ${input.base}.`);
    }
    if (!isOwn(number)) await editPull(service, team, repo, pull, fields);
    await db.transaction(team, async tx => {
      const change = await records.openFor(tx, repo, number);
      await assigned(tx, task, change);
      if (isOwn(number)) await own.edit(tx, repo, number, input);
      else await changed(tx, repo, number, clock.now());
      await emit(tx, clock, task.projectRef, "change.edited", `${changeLabel(number)} edited`, { repo, prNumber: number });
      if (change?.state === "reviewing") await schedulePass(tx, change, clock.now(), 0);
      await scheduleStep(tx, repo, clock.now());
    });
    return { url, edited: fields.map(([field]) => field) };
  });
}

// GitHub changes draft status through GraphQL only.
async function editPull(service: Service, team: string, repo: string, pull: Pull, fields: [string, string][]) {
  if (!onGithub(repo)) return (await hostClient(service, team, repo)).editPull(repo, pull.number, fields);
  await githubCaller(forRepo)(service, team, repo, async (g, auth) => {
    const { draft, ...body } = Object.fromEntries(fields);
    if (Object.keys(body).length) await g.rest("PATCH", `/repos/${repo}/pulls/${pull.number}`, { auth, body });
    if (draft !== undefined && draft !== String(pull.draft)) {
      await g.graphql(draftMutation(draft === "true"), { id: pull.node_id }, auth);
    }
  });
}
