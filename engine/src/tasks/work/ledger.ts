// The work ledger (the hub's hub/work/index.ts, `Work`): one view of the work in flight on a repo's base, across
// every project on that repo, so nothing is built twice. Tasks and Changes stay their own source of truth; the ledger
// adds claims (intent fleetd can't otherwise see, such as a person's own session).
//
// What the hub keeps in memory or guards with its lock, and what does here:
// - Its one write transaction, inside which `claimIf` reads the scope's claims, decides and stores. Here the caller's
//   transaction holds the scope's row of `work_scopes` (./store.ts `lockScope`) from the read to the commit.
// - `renew`, `end` and the sweep's `expireDue`, each a transaction of its own on the hub. Here each locks the claim's
//   row first, so a renewal and an expiry or an end on two instances apply one after the other.
// - Events appended after the commit. Here each is a row of the same transaction.
// - `ports` (the nodes it asks for a writer's paths) and `landingSource`: ./seams.ts, read per call.
// - The landing scanner's failures and the machines whose git can't reach GitHub (`scanFailures`, `down`): ./landings.ts
//   says where each is.
//
// The order every transaction here takes its locks in, so that two never wait on each other: the scope's row, then
// claims' rows (a run of the loop takes every active one at once, in the order of their numbers), then the loop's
// lease (`startLoop`), and the team's event counter last (`append`). A run of the loop takes its lease first, then
// the active claims, then events; nothing waiting on the lease holds an active claim the run would lock, since only
// the revival of an expired claim starts the loop while holding a claim's row. A landing (./landings.ts) takes the
// scope's row, then the scope's active claims in the order of their numbers, then events; it revives no claim.
import type { Claim, ClaimObserved, ClaimOwner, ProjectRef, TaskId, WorkEventData, WorkItem, WorkKey } from "fleetd/contracts";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { readWork } from "fleetd/hub/work/matcher";
import { ENDED_CHANGE_STATES, items, LIVE_TASK_STATES, type Sources } from "fleetd/hub/work/view";
import type { Clock } from "fleetd/shared/clock";
import { append, type Service, together, type Tx } from "../../area.ts";
import { startLoop } from "./loop.ts";
import { addDeclared, CLAIM_TTL_MS, EXPIRED_SHOWN_MS, ended, matcherKeys, matcherScope, matchesIn, onRepo, PROJECT_ROWS, type WorkScope } from "./rules.ts";
import type { WorkNode } from "./seams.ts";
import * as store from "./store.ts";

/** A claim as asked for; the ledger numbers it and sets its state and times. */
export type NewClaim = {
  scope: WorkScope;
  projectRef?: ProjectRef;
  owner: ClaimOwner;
  title: string;
  keys: WorkKey[];
  branch?: string;
  paths: string[];
  authorEmail?: string;
};

/** How a claim ends, other than expiring. */
export type Ending = "landed" | "released";

/** The scope's writers' changed paths, by task, and the writers whose node didn't say (or not in time). */
export type Observed = { paths: Map<TaskId, string[]>; unknown: Set<TaskId> };

/** What the view is built from, read as the team: the scope's live writers, its Changes and its claims. */
export async function sources(tx: Tx, scope: WorkScope, nowMs: number): Promise<Sources> {
  const [tasks, claims, all] = await together(
    store.tasksIn(tx, scope, LIVE_TASK_STATES, PROJECT_ROWS),
    store.inScope(tx, scope, nowMs - EXPIRED_SHOWN_MS),
    store.changesIn(tx, scope, ENDED_CHANGE_STATES, PROJECT_ROWS),
  );
  const changes = all.filter((ch) => onRepo(scope.repoKey, ch.repo) && !ENDED_CHANGE_STATES.includes(ch.state));
  const known = new Set(tasks.map((t) => t.taskId));
  const others = changes.flatMap((ch) => (ch.taskId !== undefined && !known.has(ch.taskId) ? [ch.taskId] : []));
  const stored = await store.tasksOf(tx, others);
  const changeTasks = others.flatMap((id) => stored.get(id) ?? []);
  return { tasks, changes, changeTasks, claims, observed: new Map() };
}

