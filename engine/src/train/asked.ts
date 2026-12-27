// The checks the train asked a git host to run again (the hub's train/records.ts `putAsked` and what reads it), beside
// what the watch did about a merged commit's (`train_watch_checks`): where a host doesn't say itself which result is the
// re-run's (fleetd/hub/train/host_rules `awaitReruns`), only one past the request counts, on every instance and after a
// restart. GitHub's own re-runs aren't kept here: it gives each a new run.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Service, Tx } from "../area.ts";

/**
 * Who asked (`did`): the train, or a host's client by its own names (fleetd/hosts/origin `rerequests`). `refused`: the
 * host won't run that result's check again, by the result's id.
 */
export type AskedBy = "asked" | "rerequested" | "refused";
const KEPT_MS = 30 * 24 * 60 * 60_000;

/**
 * Keeps that each check of `floors` on `sha` was asked for again: only a result past its floor (host_rules.ts
 * `rerunFloor`) counts from here. Named by who asked, as the watch keeps its own of that result.
 */
export async function putAsked(tx: Tx, repo: string, sha: string, floors: Iterable<readonly [string, number]>, atMs: number, by: AskedBy = "asked"): Promise<void> {
  const key = repo.toLowerCase();
  await tx`delete from train_watch_checks where repo = ${key} and did = ${by} and at_ms < ${atMs - KEPT_MS}`;
  for (const [name, floor] of floors) {
    await tx`insert into train_watch_checks (repo, sha, check_name, run_id, did, at_ms) values (${key}, ${sha.toLowerCase()}, ${`${by}:${name}`}, ${floor}, ${by}, ${atMs}) on conflict do nothing`;
  }
}

/** The checks on `sha` that were asked for again, by anyone or only `by`, each with its newest floor. */
export async function askedAgain(tx: Tx, repo: string, sha: string, by?: AskedBy): Promise<Map<string, number>> {
  const rows = await tx<{ name: string; floor: string }[]>`
    select substr(check_name, length(did) + 2) as name, max(run_id) as floor from train_watch_checks
    where repo = ${repo.toLowerCase()} and sha = ${sha.toLowerCase()} and did in (${by ?? "asked"}, ${by ?? "rerequested"}) group by name`;
  return new Map(rows.map((r) => [r.name, Number(r.floor)]));
}

/** When the train last asked for each check on `sha` again. */
export async function askedAt(tx: Tx, repo: string, sha: string): Promise<Map<string, number>> {
  const rows = await tx<{ name: string; at: string }[]>`
    select substr(check_name, length(did) + 2) as name, max(at_ms) as at from train_watch_checks
    where repo = ${repo.toLowerCase()} and sha = ${sha.toLowerCase()} and did = 'asked' group by name`;
  return new Map(rows.map((r) => [r.name, Number(r.at)]));
}

/** Forgets a request the host refused outright: nothing runs again, so the result there stands. */
export async function dropAsked(tx: Tx, repo: string, sha: string, floors: Iterable<readonly [string, number]>, by: AskedBy = "asked"): Promise<void> {
  for (const [name, floor] of floors) {
    await tx`delete from train_watch_checks where repo = ${repo.toLowerCase()} and sha = ${sha.toLowerCase()} and check_name = ${`${by}:${name}`} and run_id = ${floor} and did = ${by}`;
  }
}

/** What the client an ask goes through keeps of it, by its own names: kept before the request is out, so dropped with a refusal. */
const records = new AsyncLocalStorage<[string, number][]>();
export const recording = <T>(into: [string, number][], ask: () => Promise<T>): Promise<T> => records.run(into, ask);

/** Where a team's Origin client keeps when it asked for a check again, by its own names (fleetd/hosts/origin `rerequests`). */
export const rerequests = (service: Service, team: string) => ({
  read: (repo: string, head: string): Promise<ReadonlyMap<string, number>> => service.db.transaction(team, (tx) => askedAgain(tx, repo, head, "rerequested")),
  record: (repo: string, head: string, name: string, at: number): Promise<void> => {
    records.getStore()?.push([name, at]);
    return service.db.transaction(team, (tx) => putAsked(tx, repo, head, [[name, at]], service.clock.now(), "rerequested"));
  },
});
