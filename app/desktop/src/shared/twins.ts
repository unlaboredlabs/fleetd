// Telling bots of one name apart in a list: what a row says beside the name when another in the list has it too. Its
// repos and when it last did something, as those are what a person knows their own bots by. Pure: the phone reads it as it is.
import type { ProjectSummary } from "./contracts";
import { repoText } from "./gitHost";
import { ago } from "./workspaces";

type Named = Pick<ProjectSummary, "machineId" | "projectId" | "title" | "repos" | "lastActivityAt" | "workspaceRoot">;

const nameOf = (p: Named): string => p.title.trim().toLowerCase();

const repoOf = (p: Named): string => {
  const [first, ...more] = p.repos ?? [];
  if (first === undefined) return "No repo";
  return repoText(first.name) + (more.length === 0 ? "" : ` and ${String(more.length)} more`);
};

/** The bot's own folder, by its last name: bots made with one name get a folder each. */
const folderOf = (p: Named): string => p.workspaceRoot.split(/[\\/]/u).findLast((part) => part !== "") ?? "";

/**
 * By "<machine>/<bot>", the line for each bot whose name another of `bots` has: "acme/api · active 3 hours ago". Two that
 * have the same repo, or none, say their folder too: "No repo · folder backend-2 · active 3 hours ago".
 */
export function twinLines(bots: readonly Named[], nowMs: number): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const p of bots) {
    const twins = bots.filter((o) => nameOf(o) === nameOf(p));
    if (twins.length < 2) continue;
    const repo = repoOf(p);
    const folder = folderOf(p);
    const at = Date.parse(p.lastActivityAt);
    const line = [
      repo,
      ...(folder !== "" && twins.filter((o) => repoOf(o) === repo).length > 1 ? [`folder ${folder}`] : []),
      ...(Number.isNaN(at) ? [] : [`active ${ago(at, nowMs)}`]),
    ];
    out.set(`${p.machineId}/${p.projectId}`, line.join(" · "));
  }
  return out;
}
