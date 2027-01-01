// GitCafe and Origin as the train asks them: fleetd's own client for the repo's host (src/hosts/index.ts), its answers
// handed on in the shapes the train reads (./host_api.ts), with the rules of fleetd/hub/train/host_rules put where they
// can't be missed, as the hub's hub/train/connect.ts puts them: whole diffs come from git in the bot's checkout, a check
// asked for again counts only once its new result is in, and a merge the host didn't confirm is read back before anyone
// hears of it. Nothing here knows how a host is asked: that is its client's.
import type { CheckRun } from "fleetd/hub/train/checks";
import { awaitReruns, UNEXPECTED_LANDING } from "fleetd/hub/train/host_rules";
import { type CheckedBase, GhError, type MergeOutcome, type Pull as HostPull, type HostApi } from "fleetd/hub/train/host_types";
import { hostOf } from "fleetd/shared/git_host";
import type { Service } from "../area.ts";
import { type HostClient, hostClient } from "../hosts/index.ts";
import { askedAgain } from "./asked.ts";
import { Conflicts, gitDiff, rebaseByGit } from "./checkout.ts";
import { GithubRateLimited, GithubUnavailable, MergeRefused, type Pull, type TrainGithub } from "./host.ts";
import { type HandedOn, type OnHost, type TrainHost, UNSUPPORTED } from "./host_api.ts";
import type { AfterGithub } from "./watched.ts";

type Reads = Exclude<HandedOn, "diff" | "workflowRun" | "pull" | "openPulls" | "mergedPulls">;

/** The train's methods a client answers as they stand. */
const SAME = [
  "reviewDecision", "branchSha", "recentCommits", "recentPulls", "range", "contains", "commit", "addedFiles", "pullFiles", "fileNames",
  "createBranch", "deleteBranch", "mergeInto", "close", "reopen", "rerunJob", "rerunRun", "workflowFiles", "headPush", "pushes",
  "pushedFiles", "pullEvents", "createLabel", "addLabel", "removeLabel", "labelledPulls", "defaultBranch",
  "rerunFailedJobs", "scheduledRuns", "runJobs", "commitsSince", "compare", "history", "commitFiles", "revertPull",
  "turnOffStrict",
] as const satisfies readonly Reads[];

const isSha = (s: string) => /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(s);
const full = (sha: string): string => {
  if (!isSha(sha)) throw GhError.failed(`not a full commit SHA: ${[...sha].slice(0, 80).join("")}`);
  return sha.toLowerCase();
};

/** A client's failure as the train tells one: its host didn't answer or its limit is spent, or it refused. */
function told(repo: string, error: unknown): unknown {
  if (!(error instanceof GhError) || error.kind !== "unavailable") return error;
  return error.resetMs === undefined ? new GithubUnavailable(error.message) : new GithubRateLimited(error.resetMs, hostOf(repo).name);
}

/** `ask` on the client of `repo`'s host. */
async function on<T>(service: Service, team: string, repo: string, ask: (client: HostApi) => Promise<T>): Promise<T> {
  const client: HostClient = await hostClient(service, team, repo);
  try {
    return await ask(client);
  } catch (error) {
    throw told(repo, error);
  }
}

const pullOf = (p: HostPull): Pull => ({
  ...p,
  head: { ref: p.head.ref, sha: p.head.sha, repo: p.head.repo ?? null },
  created_at: p.created_at ?? undefined,
  mergeable_state: p.mergeable_state ?? undefined,
});

/** `sha`, or the commit the branch `ref` is at. */
const commitAt = async (client: HostApi, repo: string, ref: string) => (isSha(ref) ? ref : await client.branchSha(repo, ref)).toLowerCase();

/** `runs` with each check asked for again still running until its new result is in. */
async function counted(service: Service, team: string, repo: string, sha: string, runs: CheckRun[]): Promise<CheckRun[]> {
  return awaitReruns(repo, sha, runs, await service.db.transaction(team, (tx) => askedAgain(tx, repo, sha)));
}

/** The whole diff of `sha` against its merge base with `base`, a branch or a commit. */
const diff: TrainGithub["diff"] = async (service, team, repo, base, sha) => {
  const head = full(sha);
  return gitDiff(service, team, repo, head, await on(service, team, repo, (client) => commitAt(client, repo, base)));
};

/**
 * The merge, pinned to the head and base it was checked on. What the host didn't confirm is read back first: its own
 * record of the landing stands, and with none the refusal or the failure does.
 */
