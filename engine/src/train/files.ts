// A repo's own train files on a base branch (`.fleetd/train.json`, ./settings.ts), read through GitHub's API as the
// team's App (./github.ts `file`). The hub keeps what it read in memory for TTL_MS per repo and base (its
// repo_checks.ts, regen.ts); here it is a row of `train_files`, so every
// instance acts on the same file, and none reads it again before TTL_MS. GitHub is read with no transaction open;
// two instances reading at once both write what they read, the newer kept.
//
// What a read comes to, as on the hub:
// - no file on the base: `none`, kept;
// - a file that can't be used (the file's own parse refuses it; here also one over FILE_MAX_BYTES, or not a file):
//   `unusable`, a line logged at most hourly, kept for TTL_MS as a good file is;
// - a file GitHub refused to give: undefined, logged, not kept: the next look reads it again. GitHub not answering
//   throws `GithubUnavailable`, so the job is tried again with the jobs' backoff, as for any read of GitHub.
import type { Service, Tx } from "../area.ts";
import { GithubUnavailable, type TrainGithub } from "./host.ts";
import { warnHourly } from "./warn.ts";

/** How long a base's file is trusted before it is read again (the hub's repo_checks.ts `TTL_MS`, not exported). */
export const TTL_MS = 10 * 60_000;
/**
 * The most of a file the train reads: the hub's largest files (train.json's 50 names of 200 characters in each list)
 * are far under it. The service's own bound, so a team's file costs little to read and parse.
 */
export const FILE_MAX_BYTES = 64 * 1024;

/** One of the repo's files: where it is, how it is read, and the lines the hub logs of it. */
export type FileSpec<T> = {
  path: string;
  /** What the file says, or why it can't be used (thrown). */
  parse(text: string): T;
  /** Keep a successful read beyond this cache's lifetime, in the same transaction. */
  keep?(tx: Tx, repo: string, base: string, value: T | undefined): Promise<void>;
  /** The hub's line for a file it can't use, and for one GitHub didn't give. */
  unusable(repo: string, base: string, why: string): string;
  unread(repo: string, base: string, why: string): string;
};

export type FileRead<T> = { kind: "none" } | { kind: "used"; value: T } | { kind: "unusable"; problem: string };

/** The file at `base` as last read within TTL_MS, else (or when `fresh`) read now; undefined when GitHub refused it. */
export async function repoFile<T>(github: TrainGithub, service: Service, team: string, repo: string, base: string, spec: FileSpec<T>, fresh = false): Promise<FileRead<T> | undefined> {
  const key = repo.toLowerCase();
  const now = service.clock.now();
  const [kept] = await service.db.transaction(team, (tx) => tx<{ read_ms: string; state: string; value: T | null; problem: string | null }[]>`
    select read_ms, state, value, problem from train_files where repo = ${key} and base = ${base} and path = ${spec.path}`);
  if (kept && !fresh && now - Number(kept.read_ms) < TTL_MS) {
    if (kept.state === "used") return { kind: "used", value: kept.value as T };
    return kept.state === "none" ? { kind: "none" } : { kind: "unusable", problem: kept.problem ?? "" };
  }
  let read: FileRead<T>;
  try {
    const file = await github.file(service, team, repo, spec.path, base, FILE_MAX_BYTES);
    if (file === undefined) read = { kind: "none" };
    else if ("refused" in file) read = { kind: "unusable", problem: file.refused };
    else {
      try {
        read = { kind: "used", value: spec.parse(file.text) };
      } catch (why) {
        read = { kind: "unusable", problem: (why as Error).message };
      }
    }
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    const what = (error as Error).message;
    warnHourly(service, `${team} read ${key} ${base} ${spec.path}`, what, spec.unread(repo, base, what));
    return undefined;
  }
  if (read.kind === "unusable") warnHourly(service, `${team} used ${key} ${base} ${spec.path}`, read.problem, spec.unusable(repo, base, read.problem));
  const value = read.kind === "used" ? read.value : null;
  const problem = read.kind === "unusable" ? read.problem : null;
  await service.db.transaction(team, async (tx) => {
    const saved = await tx`
      insert into train_files (repo, base, path, read_ms, state, value, problem) values (${key}, ${base}, ${spec.path}, ${now}, ${read.kind}, ${value}::jsonb, ${problem})
      on conflict (team_id, repo, base, path) do update set read_ms = excluded.read_ms, state = excluded.state, value = excluded.value, problem = excluded.problem
        where train_files.read_ms <= excluded.read_ms returning 1`;
    if (saved.length && read.kind !== "unusable") await spec.keep?.(tx, key, base, read.kind === "used" ? read.value : undefined);
  });
  return read;
}
