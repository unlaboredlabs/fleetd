// Settings → Projects → Repos, the parts with no React: where a repo's checkout is, and what Add repo sends.
import { SAME_REPO_THERE, type ProjectRepo, type ProjectSummary, type ToolInput } from "../../../shared/contracts";
import { RUNNER_ID } from "../../../shared/providers";

/**
 * The directory holding the repo's files: as the hub serves it, else its checkout project's folder, else the checkout's
 * id (an older hub, before the node reported it).
 */
export const checkoutPath = (repo: ProjectRepo, projects: ReadonlyArray<ProjectSummary>): string =>
  repo.path ??
  projects.find((p) => p.machineId === repo.checkout.machineId && p.projectId === repo.checkout.projectId)?.workspaceRoot ??
  repo.checkout.projectId;

/** Whether the repo is the project's own directory. */
export const isOwn = (repo: ProjectRepo, project: { machineId: string; projectId: string }): boolean =>
  repo.checkout.machineId === project.machineId && repo.checkout.projectId === project.projectId;

/**
 * Whether Remove takes the repo out of the project: any repo but a machine's project's own directory, its folder's
 * checkout. On fleetd's computers the bot's own repo is a clone made in its box, so it comes off too: the bot then
 * runs with no repo (one fleetd's GitHub App doesn't reach keeps its lead from starting), and another can be added.
 */
export const mayRemove = (repo: ProjectRepo, project: { machineId: string; projectId: string }): boolean => !isOwn(repo, project) || project.machineId === RUNNER_ID;

const NAME = /^[a-z0-9-]{1,32}$/;

/**
 * Why `source` can't be added as it is: a path relative to a home or working directory, which only the CLI on that
 * machine can expand; null when it can.
 */
export function sourceProblem(source: string): string | null {
  const text = source.trim();
  return text === "~" || text.startsWith("~/") || text === "." || text.startsWith("./") || text.startsWith("../")
    ? "Give the checkout's full path on the machine, such as /home/me/src/api."
    : null;
}

/**
 * What Add repo sends for `source`: a path (`/…`) on the project's machine, else a GitHub repo to clone there; null
 * while there is nothing to add, a relative path (`sourceProblem`), or a name that isn't a repo name.
 */
export function addInput(
  project: { machineId: string; projectId: string },
  source: string,
  name: string,
  use?: "same" | "copy",
): ToolInput<"project_repo_add"> | null {
  const text = source.trim();
  const n = name.trim();
  if (text === "" || sourceProblem(text) !== null || (n !== "" && !NAME.test(n))) return null;
  const at = { machineId: project.machineId, projectId: project.projectId, ...(n ? { name: n } : {}) };
  if (text.startsWith("/")) return { ...at, path: text };
  return { ...at, url: text, ...(use === "same" ? { useExisting: true } : use === "copy" ? { copy: true } : {}) };
}

/**
 * The folder already holding the repo a clone was refused for, which no bot uses (the hub's `same_repo_there`): Add
 * repo then offers to use that copy or make a separate one. Null for any other refusal.
 */
export function copyThere(error: { readonly reason?: string | undefined; readonly message: string }): string | null {
  if (error.reason !== SAME_REPO_THERE) return null;
  return / at (\/\S+?)\.?$/u.exec(error.message.trim())?.[1] ?? "";
}
