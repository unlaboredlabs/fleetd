// Whether GitHub answers for a repository, as the status area shows it: the hub's status source `github:<repo>`
// (train/seams.ts `freshGithub`), touched by every call GitHub answered and told of every one it didn't (down, a 5xx,
// a rate limit), as the hub's train client does around each `gh` run. The source is expected by whoever reads
// GitHub on a cadence (the merge train for its repos, as on the hub); a touch of one nobody expects changes nothing.
//
// A call doesn't wait for this: the write goes in a transaction of its own afterwards, and each instance writes a
// repo's state at most once per THROTTLE_MS while it stays the same, where the hub kept it in memory.
import { perInstance, type Service } from "../area.ts";
import { fail, touch } from "../status/fresh.ts";

const THROTTLE_MS = 30_000;
/** Repos remembered per instance before the oldest are dropped. */
const KEPT = 2_000;

/** The status source of GitHub for `repo` (`owner/name`), lowercased as the hub's train names it. */
export const sourceOf = (repo: string) => `github:${repo.toLowerCase()}`;

const last = perInstance(() => new Map<string, { answered: boolean; atMs: number }>());

/** What the client tells of each call about `repo`: written as the team's source, throttled, never awaited. */
export function observer(service: Service, team: string, repo: string): (answered: boolean, why?: string) => void {
  return (answered, why) => {
    const seen = last(service);
    const key = `${team}\u0000${repo.toLowerCase()}`;
    const now = service.clock.now();
    const before = seen.get(key);
    if (before && before.answered === answered && now - before.atMs < THROTTLE_MS) return;
    seen.delete(key);
    seen.set(key, { answered, atMs: now });
    if (seen.size > KEPT) seen.delete(seen.keys().next().value as string);
    const source = sourceOf(repo);
    void service.db
      .transaction(team, (tx) => (answered ? touch(tx, service.clock, source, now) : fail(tx, source, why ?? "GitHub didn't answer")))
      .catch((error: unknown) => console.warn(`github: ${source}'s status not written: ${error instanceof Error ? error.message : String(error)}`));
  };
}
