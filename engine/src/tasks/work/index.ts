// Work claims, who is on which files (the hub's hub/work): what the tasks area serves of them, and what its spawn
// reads. ./tools.ts holds the three tools, ./ledger.ts the claims, ./loop.ts the job that expires them,
// ./landings.ts the scanner that ends them as landed, ./bind.ts the repo and base each project's work lands on,
// ./follow.ts what wakes those two, ./store.ts the rows, ./seams.ts what they read of other areas, of the team's
// machines and of GitHub, ./rules.ts the hub's pure rules (the scanner's are its `fleetd/hub/work/landing_rules`).
//
// For the tasks area's spawn (the hub's tasks/index.ts `checkDuplicates` and `elsewhereFor`, its judge imported from
// the hub): `spawnCheck` refuses a writer that repeats work in flight, or says what it lets through, and
// `writerMatches` lists for a writer's prompt the work it may overlap. Both read the rows in the caller's
// transaction. A person's own claim held exactly can't be passed, not even with `notDuplicateOf`.
import type { ProjectRef, Task } from "fleetd/contracts";
import { forWriter, judge, UNBOUND } from "fleetd/hub/tasks/duplicates";
import { items } from "fleetd/hub/work/view";
import type { Clock } from "fleetd/shared/clock";
import { type Area, outside, type Service, type Tx } from "../../area.ts";
import { type Observed, observe, sources } from "./ledger.ts";
import { BIND_JOB, bindFromRoot, bindJob } from "./bind.ts";
import { PASS_JOB, passJob, REACH_JOB, reachJob, SCAN_JOB, scanJob } from "./landings.ts";
import { WORK_JOB, workLoop } from "./loop.ts";
import { intent, matchesIn, type WorkScope } from "./rules.ts";
import { LINKED, type WorkNode } from "./seams.ts";
import * as store from "./store.ts";
import { workClaim, workDone, workList } from "./tools.ts";

export { observe };
export type { Observed };
export { wake } from "./follow.ts";
export { LINKED };

/** What a writer's spawn is checked with: its project (and repo, when one of the project's others), title, prompt, PR and paths. */
export type Spawn = { projectRef: ProjectRef; repoId?: string; title: string; prompt: string; pr?: string; paths?: string[]; notDuplicateOf?: string[] };

/** Gathered by `observe` before the transaction, or none: no writer's paths, none unknown. */
const NONE: Observed = { paths: new Map(), unknown: new Set() };

/**
 * The duplicate check at a writer's spawn, in the hub's words: a thrown ToolError (`Taken: …`, `Possible duplicate:
 * …`, `Taken by a person: …`) or the spawn's note (`elsewhere: …`, or that its project has no repo bound) and the
 * ids `notDuplicateOf` let it pass.
 */
export async function spawnCheck(tx: Tx, clock: Clock, spawn: Spawn, observed: Observed = NONE): Promise<{ note?: string; overridden: string[] }> {
  const scope = await store.scopeOfTask(tx, spawn);
  if (!scope) return { note: UNBOUND, overridden: [] };
  const from = await sources(tx, scope, clock.now());
  const pending = items({ ...from, observed: new Map(observed.paths) });
  const wanted = intent(spawn.projectRef, scope, spawn.title, spawn.prompt, spawn.pr, spawn.paths ?? []);
  const { elsewhere, overridden } = judge(matchesIn(pending, wanted, scope), spawn.notDuplicateOf, observed.unknown);
  return { ...(elsewhere.length > 0 ? { note: `elsewhere: ${elsewhere.join("; ")}` } : {}), overridden };
}

/**
 * What each writer on the spawn's repo and base has changed so far, asked of their nodes before the spawn's
 * transaction (the hub's `work.observe(scope, OBSERVE_TIMEOUT_MS)` in its spawn), for `spawnCheck`'s `observed`: the
 * scope and its writers read in a short transaction of their own, then the nodes asked with none open, each waited on
 * at most `timeoutMs`. Nothing observed when the project has no repo bound.
 */
export async function spawnObserve(service: Service, team: string, spawn: Pick<Spawn, "projectRef" | "repoId">, timeoutMs: number, node: WorkNode = LINKED): Promise<Observed> {
  const from = await service.db.transaction(team, async (tx) => {
    const scope = await store.scopeOfTask(tx, spawn);
    return scope && (await sources(tx, scope, service.clock.now()));
  });
  return from ? await observe(service, team, node, from, timeoutMs) : { paths: new Map(), unknown: new Set() };
}

/**
 * Reads the project's repo and base from its root on its machine and records them (the hub's `work.bindFromRoot`,
 * which its spawn calls for a project not bound yet): undefined when it has no remote, or its node can't say. It waits
 * on the node: never inside a transaction.
 */
export const bindProject = (service: Service, team: string, project: ProjectRef, node: WorkNode = LINKED): Promise<WorkScope | undefined> =>
  bindFromRoot(service, team, node, project);

/** The work in flight a writer may overlap, read again from the rows as it starts, for its prompt; itself left out. */
export async function writerMatches(tx: Tx, clock: Clock, task: Task) {
  const scope = await store.scopeOfTask(tx, task);
  if (!scope) return;
  const wanted = intent(task.projectRef, scope, task.title, task.prompt, task.pr, task.paths ?? []);
  return { scope, elsewhere: forWriter(matchesIn(items(await sources(tx, scope, clock.now())), wanted, scope), task.taskId) };
}

/**
 * What src/tasks/area.ts spreads into the tasks area: the tools and the jobs. `node` is the machines'
 * side and GitHub's. Its `events` hook is `wake`.
 */
export function work(node: WorkNode = LINKED): Required<Pick<Area, "tools" | "jobs">> {
  return {
    tools: {
      work_claim: outside((call, input) => workClaim(call, input, node)),
      work_list: outside((call, input) => workList(call, input, node)),
      work_done: workDone,
    },
    jobs: { [WORK_JOB]: workLoop, [PASS_JOB]: passJob(node), [SCAN_JOB]: scanJob(node), [REACH_JOB]: reachJob(node), [BIND_JOB]: bindJob(node) },
  };
}
