// A git host that can't do everything GitHub does, as the train and its reviews read it: the host's own client, with the
// rules of host_rules.ts put where they can't be missed. Whole diffs and patch ids come from git in the bot's checkout, a
// check asked for again counts only once its new result is in, and a merge the host didn't confirm is read back before
// anyone hears of it. What none of these touch goes straight to the client.
import type { ProjectRef } from "../../shared/contracts.ts";
import type { CheckRun } from "./checks.ts";
import { GhError, stablePatchId } from "./github.ts";
import type { GitLogin } from "./host.ts";
import type { HostApi } from "./host_api.ts";
import { awaitReruns, diffsWithGit, landedAs, readsMergeBack, UNEXPECTED_LANDING } from "./host_rules.ts";
import { short } from "./rules.ts";
import type { Train } from "./service.ts";

const isSha = (s: string) => /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(s);
const whyOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The checkouts of `repo` whose git may be asked, each with a bot it is one of, the train's own first. */
function checkouts(t: Train, repo: string): [ProjectRef, GitLogin][] {
  const owner = t.records.train(repo)?.projectRef;
  const projects = [...(owner ? [owner] : []), ...t.host.repoProjects(repo)];
  const out = new Map<string, [ProjectRef, GitLogin]>();
  for (const p of projects) {
    const checkout = t.host.githubRepos(p).find(([r]) => r === repo)?.[1] ?? p;
    const key = `${checkout.machineId}/${checkout.projectId}`;
    if (!out.has(key)) out.set(key, [checkout, { projectRef: p, repo }]);
  }
  return [...out.values()];
}

/** The whole diff of `sha` from the first checkout that has it; throws, with why the last one didn't. */
async function gitDiff(t: Train, repo: string, sha: string, from?: string): Promise<string> {
  let why = "no machine has a checkout of it";
  for (const [checkout, login] of checkouts(t, repo)) {
    if (!t.host.commitDiff) break;
    try {
      return await t.host.commitDiff(checkout, login, sha, from);
    } catch (error) {
      why = whyOf(error);
    }
  }
  throw GhError.failed(`the whole diff of ${repo}@${short(sha)} can't be read from the repo's checkout: ${why}`);
}

/** `client` as the train asks it. */
export function connected(t: Train, client: HostApi): HostApi {
  const patchOf = async (repo: string, sha: string, diff: string) => {
    try {
      return await stablePatchId(diff);
    } catch (error) {
      throw GhError.failed(`the patch id of ${repo}@${short(sha)}: ${whyOf(error)}`);
    }
  };
  const full = (sha: string) => {
    if (!isSha(sha)) throw GhError.failed(`not a full commit SHA: ${[...sha].slice(0, 80).join("")}`);
  };
  const diff = async (repo: string, from: string, sha: string) => {
    full(sha);
    return gitDiff(t, repo, sha.toLowerCase(), (isSha(from) ? from : await client.branchSha(repo, from)).toLowerCase());
  };
  const counted = (repo: string, sha: string, runs: CheckRun[]) => awaitReruns(repo, sha, runs, t.records.askedAgain(repo, sha));
  const over: Partial<HostApi> = {
    diff: (repo, from, sha) => (diffsWithGit(repo) ? diff(repo, from, sha) : client.diff(repo, from, sha)),
    patchIdFrom: async (repo, from, sha) => (diffsWithGit(repo) ? patchOf(repo, sha, await diff(repo, from, sha)) : client.patchIdFrom(repo, from, sha)),
    patchId: async (repo, base, sha) => {
      if (!diffsWithGit(repo)) return client.patchId(repo, base, sha);
      full(sha);
      return patchOf(repo, sha, await diff(repo, await client.branchSha(repo, base), sha));
    },
    commitPatchId: async (repo, sha) => {
      if (!diffsWithGit(repo)) return client.commitPatchId(repo, sha);
      full(sha);
      return patchOf(repo, sha, await gitDiff(t, repo, sha.toLowerCase()));
    },
    checkRuns: async (repo, sha, base) => counted(repo, sha, await client.checkRuns(repo, sha, base)),
    allCheckRuns: async (repo, sha, base) => counted(repo, sha, await client.allCheckRuns(repo, sha, base)),
    merge: async (repo, n, sha, message, method, checkedBase) => {
      const ask = () => client.merge(repo, n, sha, message, method, checkedBase);
      if (!readsMergeBack(repo)) return ask();
      if (!checkedBase) throw GhError.failed("the merge names no base it was checked on");
      const readBack = async () => landedAs(repo, { sha, base: checkedBase.ref }, await client.pull(repo, n));
      let out;
      try {
        out = await ask();
      } catch (error) {
        const landed = await readBack().catch(() => undefined);
        if (landed) return landed;
        throw error;
      }
      if (out.kind === "merged" || out.status === UNEXPECTED_LANDING) return out;
      return (await readBack()) ?? out;
    },
  };
  return new Proxy(client, {
    get(target, key) {
      const own = (over as Record<PropertyKey, unknown>)[key];
      if (own) return own;
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Where a host's client keeps when it asked for a check again, by its own names (hosts/origin_checks.ts
 * `OriginRerequests`): beside the train's own requests, which read it too, and after a restart the same.
 */
export function rerequests(t: Train) {
  return {
    read: async (repo: string, head: string): Promise<ReadonlyMap<string, number>> => t.records.askedAgain(repo, head, "rerequested"),
    record: async (repo: string, head: string, name: string, at: number): Promise<void> => t.records.putAsked(repo, head, [[name, at]], t.nowMs(), "rerequested"),
  };
}