/** The work in flight from the rows alone: no node is asked what its writers changed. */
export const inFlightStored = async (tx: Tx, scope: WorkScope, nowMs: number): Promise<WorkItem[]> => items(await sources(tx, scope, nowMs));

/**
 * What each of the view's writers has changed so far, asked of their nodes at once, with no transaction open. With
 * `timeoutMs`, a node that hasn't answered by then is not waited on: its writers are `unknown`, like those whose node
 * couldn't say.
 */
export async function observe(service: Service, team: string, node: WorkNode, from: Sources, timeoutMs?: number): Promise<Observed> {
  const threads = [...from.tasks, ...from.changeTasks]
    .filter((t) => t.kind === "write")
    .flatMap((t) => (t.threadRef ? [[t.taskId, t.threadRef] as const] : []));
  const paths = await Promise.all(
    threads.map(([, thread]) => {
      const asked = node.changedPaths(service, team, thread).catch(() => undefined);
      if (timeoutMs === undefined) return asked;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      });
      return Promise.race([asked, late]).finally(() => clearTimeout(timer));
    }),
  );
  const observed: Observed = { paths: new Map(), unknown: new Set() };
  threads.forEach(([taskId], i) => {
    const p = paths[i];
    if (p) observed.paths.set(taskId, p);
    else observed.unknown.add(taskId);
  });
  return observed;
}

async function emit(tx: Tx, clock: Clock, type: "work.claimed" | "work.ended", claim: Claim, summary: string): Promise<void> {
  const data: WorkEventData = {
    claimId: claim.claimId,
    repoKey: claim.repoKey,
    base: claim.base,
    ...(claim.projectRef ? { projectRef: claim.projectRef } : {}),
    ownerKind: claim.owner.kind,
    state: claim.state,
    ...(claim.end ? { reason: claim.end.reason } : {}),
    ...(claim.end?.landing !== undefined ? { landing: claim.end.landing } : {}),
  };
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type,
    ...(claim.projectRef ? { machineId: claim.projectRef.machineId, projectId: claim.projectRef.projectId } : {}),
    summary: [...summary].slice(0, 200).join(""),
    data,
  });
}

async function announceEnd(tx: Tx, clock: Clock, claim: Claim): Promise<void> {
  const how = { landed: "landed", released: "was released", expired: "expired", active: "is active" }[claim.state];
  await emit(tx, clock, "work.ended", claim, `${claim.claimId} ${how}: ${claim.title}`);
}

/**
 * Stores an active claim, with what its branch changed when given, only if `check` passes on the scope's claims
 * (active ones, and those expired in the last EXPIRED_SHOWN_MS) as read under the scope's lock, which the caller
 * holds (./store.ts `lockScope`), so two claims made at once, on any instances, can't both pass a check that each
 * would fail against the other. `check` returns the note for `work.claimed` and what to hand back, or why the claim
 * is refused.
 */
export async function claimIf<T, R>(
  tx: Tx,
  clock: Clock,
  input: NewClaim,
  observed: ClaimObserved | undefined,
  check: (claims: Claim[]) => { ok: readonly [string | undefined, T] } | { refused: R },
): Promise<{ claim: Claim; out: T } | { refused: R }> {
  const now = clock.now();
  const at = isoMs(now);
  const draft: Claim = {
    claimId: "C0",
    repoKey: input.scope.repoKey,
    base: input.scope.base,
    ...(input.projectRef ? { projectRef: input.projectRef } : {}),
    owner: input.owner,
    title: input.title,
    keys: input.keys,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    paths: input.paths,
    ...(observed ? { observed } : {}),
    ...(input.authorEmail !== undefined ? { authorEmail: input.authorEmail } : {}),
    state: "active",
    createdAt: at,
    renewedAt: at,
    expiresAt: isoMs(now + CLAIM_TTL_MS),
  };
  const decided = check(await store.inScope(tx, input.scope, now - EXPIRED_SHOWN_MS));
  if ("refused" in decided) return decided;
  const claim = await store.insertClaim(tx, draft);
  await startLoop(tx);
  const note = decided.ok[0] !== undefined ? ` (${decided.ok[0]})` : "";
  await emit(tx, clock, "work.claimed", claim, `${claim.claimId} claimed: ${claim.title}${note}`);
  return { claim, out: decided.ok[1] };
}

