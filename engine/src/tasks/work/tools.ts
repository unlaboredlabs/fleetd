// work_claim, work_list and work_done (the hub's hub/work/tools.ts): the work ledger for sessions fleetd doesn't run
// (a person's own Claude Code, or the `fleetd work` CLI). A claim is checked against the work in flight before it is
// stored: an exact match (someone else's issue, PR, branch or item) refuses it, and only a person's session may claim
// it `anyway`, so a lead or an agent never overrides a person's claim; a strong match refuses it once, until
// `notDuplicateOf` names it with a reason; weak matches are only listed.
//
// What the hub does with its one lock and in one go, and what does here: work_claim and work_list may ask the team's
// machines (a writer's changed paths, an unbound project's remote), so they hold no transaction while they wait
// (`outside`) and read and write in short ones of their own. work_claim decides and saves in one transaction that
// holds its scope's lock (./store.ts `lockScope`) and reads the view again under it: two claims of the same work,
// made at once through two instances, end with one holder, and the other is answered `taken`.
import type { Claim, ClaimObserved, ProjectRef, WorkClaimInput, WorkClaimOutput, WorkDoneInput, WorkDoneOutput, WorkListInput, WorkListOutput } from "fleetd/contracts";
import { declared, type Work as Intent } from "fleetd/hub/work/matcher";
import { repoKeyOf } from "fleetd/hub/work/repo_key";
import { isLine, items as viewItems, keyEquals } from "fleetd/hub/work/view";
import { ToolError } from "fleetd/shared/errors";
import { allows, allowsEverywhere, type Call, type Caller, isHuman, projectExists, requireRole, type Service, together, type Tx, unknownProject } from "../../area.ts";
import { claimIf, type NewClaim, observe, renew, sources, end } from "./ledger.ts";
import {
  answer,
  asciiLower,
  cap,
  checkInput,
  decide,
  DEFAULT_BASE,
  intentOf,
  ITEMS_MAX,
  LANDINGS_MAX,
  matcherKeys,
  matcherScope,
  matchesIn,
  observedOf,
  ownerOf,
  recentLanding,
  visible,
  withClaims,
  type WorkScope,
} from "./rules.ts";
import { bindBehind, bindFromRoot, within } from "./bind.ts";
import type { WorkNode } from "./seams.ts";
import * as store from "./store.ts";

/** How long a call waits on the nodes to read unbound projects' remotes before it answers without them. */
const BIND_WAIT_MS = 3000;

/** How long work_list waits on the machines for their writers' changed paths before it answers without the missing. */
const PATHS_WAIT_MS = 2000;

/** `bind`: how a project with no repo recorded is read, waited on (`bindFromRoot`) or mostly not (`bindBehind`). */
type Ctx = { service: Service; team: string; caller: Caller; node: WorkNode; bind: typeof bindFromRoot };

const read = <T>(c: Ctx, work: (tx: Tx) => Promise<T>) => c.service.db.transaction(c.team, work);

/**
 * Binds every project on the caller's machines that has no repo and base recorded yet, reading each from its
 * checkout. It waits at most BIND_WAIT_MS; the rest are read on a later call.
 * Only what the asker sees: the asker's own bots are read before the answer; the others are read for theirs.
 */
async function bindUnbound(c: Ctx): Promise<void> {
  const unbound = await read(c, (tx) =>
    tx<{ machine_id: string; project_id: string }[]>`
      select p.machine_id, p.project_id from projects p
      where not exists (select 1 from work_projects w where w.machine_id = p.machine_id and w.project_id = p.project_id)
      order by p.machine_id, p.project_id`,
  );
  const mine = unbound.filter((p) => allows(c.caller, "read", p.machine_id));
  const binds = Promise.all(mine.map((p) => c.bind(c.service, c.team, c.node, { machineId: p.machine_id, projectId: p.project_id }).catch(() => undefined)));
  await within(binds, BIND_WAIT_MS);
}

/**
 * The scope a call names: its repo (any remote form), else its project's. The base is the one given, else the
 * project's, else that of a project on the repo, else "main". A repo no project is bound to has the caller's unbound
 * projects read first; when still none is, the answer's warning says the agents' work may be missing.
 */
