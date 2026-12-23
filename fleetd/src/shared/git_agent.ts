// The checkout selects the instructions and tools a session sees. Authority always comes from the task in the hub.
import type { ProjectRepo, Task } from "./contracts.ts";
import { HOSTS, type HostId, hostOf, repoOfKey } from "./git_host.ts";

export type GitTools = { host: Exclude<HostId, "github">; access: "lead" | "write" | "read" };

export function agentRepo(repos: readonly ProjectRepo[], task: Pick<Task, "repoId" | "projectRef">): string | undefined {
  const key = repos.find(r => task.repoId !== undefined ? r.repoId === task.repoId :
    r.checkout.machineId === task.projectRef.machineId && r.checkout.projectId === task.projectRef.projectId)?.repoKey;
  return key && repoOfKey(key);
}

export function gitTools(repos: readonly ProjectRepo[], task?: Task): GitTools | undefined {
  const repo = task ? agentRepo(repos, task) : repos.map(r => r.repoKey && repoOfKey(r.repoKey)).find(r => r && hostOf(r).id !== "github");
  if (!repo || task?.helperOf || task?.screens) return;
  const host = hostOf(repo).id;
  if (host === "github") return;
  return { host, access: !task ? "lead" : task.kind === "write" && !task.integrationOwner ? "write" : "read" };
}

export function gitWords(host: HostId) {
  const name = HOSTS[host].name;
  return {
    name,
    open: `Push your branch to ${name} and use \`pull_request\` with action open, branch, title and body to open a ready PR`,
    view: `Use \`pull_request\` with action view for checks and reviews on ${name}, or log for a failed check.`,
  };
}