const merge: TrainGithub["merge"] = async (service, team, repo, n, sha, method, message, checkedBase) => {
  if (!checkedBase) throw GhError.failed("the merge names no base it was checked on");
  const out = await on(service, team, repo, async (client): Promise<MergeOutcome> => {
    const said = message ? ([message.title, message.body] as [string, string]) : await client.squashMessage(repo, await client.pull(repo, n));
    const landed = async () => client.landed?.(repo, n, sha, checkedBase);
    let out: MergeOutcome;
    try {
      out = await client.merge(repo, n, sha, said, method, checkedBase);
    } catch (error) {
      const found = await landed().catch(() => undefined);
      if (found) return found;
      // It may have gone in all the same: nobody merges anything else before the PR says so.
      throw new MergeRefused(repo, 0, error instanceof Error ? error.message : String(error), true);
    }
    if (out.kind === "merged" || out.status === UNEXPECTED_LANDING) return out;
    try {
      return (await landed()) ?? out;
    } catch {
      return { ...out, unclear: true };
    }
  });
  if (out.kind === "merged") return out.sha;
  throw new MergeRefused(repo, out.status, out.message, out.unclear === true);
};

/** The PR's branch rebased onto its base by git, as the host can't: nothing to do where it holds the base's tip. */
const rebase: TrainGithub["rebase"] = async (service, team, repo, pull) => {
  const base = pull.base.ref;
  const head = full(pull.head.sha);
  const tip = await on(service, team, repo, async (client) => {
    const at = await commitAt(client, repo, base);
    return (await client.contains(repo, at, head)) ? undefined : at;
  });
  if (tip === undefined) return { kind: "current" };
  try {
    const sha = await rebaseByGit(service, team, { repo, base, branch: pull.head.ref, head, title: pull.title ?? "" }, tip);
    return sha === head ? { kind: "current" } : { kind: "rebased", sha };
  } catch (error) {
    if (error instanceof Conflicts) return { kind: "conflict" };
    return { kind: "unknown", why: error instanceof Error ? error.message : String(error) };
  }
};

const checkRuns: AfterGithub["checkRuns"] = (service, team, repo, ref, base) =>
  on(service, team, repo, async (client) => {
    const sha = await commitAt(client, repo, ref);
    const branch = base ?? (isSha(ref) ? undefined : ref);
    return counted(service, team, repo, sha, await client.checkRuns(repo, sha, branch));
  });

const same = Object.fromEntries(
  SAME.map((name) => [
    name,
    (service: Service, team: string, repo: string, ...args: unknown[]) =>
      on(service, team, repo, (client) => (client[name] as (repo: string, ...args: unknown[]) => Promise<unknown>).call(client, repo, ...args)),
  ]),
) as OnHost<HostApi, (typeof SAME)[number]>;

const ciConfig = (service: Service, team: string, repo: string, base: string) => on(service, team, repo, (client) => client.ciConfig(repo, base));