async function scopeFor(c: Ctx, repo: string | undefined, project: ProjectRef | undefined, base: string | undefined): Promise<[WorkScope, string | undefined]> {
  let bound: WorkScope | undefined;
  if (project) {
    requireRole(c.caller, "read", project.machineId);
    const [exists, scope] = await read(c, (tx) => together(projectExists(tx, project), store.scopeOf(tx, project)));
    if (!exists) throw unknownProject(project);
    bound = scope ?? (await c.bind(c.service, c.team, c.node, project).catch(() => undefined));
  }
  let repoKey: string;
  if (repo !== undefined) {
    const key = repoKeyOf(repo);
    if (key === undefined) throw new ToolError("invalid", `'${repo}' is not a git remote.`, "Pass the repo's origin URL: git remote get-url origin.");
    repoKey = key;
  } else if (bound) repoKey = bound.repoKey;
  else {
    const r = project!;
    throw new ToolError("invalid", `${r.machineId}/${r.projectId} has no repo bound yet.`, "Pass repo (its origin URL) instead.");
  }
  let warning: string | undefined;
  // The project's own binding is one, so its repo needs no look.
  if (bound?.repoKey !== repoKey && !(await read(c, (tx) => store.repoBound(tx, repoKey)))) {
    await bindUnbound(c);
    if (!(await read(c, (tx) => store.repoBound(tx, repoKey)))) warning = `no bot bound to ${repoKey} yet; agents' work may be missing`;
  }
  const chosen =
    base ?? (bound && bound.repoKey === repoKey ? bound.base : ((await read(c, (tx) => store.basesOf(tx, repoKey))).find((b) => isLine(b, 250)) ?? DEFAULT_BASE));
  return [{ repoKey, base: chosen }, warning];
}

/** The work in flight on the scope; each writer's changed paths are asked of its node, with no transaction open. */
async function inFlightPaths(c: Ctx, scope: WorkScope, timeoutMs?: number): Promise<Map<string, string[]>> {
  const from = await read(c, (tx) => sources(tx, scope, c.service.clock.now()));
  return (await observe(c.service, c.team, c.node, from, timeoutMs)).paths;
}

/** The owner's active claim in the scope on the same branch (or, with no branch, the same title). */
async function ownClaim(tx: Tx, scope: WorkScope, keyId: string, branch: string | undefined, title: string): Promise<Claim | undefined> {
  return (await store.inScope(tx, scope, Number.MAX_SAFE_INTEGER)).find(
    (claim) =>
      claim.state === "active" &&
      claim.owner.keyId === keyId &&
      (branch !== undefined ? claim.branch === branch : claim.branch === undefined && asciiLower(claim.title) === asciiLower(title)),
  );
}

/** Renews the claim and replaces what it says with `next`'s; the observed paths only when given. */
async function revise(c: Call, claimId: string, next: NewClaim, observed: ClaimObserved | undefined): Promise<Claim | undefined> {
  const renewed = await renew(c.tx, c.clock, claimId, observed);
  if (!renewed) return undefined;
  const out: Claim = {
    ...renewed,
    title: next.title,
    keys: next.keys,
    paths: next.paths,
    ...(next.authorEmail !== undefined ? { authorEmail: next.authorEmail } : {}),
    ...(next.projectRef ? { projectRef: next.projectRef } : {}),
  };
  await store.putClaim(c.tx, out);
  return out;
}

/**
 * Decides the claim against the work in flight and saves it, in one transaction under the scope's lock: the view is
 * read there (with the writers' paths gathered before), and the claims again where the claim is stored.
 */
export async function settle(c: Call, input: WorkClaimInput, scope: WorkScope, paths: Map<string, string[]>): Promise<WorkClaimOutput> {
  const { tx, caller } = c;
  await store.lockScope(tx, scope);
  const now = c.clock.now();
  const items = viewItems({ ...(await sources(tx, scope, now)), observed: new Map(paths) });
  const owner = ownerOf(caller);
  const person = owner.kind === "human_session";
  const intent = intentOf(owner, input, scope);
  const next: NewClaim = {
    scope,
    ...(input.projectRef ? { projectRef: input.projectRef } : {}),
    owner,
    title: input.title,
    keys: input.keys ?? [],
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    paths: input.paths ?? [],
    ...(input.authorEmail !== undefined ? { authorEmail: input.authorEmail } : {}),
  };
  const found = matchesIn(items, intent, scope);
  const nextDone = (id: string) => `Call work_done with claimId ${id} when it lands or you drop it.`;

  // A fleetd agent on its own task's branch: the task is the claim, so there is nothing to add or refuse.
  if (!person && input.branch !== undefined) {
    const branch = input.branch;
    const task = items.find((i) => (i.kind === "task" || i.kind === "change") && i.keys.some((k) => keyEquals(k, { branch })));
    if (task) {
      const id = task.taskId ?? task.id;
      return answer(
        caller,
        found.filter((m) => m.item.id !== task.id),
        "yours",
        undefined,
        `yours (task ${id})`,
        `Nothing to claim: fleetd tracks ${branch} as task ${id}. Go on with it; work_claim is for work fleetd doesn't track yet.`,
      );
    }
  }

  // The caller's own claim on this branch is the same work: renewed and updated, never claimed twice. Keys and paths
  // the renewal adds are checked as a new claim's would be: adding an issue someone else holds is taken.
  const own = await ownClaim(tx, scope, owner.keyId, input.branch, input.title);
  if (own) {
    const addedKeys = next.keys.filter((k) => !own.keys.some((o) => keyEquals(o, k)));
    const addedPaths = next.paths.filter((p) => !own.paths.includes(p));
    if (addedKeys.length > 0 || addedPaths.length > 0) {
      const ms = matcherScope(scope);
      const added: Intent = { owner: owner.keyId, title: "", keys: addedKeys.flatMap((k) => matcherKeys(k, ms)).map(declared), paths: addedPaths };
      const decided = decide(caller, person, input, matchesIn(items, added, scope));
      if ("refused" in decided) return decided.refused;
    }
    const claim = (await revise(c, own.claimId, next, observedOf(input, now))) ?? own;
    return answer(caller, found, "renewed", claim, `renewed ${claim.claimId}`, nextDone(claim.claimId));
  }
  const decided = decide(caller, person, input, found);
  if ("refused" in decided) return decided.refused;
  const saved = await claimIf(tx, c.clock, next, observedOf(input, now), (claims) => {
    const again = matchesIn(withClaims(items, claims), intent, scope);
    const d = decide(caller, person, input, again);
    if ("refused" in d) return d;
    return { ok: [d.note, { note: d.note, found: again }] as const };
  });
  if ("refused" in saved) return saved.refused;
  const id = saved.claim.claimId;
  const message = saved.out.note !== undefined ? `claimed ${id} (${saved.out.note})` : `claimed ${id}`;
  return answer(caller, saved.out.found, "claimed", saved.claim, message, nextDone(id));
}

