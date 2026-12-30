// How a change with no pull request joins the train: its writer pushed the branch and says it is ready. The change gets
// its row (./own.ts), or the branch's open one its new words, and goes on the train by its address as a pull request does
// (./changes.ts `enqueue`). A server that dies between the two leaves an open row, which the train's look at the
// repo's open changes finds (./ready.ts).
import type { Change, ProjectRef } from "fleetd/contracts";
import { writersBranch } from "fleetd/hub/tasks/pr";
import { ToolError } from "fleetd/shared/errors";
import { hostOf, prUrl } from "fleetd/shared/git_host";
import type { Service } from "../area.ts";
import { GithubError } from "../github/index.ts";
import { enqueue, type TrainDeps } from "./changes.ts";
import * as own from "./own.ts";

export type HandIn = { repo: string; branch: string; base: string; title: string; body: string; taskId: string; draft?: boolean };

export async function handIn(deps: TrainDeps, service: Service, team: string, projectRef: ProjectRef, given: HandIn): Promise<Change> {
  const { db, clock } = service;
  const { branch, base, taskId, draft = false } = given;
  const repo = given.repo.toLowerCase();
  const writer = await db.transaction(team, async (tx) => {
    const task = await deps.host.task(tx, taskId);
    if (task?.kind !== "write" || task.projectRef.machineId !== projectRef.machineId || task.projectRef.projectId !== projectRef.projectId) {
      throw new ToolError("forbidden", "Only this bot's writer can hand in its branch.");
    }
    if (hostOf(repo).id !== "github" || !(await deps.host.githubRepos(tx, projectRef)).includes(repo)) {
      throw new ToolError("invalid", `${repo} is not a GitHub repo of this bot.`);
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
  const [tip, onto] = [await at(branch), await at(base)];
  if (await deps.github.contains(service, team, repo, tip, onto)) throw new ToolError("invalid", `${branch} adds nothing to ${base}.`, "Commit your work, push it, then hand it in.");
  const { change } = await db.transaction(team, (tx) => own.handIn(tx, { repo, branch, base, title: given.title, body: given.body, taskId, draft }, clock.now()));
  return await enqueue(deps, service, team, projectRef, { taskId, prUrl: prUrl(repo, change.number) });
}