/**
 * For an expired claim no longer in the view: the id of work in flight that is newer than its expiry, held by
 * someone else, and shares one of its exact keys.
 */
async function takenSince(tx: Tx, claim: Claim, now: number): Promise<string | undefined> {
  if (claim.state !== "expired" || !claim.end) return undefined;
  const endAt = claim.end.at;
  const endMs = parseMs(endAt);
  if (endMs !== undefined && endMs > now - EXPIRED_SHOWN_MS) return undefined;
  const scope = { repoKey: claim.repoKey, base: claim.base };
  // Timestamps are all the hub's own ISO form, so they compare as text.
  const inFlight = (await inFlightStored(tx, scope, now)).filter((i) => i.since > endAt && i.claimId !== claim.claimId);
  const ms = matcherScope(scope);
  const work = readWork(claim.owner.keyId, claim.title, "", ms);
  const declared = [...claim.keys, ...(claim.branch !== undefined ? [{ branch: claim.branch }] : [])];
  addDeclared(work, declared.flatMap((k) => matcherKeys(k, ms)));
  return matchesIn(inFlight, work, scope).find((m) => m.strength === "exact")?.item.id;
}

/**
 * Extends an active or expired claim by CLAIM_TTL_MS from now, with what its branch changed when given. An expired
 * claim is active again, unless it has dropped out of the view and someone else has taken the same work since: then
 * it is released, saying who. Undefined for that, and for an unknown, landed or released one.
 */
export async function renew(tx: Tx, clock: Clock, claimId: string, observed?: ClaimObserved): Promise<Claim | undefined> {
  const now = clock.now();
  const claim = await store.getClaim(tx, claimId, true);
  if (!claim || (claim.state !== "active" && claim.state !== "expired")) return undefined;
  const taker = await takenSince(tx, claim, now);
  if (taker !== undefined) {
    const out = ended(claim, "released", now, `${taker} took the same work after this claim expired`);
    await store.putClaim(tx, out);
    await announceEnd(tx, clock, out);
    return undefined;
  }
  const revived = claim.state === "expired";
  const { end: _end, ...rest } = claim;
  const out: Claim = { ...rest, state: "active", renewedAt: isoMs(now), expiresAt: isoMs(now + CLAIM_TTL_MS), ...(observed ? { observed } : {}) };
  await store.putClaim(tx, out);
  if (revived) {
    await startLoop(tx);
    await emit(tx, clock, "work.claimed", out, `${out.claimId} is active again: ${out.title}`);
  }
  return out;
}

/** Ends an active claim as landed or released, and announces it (`work.ended`). Undefined when unknown or not active. */
export async function end(tx: Tx, clock: Clock, claimId: string, ending: Ending, reason: string, landing?: string): Promise<Claim | undefined> {
  const claim = await store.getClaim(tx, claimId, true);
  if (!claim || claim.state !== "active") return undefined;
  const out = ended(claim, ending, clock.now(), reason, landing);
  await store.putClaim(tx, out);
  await announceEnd(tx, clock, out);
  return out;
}

/** Expires every active claim not renewed in time; the sweep's check. Its caller holds the active claims (`store.lockActive`). Returns how many. */
export async function expireDue(tx: Tx, clock: Clock): Promise<number> {
  const now = clock.now();
  let n = 0;
  for (const { claimId } of await store.due(tx, now)) {
    // Read again: a renewal on another instance may have moved it on before the run locked it.
    const claim = await store.getClaim(tx, claimId, true);
    if (!claim || claim.state !== "active" || (parseMs(claim.expiresAt) ?? 0) > now) continue;
    const out = ended(claim, "expired", now, `not renewed for ${CLAIM_TTL_MS / 3_600_000} h`);
    await store.putClaim(tx, out);
    await announceEnd(tx, clock, out);
    n++;
  }
  return n;
}
