// How a change with no pull request joins the train: its writer pushed the branch and says it is ready. The change gets
// its row (./own.ts), or the branch's open one its new words, and goes on the train by its address as a pull request does
// (./changes.ts `enqueue`). A server that dies between the two leaves an open row, which the train's look at the
// repo's open changes finds (./ready.ts).
import type { Change, ProjectRef } from "fleetd/contracts";
import { writersBranch } from "fleetd/hub/tasks/pr";
import { ToolError } from "fleetd/shared/errors";
import { hostOf, isOwn, prUrl } from "fleetd/shared/git_host";
import type { Service, Tx } from "../area.ts";
import { GithubError } from "../github/index.ts";
import { enqueue, type TrainDeps } from "./changes.ts";
import { howLands } from "./how_lands.ts";
import { currentWriter, latestFor } from "./records.ts";
import * as own from "./own.ts";

type WriterChecks = {
  authorize(tx: Tx): Promise<void>;
  beforeDirect(tip: string): Promise<void>;
};
export type HandIn = { repo: string; branch: string; base: string; title: string; body: string; taskId: string; draft?: boolean };

export async function handIn(deps: TrainDeps, service: Service, team: string, projectRef: ProjectRef, given: HandIn): Promise<Change> {
  return submit(deps, service, team, projectRef, given, true);
}

/** The agent's ready call. Existing and withdrawn changes keep their number across a settings change. */
export async function ready(deps: TrainDeps, service: Service, team: string, projectRef: ProjectRef, given: HandIn, checks?: WriterChecks): Promise<Change> {
  return submit(deps, service, team, projectRef, given, false, checks);
}

async function submit(deps: TrainDeps, service: Service, team: string, projectRef: ProjectRef, given: HandIn, direct: boolean, checks?: WriterChecks): Promise<Change> {
  const { db, clock } = service;
  const { branch, base, taskId, draft = false } = given;
  const repo = given.repo.toLowerCase();
  const writer = await db.transaction(team, async (tx) => {
    const task = await deps.host.task(tx, taskId);
    if (task?.kind !== "write" || task.projectRef.machineId !== projectRef.machineId || task.projectRef.projectId !== projectRef.projectId) {
      throw new ToolError("forbidden", "Only this bot's writer can hand in its branch.");
    }
    if ((direct && hostOf(repo).id !== "github") || !(await deps.host.githubRepos(tx, projectRef)).includes(repo)) {
      throw new ToolError("invalid", `${repo} is not a ${direct ? "GitHub " : ""}repo of this bot.`);
    }
    return task;
  });
  if (/^fleetd\/(land|scratch)\//.test(branch)) throw new ToolError("invalid", "That branch is reserved for the merge train.");
  if (writer.branch === undefined || branch === base || !writersBranch(taskId, writer.branch, branch)) {
    throw new ToolError("invalid", `${branch} isn't one of this agent's branches${writer.branch === undefined ? "" : `: its own is ${writer.branch}`}.`, "Push your work to your own branch, or to that name with a dash and a word after it.");
  }
  const at = (name: string) =>
    deps.github.branchSha(service, team, repo, name).catch((error: unknown) => {
      if (error instanceof GithubError && error.status === 404) throw new ToolError("invalid", `${repo} has no branch ${name}.`, name === branch ? "Push it first." : "Name the branch it is to land on.");
      throw error;
    });
  const tip = await at(branch);
  const queue = (number: number) => enqueue(deps, service, team, projectRef, { taskId, prUrl: prUrl(repo, number), fromWriter: true }, true);
  const ours = await db.transaction(team, async tx => (await own.from(tx, repo, branch)).find(c => !c.landedSha));
  if (ours?.tried.length && ours.base !== base) {
    // As for edit, reconcile any outstanding write against the old base before changing it.
    const pull = await deps.github.pull(service, team, repo, ours.number);
    if (pull.merged) throw new ToolError("invalid", "This change has already landed.");
  }
  if (!direct) {
    if (!ours) {
      // A PR opened directly (including by an older agent) still counts, whichever way the repo lands now.
      const pulls = await deps.github.pullsFrom(service, team, repo, branch);
      const matching = pulls.filter(p => !isOwn(p.number) && p.head.ref === branch);
      const prior = matching.find(p => p.state === "open") ?? matching[0];
      const previous = await db.transaction(team, async tx => {
        await checks?.authorize(tx);
        const previous = prior && await latestFor(tx, repo, prior.number);
        if (previous && previous.state !== "merged" && (previous.workstreamId !== writer.workstreamId || await currentWriter(tx, previous) !== taskId)) throw notYours();
        return previous;
      });
      if (prior && (prior.state === "open" || (previous && previous.state !== "merged" && !prior.merged && !prior.merged_at))) {
        if (prior.head.repo ? prior.head.repo.full_name.toLowerCase() !== repo : hostOf(repo).id !== "origin") throw notYours();
        if (prior.base.ref !== base || prior.draft !== draft) throw new ToolError("invalid", "Use the existing change’s base and draft status, or edit it.");
        if (prior.state !== "open") await deps.github.reopen(service, team, repo, prior.number, "Handed in again by its writer.");
        return queue(prior.number);
      }
    }
  }
  const checkBase = async () => {
    const onto = await at(base);
    if (await deps.github.contains(service, team, repo, tip, onto)) throw new ToolError("invalid", `${branch} adds nothing to ${base}.`, "Commit your work, push it, then hand it in.");
  };
  if (!direct && !ours && await db.transaction(team, tx => howLands(tx, repo)) !== "fleetd") {
    const number = await deps.github.openPull(service, team, repo, branch, base, given.title, given.body, draft).catch(async (error: unknown) => {
      // Diagnose only a refused PR. A failed comparison must not hide GitHub's original refusal.
      if (error instanceof GithubError && (error.status === 404 || error.status === 422)) {
        await checkBase().catch((cause: unknown) => { if (cause instanceof ToolError) throw cause; });
      }
      throw error;
    });
    return queue(number);
  }
  await checkBase();
  await checks?.beforeDirect(tip);
  const { change } = await db.transaction(team, async tx => {
    await checks?.authorize(tx);
    const existing = (await own.from(tx, repo, branch)).find(c => !c.landedSha);
    const owner = existing && await latestFor(tx, repo, existing.number);
    if (owner && (await currentWriter(tx, owner) !== taskId || owner.workstreamId !== writer.workstreamId || owner.state === "merging")) throw notYours();
    return own.handIn(tx, { repo, branch, base, title: given.title, body: given.body, taskId, draft }, clock.now());
  });
  return queue(change.number);
}

const notYours = () => new ToolError("forbidden", "That change belongs to another writer or order.");
