// The checks a head's own tree no longer defines (the hub's train/next.ts `undefinedAt`): a check the train waits for
// that a job of the base's workflows reports, but no job of the head's does, was renamed or removed by the PR. The
// train waits for it no more, unless the base requires it: GitHub won't merge without that one, so the train names it
// once every other check finished (./merge.ts, the hub's `removed` stall) rather than wait out CI's timeout.
//
// The base's jobs are the step's own read of its workflows (./merge.ts `workflowsOf`); the head's are read once per
// head, as the hub keeps them in memory per head: here in this instance's own, bounded to HEADS_KEPT heads. A head
// whose workflows can't be read drops nothing, as on the hub: the train waits for what it waited for.
import { gatedName, jobChecks } from "fleetd/hub/train/next_rules";
import { perInstance, type Service } from "../area.ts";
import type { TrainGithub } from "./host.ts";
import { warnHourly } from "./warn.ts";

/** Heads whose jobs this instance keeps; past it the oldest goes. */
const HEADS_KEPT = 256;
const heads = perInstance(() => new Map<string, string[]>());

/** The checks of `names` that a job of the base's workflows (`onBase`) reports and none of the tree at `sha` does. */
export async function undefinedAt(github: TrainGithub, service: Service, team: string, repo: string, onBase: string[] | undefined, sha: string, names: string[]): Promise<string[]> {
  if (!onBase) return [];
  const defined = (jobs: string[], name: string) => jobs.some((j) => gatedName(j, name));
  const wanted = names.filter((n) => defined(onBase, n));
  if (wanted.length === 0) return [];
  const key = `${team}\u0000${repo.toLowerCase()}\u0000${sha}`;
  const kept = heads(service);
  let jobs = kept.get(key);
  if (jobs === undefined) {
    try {
      jobs = jobChecks(await github.workflowFiles(service, team, repo, sha));
    } catch (error) {
      const what = (error as Error).message;
      warnHourly(service, `${team} tree ${repo} ${sha}`, what, `train: the tree's workflows not read at ${repo}@${sha}: ${what}`);
      return [];
    }
    if (kept.size >= HEADS_KEPT) kept.delete(kept.keys().next().value as string);
    kept.set(key, jobs);
  }
  const gone = wanted.filter((n) => !defined(jobs as string[], n));
  if (gone.length > 0) warnHourly(service, `${team} undefined ${repo} ${sha}`, gone.join(", "), `train: checks the tree at ${repo}@${sha} doesn't define: ${gone.join(", ")}`);
  return gone;
}