/** work_claim: the scope, then the writers' paths, with no transaction open; then `settle` in one. */
export async function workClaim(call: Omit<Call, "tx">, input: WorkClaimInput, node: WorkNode): Promise<WorkClaimOutput> {
  checkInput(input);
  if (input.projectRef) requireRole(call.caller, "operate", input.projectRef.machineId);
  const c: Ctx = { service: call.service, team: call.team, caller: call.caller, node, bind: bindFromRoot };
  const [scope, warning] = await scopeFor(c, input.repo, input.projectRef, input.base);
  const paths = await inFlightPaths(c, scope);
  const out = await read(c, (tx) => settle({ ...call, tx }, input, scope, paths));
  return warning !== undefined ? { ...out, warning } : out;
}

/** work_list: what is in flight on the scope that the key may see, and the landings outside the train. */
export async function workList(call: Omit<Call, "tx">, input: WorkListInput, node: WorkNode): Promise<WorkListOutput> {
  checkInput(input);
  const c: Ctx = { service: call.service, team: call.team, caller: call.caller, node, bind: bindBehind };
  const [scope, warning] = await scopeFor(c, input.repo, input.projectRef, input.base);
  const paths = input.paths === false ? new Map<string, string[]>() : await inFlightPaths(c, scope, PATHS_WAIT_MS);
  return await read(c, async (tx) => {
    const now = call.clock.now();
    const [from, landings] = await together(sources(tx, scope, now), store.outsideLandings(tx, scope, now, LANDINGS_MAX));
    const all = viewItems({ ...from, observed: paths });
    // A wide list: machines the key can't read are left out.
    const items = cap(
      all.filter((i) => visible(call.caller, i)),
      ITEMS_MAX,
    );
    const next =
      items.items.length === 0
        ? "Nothing is in flight here. Before a code change, call work_claim with a one-line title."
        : "Before a code change, call work_claim: it checks against these and claims in one call.";
    return {
      scope,
      items: items.items,
      ...(warning !== undefined ? { warning } : {}),
      recentLandings: landings.map(recentLanding),
      next,
      ...(items.truncated ? { truncated: true } : {}),
    };
  });
}

/** work_done: its owner, or a person's human key that may operate where the claim is, ends an active claim as landed or dropped. */
export async function workDone({ tx, caller, clock }: Call, input: WorkDoneInput): Promise<WorkDoneOutput> {
  const id = input.claimId;
  const notFound = () => new ToolError("not_found", `There is no claim ${id}.`, "work_list lists the claims in flight.");
  const claim = await store.getClaim(tx, id, true);
  if (!claim) throw notFound();
  if (claim.projectRef && (!allows(caller, "read", claim.projectRef.machineId))) throw notFound();
  if (claim.owner.keyId !== caller.keyId) {
    if (!isHuman(caller)) throw new ToolError("forbidden", `${id} is held by another key.`, "Only its owner, or a person's human key, can end it.");
    // Another key's claim is ended where the person may operate: its bot's machine, or every machine for a claim of no bot's.
    if (claim.projectRef) requireRole(caller, "operate", claim.projectRef.machineId);
    else if (!allowsEverywhere(caller, "operate")) throw new ToolError("forbidden", `${id} is held by another key.`, "Only its owner, or a person's human key that may operate every machine, can end it.");
  }
  if (claim.state !== "active") {
    throw new ToolError("invalid", `${id} has already ended: ${claim.state}.`, "Nothing to do; work_claim makes a new one.");
  }
  const [ending, said] = input.outcome === "landed" ? (["landed", "landed"] as const) : (["released", "dropped"] as const);
  const ended = await end(tx, clock, id, ending, input.reason ?? `${said} (work_done)`, input.landing);
  if (!ended) throw new ToolError("invalid", `${id} has already ended.`, "Nothing to do; work_claim makes a new one.");
  return { claim: ended };
}