const train: TrainGithub = {
  ...same,
  diff,
  merge,
  rebase,
  landed: (service, team, repo, n, sha, base: CheckedBase) => on(service, team, repo, async (client) => client.landed?.(repo, n, sha, base)),
  // With the repo's default branch, which GitHub says in the PR itself and these hosts only of the repo.
  pull: (service, team, repo, n) =>
    on(service, team, repo, async (client) => {
      const [pull, branch] = await Promise.all([client.pull(repo, n), client.defaultBranch(repo)]);
      return pullOf({ ...pull, base: { ...pull.base, repo: { default_branch: branch } } });
    }),
  checks: (service, team, repo, sha, base) =>
    on(service, team, repo, async (client) => {
      const [runs, statuses] = await Promise.all([client.allCheckRuns(repo, sha, base), client.statuses(repo, sha)]);
      return { runs: await counted(service, team, repo, sha, runs), statuses };
    }),
  status: (service, team, repo, sha, state, description) =>
    on(service, team, repo, async (client) => {
      if (state !== "success") throw GhError.failed(`fleetd/train is only ever posted as passed on ${hostOf(repo).name}`);
      await client.postTrainStatus(repo, sha, description);
    }),
  comment: (service, team, repo, n, body, id, ref) =>
    on(service, team, repo, async (client) => {
      const posted = ref ?? id;
      if (posted !== undefined && (await client.editReviewComment(repo, posted, body, n))) return posted;
      return client.postReviewComment(repo, n, body);
    }),
  people: (service, team, repo, numbers) => on(service, team, repo, (client) => client.people(repo, numbers)),
  async required(service, team, repo, base) {
    const c = await ciConfig(service, team, repo, base);
    return { names: c.requiredChecks, complete: c.requiredComplete && c.rules.unread.length === 0 };
  },
  async rules(service, team, repo, base) {
    const { unread, ...rules } = (await ciConfig(service, team, repo, base)).rules;
    return { ...rules, unmet: unread };
  },
  async ciRules(service, team, repo, base) {
    const { disabled, gates, requiredComplete, rules } = await ciConfig(service, team, repo, base);
    // These clients leave the list out of a whole read too, as no workflow file is switched off there; the train takes
    // one left out as not read, which only an incomplete read is.
    const whole = requiredComplete && rules.unread.length === 0;
    return { disabled: disabled ?? (whole ? [] : undefined), waits: gates?.ruled ?? false, runs: gates?.runs ?? [], scans: gates?.scans ?? [], quality: gates?.quality === "on" };
  },
  async commitDiff(service, team, repo, sha) {
    await hostClient(service, team, repo);
    return gitDiff(service, team, repo, full(sha));
  },
  reach: (service, team, repo) =>
    on(service, team, repo, async (client) => {
      if (!(await client.repoExists(repo))) throw new GhError("missing", `${hostOf(repo).name} has no repo ${repo}, or fleetd isn't allowed to see it`);
    }),
  file: (service, team, repo, path, ref, maxBytes) =>
    on(service, team, repo, async (client) => {
      const text = await (isSha(ref) ? client.reviewFile(repo, path, ref) : client.file(repo, path, ref));
      if (text === null) throw new GhError("missing", `${hostOf(repo).name} has no commit ${ref} in ${repo}`);
      if (text === undefined) return undefined;
      const size = Buffer.byteLength(text);
      return size > maxBytes ? { refused: `${path} on ${ref} is ${size} bytes, over the ${maxBytes} the train reads` } : { text };
    }),
  headRuns: (service, team, repo, sha) => on(service, team, repo, (client) => client.shaRuns(repo, sha)),
  // Asked only of a batch's runs, and these hosts have no batches.
  cancelRun: async () => UNSUPPORTED,
  openPull: (service, team, repo, head, base, title, body, draft = false) => on(service, team, repo, (client) => client.openPull(repo, head, base, title, body, draft)),
  openPulls: (service, team, repo) =>
    on(service, team, repo, async (client) =>
      (await client.openPulls(repo)).map((p): Pull => ({
        number: p.number, state: "open", merged: false, draft: p.draft, title: p.title, body: p.body,
        head: { ref: p.head.ref, sha: p.head.sha, repo: p.head.repo ?? null },
        // The list names no base: who needs one reads the PR itself.
        base: { ref: "" }, labels: p.labels.map((name) => ({ name })),
      }))),
  pullsFrom: (service, team, repo, branch) => on(service, team, repo, async (client) => (await client.pullsFor(repo, branch, "all")).map(pullOf)),
  retarget: (service, team, repo, n, base) => on(service, team, repo, (client) => client.editPull(repo, n, [["base", base]])),
  editBody: (service, team, repo, n, body) => on(service, team, repo, (client) => client.editPull(repo, n, [["body", body]])),
  holdActor: (service, team, repo, n) => on(service, team, repo, async (client) => client.labelActor?.(repo, n, "hold")),
  issueComments: (service, team, repo, n, sinceMs) => on(service, team, repo, async (client) => (await client.pullComments?.(repo, n, sinceMs)) ?? []),
  jobLog: (service, team, repo, job, log) => on(service, team, repo, (client) => client["jobLog"](repo, log ?? job)),
  workflowRun: (service, team, repo, run) => on(service, team, repo, (client) => client["workflowRun"](repo, run)),
};

/** The whole adapter: what the train, its watch, the undone-work check, the bisect and the base's rule ask of such a host. */
export const OTHER_HOSTS: TrainHost = {
  train,
  after: {
    ...same,
    checkRuns,
    jobLog: train.jobLog,
    shaRunEvents: (service, team, repo, sha) => on(service, team, repo, (client) => client.shaRunEvents(repo, sha)),
    mergedPulls: (service, team, repo, sinceMs) => on(service, team, repo, (client) => client.mergedPulls(repo, sinceMs)),
    mergedBy: (service, team, repo, n) =>
      on(service, team, repo, async (client) => {
        const by = (await client.pull(repo, n)).merged_by;
        return by ? { login: by.login, type: by.type ?? "" } : undefined;
      }),
  },
  reverts: {
    ...same,
    pull: (service, team, repo, n) =>
      on(service, team, repo, async (client) => {
        const p = await client.pull(repo, n);
        return { base: { ref: p.base.ref }, title: p.title, body: p.body ?? "" };
      }),
  },
  verify: {
    ...same,
    mergedPullsOf: (service, team, repo, sha) => on(service, team, repo, async (client) => (await client.mergedPullsOf(repo, sha)).map((p) => p.number)),
    workflowRun: (service, team, repo, run) =>
      on(service, team, repo, async (client) => {
        const r = await client["workflowRun"](repo, run);
        return "kind" in r ? r : { path: r.path ?? "", head_sha: r.head_sha };
      }),
  },
  upToDate: same,
};
