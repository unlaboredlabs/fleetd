// The train's GitHub (`TrainGithub`, ./host.ts) over the github area's client, as the team's own App: the hub runs
// `gh` on its machine for these, the service calls GitHub's API. Rate limits and retries are the client's; a call
// GitHub didn't answer is `GithubUnavailable` here, so the train tells it from a refusal.
//
// Where the train's git work happens: the PR, its diff (for the patch id, ./patch_id.ts), its checks, the rebase of
// its branch (GitHub's `updatePullRequestBranch` with REBASE, as `gh pr update-branch --rebase` does), the train's
// status and the pinned squash merge are all GitHub's API; nothing needs a checkout.
import { nameOf, ownerOf } from "fleetd/shared/git_host";
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import type { ChangedFile, MergeMethod, PullTimes, RunJob, WorkflowRun } from "fleetd/hub/train/host_types";
import { type Known, remember } from "fleetd/hub/train/other_ci";
import { type Author, isAppAuthor, peopleQuery } from "fleetd/hub/reviews/people_rules";
import { parseMs } from "fleetd/hub/store/time";
import type { MergeFile } from "fleetd/hub/train/merge_rules";
import { type UpToDateGithub, upToDateFrom, withoutUpToDate } from "./up_to_date.ts";
import { TRAIN_CONTEXT, TRAIN_MARK } from "fleetd/hub/train/text";
import { perInstance, type Service } from "../area.ts";
import { FetchRefused, guardedFetch } from "../artifacts/fetch.ts";
import type { At } from "../github/login.ts";
import { DEPS } from "../github/deps.ts";
import { BODY_MAX_BYTES } from "../github/client.ts";
import { type Auth, forRepo, type Github, GithubError, NoLogin, rateLimitedUntil, unanswered, whole } from "../github/index.ts";
import { changed, kept, KEPT_MS } from "../github/told.ts";
import type { Full } from "../github/unsupported.ts";
import { type BranchMerge, type BranchUpdate, GithubRateLimited, GithubSignedOut, GithubUnavailable, type HeadRun, type Pull, QUALITY_PATH, type RepoFile, requiredOf, type TrainGithub, UNREAD_WORKFLOW } from "./host.ts";
import { type ClosedPull, MERGED_PAGE, MERGED_PAGES, merged } from "fleetd/hub/work/landing_rules";
import { DEPTH, type Version } from "fleetd/hub/train/reverts";
import type { AfterGithub, MergedBy } from "./watched.ts";
import { type RevertsGithub } from "./reverts.ts";
import type { VerifyGithub } from "./verify.ts";
import { latest } from "./reruns.ts";
import { keepRequirements } from "./records.ts";
import { loginChanged } from "./wake.ts";

/** How long the checks a base requires are kept (./merge.ts keeps its rules as long). */
const REQUIRED_TTL_MS = 10 * 60_000;

const METHODS: MergeMethod[] = ["squash", "rebase", "merge"];
/** The most workflow files the train reads of a repo, and the longest it reads: a team's input, bounded. */
const WORKFLOWS_MAX = 64;
const WORKFLOW_MAX_CHARS = 512 * 1024;

/** GitHub for `repo` as the team's App; undefined when the team has none, or it isn't installed there. */
export type Open = (service: Service, team: string, repo: string) => Promise<At | undefined>;

/** The hub's classic protection query (its train/github.ts `CLASSIC_RULE`), the fields its approval rules read. */
const CLASSIC_RULE =
  "query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { " +
  "branchProtectionRule { requiresApprovingReviews requiredApprovingReviewCount requiresCodeOwnerReviews dismissesStaleReviews requireLastPushApproval requiresStrictStatusChecks } } } }";

const DECISION = `query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { reviewDecision } } }`;

// A close job can restart after posting but before closing the draft. Look newest first.
const DRAFT_COMMENTS = `query($owner: String!, $name: String!, $n: Int!, $before: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $n) { comments(last: 100, before: $before) {
    nodes { body viewerDidAuthor author { login __typename } } pageInfo { hasPreviousPage startCursor }
  } } }
}`;

async function postedLanding(g: Github, auth: Auth, repo: string, n: number, body: string): Promise<boolean> {
  type Comments = {
    nodes: { body: string; viewerDidAuthor: boolean; author: Author }[];
    pageInfo: { hasPreviousPage: boolean; startCursor?: string };
  };
  let before: string | undefined;
  for (;;) {
    const data = await g.graphql(DRAFT_COMMENTS, { owner: ownerOf(repo), name: nameOf(repo), n, before }, auth, () => {
      throw new Error("GitHub returned incomplete draft comments");
    }) as { repository: { pullRequest: { comments: Comments } } };
    const { nodes, pageInfo } = data.repository.pullRequest.comments;
    if (nodes.some((c) => c.body === body && (c.viewerDidAuthor || isAppAuthor(c.author, DEPS.app?.slug)))) return true;
    if (pageInfo.hasPreviousPage === false) return false;
    if (!pageInfo.startCursor || pageInfo.startCursor === before) throw new Error("GitHub omitted the draft comments cursor");
    before = pageInfo.startCursor;
  }
}

/** A commit's workflow files with their texts, in one call: over REST it is one for the folder and one for each file. */
const WORKFLOWS = `query($owner: String!, $name: String!, $at: String!) { repository(owner: $owner, name: $name) { object(expression: $at) {
  ... on Tree { entries { name type mode object { ... on Blob { text isTruncated } } } }
} } }`;
type WorkflowEntry = { name: string; type: string; mode: number; object?: { text?: string | null; isTruncated?: boolean } | null };
const WORKFLOWS_DIR = ".github/workflows";
/** The git file mode of a symbolic link. */
const SYMLINK = 0o120000;

const UPDATE = `mutation($id: ID!, $head: GitObjectID, $method: PullRequestBranchUpdateMethod) {
  updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $head, updateMethod: $method }) { pullRequest { headRefOid } }
}`;

const absent = (error: unknown, status: number) => error instanceof GithubError && error.status === status;
/**
 * A private repo on a free plan: GitHub has no rules or protection for it ("Upgrade to GitHub Pro or make this
 * repository public to enable this feature"), so nothing is required, never unknown. Any other 403 (a permission the
 * App lacks) still is.
 */
export const noPlan = (error: unknown) => absent(error, 403) && /upgrade to github pro|make this repository public/i.test((error as Error).message);
const SHA = /^[0-9a-f]{40}$/i;
/** Two commits compared: their merge base, and the commits since it when all are listed. */
type Compare = { base?: string; commits?: string[] };
/** GitHub's comparison of two commits, the fields `pushedFiles` reads. */
type Compared = {
  commits?: { parents?: { sha: string }[] }[];
  total_commits?: number;
  files?: { filename: string; previous_filename?: string; status?: string; sha?: string | null }[];
};

const TEAM_APP: Open = (service, team, repo) => forRepo(service, team, repo);

/** GitHub's rate limit spent, or no login to ask as: GitHub answered nothing of what was asked. Undefined for any other error. */
function notAsked(error: unknown): GithubUnavailable | undefined {
  if (error instanceof NoLogin) return new GithubSignedOut(error.message, { cause: error });
  const until = rateLimitedUntil(error);
  return until === undefined ? undefined : new GithubRateLimited(until);
}

/**
 * `github` whose every call throws `notAsked`'s error at once: not a `GithubError`, so no read that takes a 403 or a
 * 404 for "none" (no protection, no such file) takes a spent limit or a missing login for one, and nothing the train
 * learns from it (the base's rules, kept for minutes) is read wrong while GitHub waits.
 */
function waitsOnLimits(github: Github): Github {
  return new Proxy(github, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out: unknown = value.apply(target, args);
        if (!(out instanceof Promise)) return out;
        return out.catch((error: unknown) => {
          throw notAsked(error) ?? error;
        });
      };
    },
  });
}

/**
 * One call as the team's App on `repo`: GitHub not answering is `GithubUnavailable`, its rate limit spent
 * `GithubRateLimited` and no login to ask as `GithubSignedOut` (never a refusal of the PR: the train waits), anything
 * else its refusal.
 */
export const caller =
  (open: Open) =>
  async <T>(service: Service, team: string, repo: string, work: (github: Github, auth: Auth) => Promise<T>): Promise<T> => {
    try {
      const at = await open(service, team, repo);
      if (!at) throw new Error(`the workspace's GitHub App isn't installed on ${repo}`);
      const result = await work(waitsOnLimits(at.github), at.auth);
      if (at.loginAccepted?.()) await loginChanged(service, team);
      return result;
    } catch (error) {
      const not = error instanceof GithubUnavailable ? error : notAsked(error);
      if (not instanceof GithubSignedOut) {
        await loginChanged(service, team, repo, not.cause instanceof NoLogin ? not.cause : undefined);
        // Wait a minute for sign-in, without counting failed jobs or backing off to an hour.
        throw Object.assign(not, { retryAtMs: service.clock.now() + 60_000 });
      }
      if (not) throw not;
      if (unanswered(error)) throw new GithubUnavailable((error as Error).message);
      throw error;
    }
  };

/** How long a job's log may take from where GitHub keeps it, start to end. */
const LOG_MS = 30_000;

/**
 * The log of Actions job `job`. GitHub's API answers with a 302 to a signed address on another host, good for a minute.
 * Whoever holds that address reads the log, so it goes in no error or log line; the request to it carries no token and
 * no header of ours. It must be public and https (http only beside a GitHub on http: a test's), and a redirect from it
 * isn't followed. Any other answer is an error, never an empty log, which would read as a log that names no test.
 */
async function readJobLog(service: Service, team: string, repo: string, job: number, github: Github, auth: Auth): Promise<string> {
  const answer = await github.send("GET", `${github.endpoints.api}/repos/${repo}/actions/jobs/${job}/logs`, { auth, reads: true });
  const where = answer.status === 302 ? answer.headers.get("location") : null;
  if (!where) {
    if (answer.status < 300) throw new Error(`GitHub answered ${answer.status} without the log's address`);
    const message = (answer.body as { message?: unknown } | null)?.message;
    throw new GithubError(`GitHub refused (${answer.status}): ${typeof message === "string" && message !== "" ? message : `HTTP ${answer.status}`}`, answer.status);
  }
  if (!where.startsWith("https://") && !github.endpoints.api.startsWith("http://")) throw new Error("the log's address isn't https");
  let log: Awaited<ReturnType<typeof guardedFetch>>;
  try {
    // Its own lane: the address dies in a minute, so it doesn't wait behind the team's other fetches.
    log = await guardedFetch(service, where, { team, lane: "job-log", timeoutMs: LOG_MS, maxBytes: BODY_MAX_BYTES });
  } catch (error) {
    const reason = error instanceof FetchRefused ? error.reason : "unreachable";
    // Without the cause, which may hold the address.
    throw new Error(reason === "too_large" ? `the log is over ${BODY_MAX_BYTES >> 20} MiB: fleetd doesn't read it whole` : `the log's host couldn't be read (${reason})`);
  }
  if (log.status !== 200) throw new Error(`the log's host answered ${log.status}`);
  return new TextDecoder().decode(log.body);
}

/** Per team and repo, every report this instance has read (the hub's other_ci.ts `remember`), until it restarts. */
const reported = perInstance(() => new Map<string, Known>());
export function reportedOn(service: Service, team: string, repo: string): Known {
  const key = `${team}\u0000${repo.toLowerCase()}`;
  const known = reported(service).get(key) ?? (new Map() as Known);
  reported(service).set(key, known);
  return known;
}

/** The train's GitHub through `open`: the team's App (`forRepo`) by default. */
export function trainGithub(open: Open = TEAM_APP, trainAppId = DEPS.app?.appId, appSlug = DEPS.app?.slug): Full<TrainGithub> {
  const call = caller(open);
  const pushes: TrainGithub["pushes"] = (service, team, repo, branch) =>
    call(service, team, repo, async (g, auth) => {
      const list = (await g.rest("GET", `/repos/${repo}/activity?${branch === undefined ? "" : `ref=${encodeURIComponent(`refs/heads/${branch}`)}&`}per_page=100`, { auth, reads: true })) as { ref?: unknown; before?: unknown; after?: unknown; timestamp?: unknown }[] | null;
      if (!Array.isArray(list)) throw new Error(`GitHub's answer for ${repo}'s pushes wasn't a list`);
      const listed = list.flatMap((a) => {
        const [sha, before, at] = [String(a.after).toLowerCase(), String(a.before).toLowerCase(), Date.parse(String(a.timestamp))];
        // One with no commit after it took the branch away.
        if (Number.isNaN(at) || !/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(sha)) return [];
        const push = { sha, at, branch: branch ?? String(a.ref).replace(/^refs\/heads\//, "") };
        return [/^0+$/.test(before) ? push : { ...push, before }];
      });
      return { pushes: listed, more: list.length >= 100 };
    });
  /** Two commits compared: where they part, and the second's commits since, when GitHub lists them all. Kept for every instance between two shas, whose answer never changes. */
  const compared = (service: Service, team: string, repo: string, from: string, to: string) =>
    kept<Compare>(service, team, repo, `compare:${from}...${to}`.toLowerCase(), KEPT_MS, () =>
      call(service, team, repo, async (g, auth) => {
        const c = (await g.rest("GET", `/repos/${repo}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`, { auth, reads: true })) as {
          merge_base_commit?: { sha?: unknown };
          commits?: { sha: string }[];
          total_commits?: number;
        } | null;
        const all = Array.isArray(c?.commits) && c.commits.length === c.total_commits;
        return {
          ...(typeof c?.merge_base_commit?.sha === "string" ? { base: c.merge_base_commit.sha.toLowerCase() } : {}),
          ...(all ? { commits: c.commits!.map((x) => x.sha.toLowerCase()) } : {}),
        };
      }),
      (c) => c.base !== undefined && SHA.test(from) && SHA.test(to),
    );
  /** The service's own change to a PR: what was kept of it is no answer any more, before GitHub's webhook says so. */
  const changes = async (service: Service, team: string, repo: string, n: number, work: (github: Github, auth: Auth) => Promise<unknown>): Promise<void> => {
    await call(service, team, repo, work);
    await service.db.transaction(team, (tx) => changed(tx, repo, n, service.clock.now()));
  };
  return {
    pull: (service, team, repo, n) => call(service, team, repo, async (g, auth) => {
      const pull = await g.rest("GET", `/repos/${repo}/pulls/${n}`, { auth, reads: true }) as Pull;
      // GitHub reports the bot account's id in merged_by, not the App installation or App id.
      if (pull?.merged && appSlug && pull.merged_by?.type === "Bot" && pull.merged_by.login.toLowerCase() === `${appSlug}[bot]`) {
        // A temporary lookup failure must retry the read before the train consumes the attempt.
        const bot = await g.rest("GET", `/users/${encodeURIComponent(pull.merged_by.login)}`, { auth, reads: true }).catch((error) => {
          if (absent(error, 404) || absent(error, 403)) return {};
          throw error;
        }) as { id?: number } | null;
        if (!bot) throw new GithubUnavailable("GitHub didn't return the App's bot account");
        if (bot.id && Number.isSafeInteger(bot.id) && bot.id > 0) pull.trainBotId = bot.id;
      }
      return pull;
    }),
    diff: (service, team, repo, base, sha) => call(service, team, repo, (g, auth) => g.text(`/repos/${repo}/compare/${encodeURIComponent(base)}...${sha}`, "application/vnd.github.diff", { auth, reads: true })),
    checkSuites: (service, team, repo, sha) =>
      call(service, team, repo, (g, auth) => g.rest("GET", `/repos/${repo}/commits/${sha}/check-suites?per_page=100`, { auth, reads: true })),
    checks: (service, team, repo, sha, _base, complete = false) =>
      call(service, team, repo, async (g, auth) => {
        const runs = (await g.pages(`/repos/${repo}/commits/${sha}/check-runs`, { auth, reads: true, complete }, "check_runs")) as CheckRun[];
        const combined = complete
          ? { sha, statuses: await g.pages(`/repos/${repo}/commits/${sha}/status`, { auth, reads: true, complete, expectedSha: sha }, "statuses") as CommitStatus[] }
          : (await g.rest("GET", `/repos/${repo}/commits/${sha}/status?per_page=100`, { auth, reads: true })) as { sha?: string; statuses?: CommitStatus[] } | null;
        if (!Array.isArray(combined?.statuses)) throw new Error(`GitHub's answer for ${repo}'s statuses on ${sha} had no list`);
        const shown = { runs, statuses: combined.statuses };
        remember(reportedOn(service, team, repo), sha, { ...shown, sha: combined.sha });
        return shown;
      }),
    rebase: (service, team, repo, pull, merge = false) =>
      call(service, team, repo, async (g, auth): Promise<BranchUpdate> => {
        if (pull.mergeable_state === "dirty") return { kind: "conflict" };
        // GitHub still working out whether it conflicts (a PR just opened, say) says so as it refuses the update.
        // Behind its base whatever the base's protection says (GitHub's `behind` is only for bases that require it):
        // the commits the base gained since the branch's merge base, as `gh pr update-branch` decides.
        const compared = (await g.rest("GET", `/repos/${repo}/compare/${encodeURIComponent(pull.head.sha)}...${encodeURIComponent(pull.base.ref)}`, { auth, reads: true })) as { ahead_by?: number } | null;
        if (compared?.ahead_by === undefined) return { kind: "unknown" };
        if (compared.ahead_by === 0) return { kind: "current" };
        // A branch GitHub can't rebase (merge commits in it) gets its base merged in, as the train squashes it anyway.
        const update = async (method: "MERGE" | "REBASE"): Promise<BranchUpdate> => {
          const out = (await g.graphql(UPDATE, { id: pull.node_id, head: pull.head.sha, method }, auth)) as { updatePullRequestBranch?: { pullRequest?: { headRefOid?: string } } } | null;
          const sha = out?.updatePullRequestBranch?.pullRequest?.headRefOid;
          return sha ? { kind: "rebased", sha: sha.toLowerCase() } : { kind: "unknown" };
        };
        const conflict = (error: unknown) => error instanceof GithubError && /conflict/i.test(error.message);
        if (merge || pull.rebaseable === false) {
          try {
            return await update("MERGE");
          } catch (error) {
            if (conflict(error)) return { kind: "conflict" };
            throw error;
          }
        }
        try {
          return await update("REBASE");
        } catch (error) {
          // GitHub's refusal of a rebase it can't do (its `rebaseable` not yet worked out when the PR was read, or
          // wrong), as the hub's `gh pr update-branch` reads it: a conflict goes back, any other gets the base merged in.
          if (conflict(error)) return { kind: "conflict" };
          if (!(error instanceof GithubError) || unanswered(error)) throw error;
          try {
            return await update("MERGE");
          } catch (again) {
            if (conflict(again)) return { kind: "conflict" };
            throw again;
          }
        }
      }),
    status: (service, team, repo, sha, state, description) => call(service, team, repo, (g, auth) => g.postStatus(repo, sha, { state, context: TRAIN_CONTEXT, description }, auth)),
    comment: (service, team, repo, n, body, id) =>
      call(service, team, repo, async (g, auth) => {
        if (id !== undefined) {
          try {
            await g.rest("PATCH", `/repos/${repo}/issues/comments/${id}`, { auth, body: { body } });
            return id;
          } catch (error) {
            // Someone deleted it: a new one.
            if (!(error instanceof GithubError && error.status === 404)) throw error;
          }
        }
        const made = (await g.rest("POST", `/repos/${repo}/issues/${n}/comments`, { auth, body: { body } })) as { id?: unknown } | null;
        if (typeof made?.id !== "number") throw new Error("GitHub's answer to the review comment had no id");
        return made.id;
      }),
    people: (service, team, repo, numbers, before) =>
      call(service, team, repo, (g, auth) => {
        return g.graphql(peopleQuery(numbers, !!before), { owner: ownerOf(repo), name: nameOf(repo), ...before }, auth);
      }),
    required: (service, team, repo, base, fresh = false) =>
      // Kept for every instance once read whole (as the base's rules, ./merge.ts `RULES_TTL_MS`), until a merge is refused.
      kept(service, team, repo, requiredOf(base), fresh ? 0 : REQUIRED_TTL_MS, () => call(service, team, repo, async (g, auth) => {
        // A successful empty answer clears that source. An unread one adds its last known checks,
        // but never lets the train narrow the set of runs it waits for.
        // Persist whichever side answered before propagating a failed refresh for the job to retry.
        let failure: unknown;
        type Check = { context?: string; integration_id?: number | null; app_id?: number | null };
        type Classic = { contexts?: string[]; checks?: Check[] };
        const sources: { name: string; appId: number }[] = [];
        const namesOf = (checks: Check[]) => checks.flatMap(({ context, integration_id, app_id }) => {
          if (!context) return [];
          const appId = integration_id ?? app_id;
          // The train posts its own status only after CI passes. A different App can require a real job of that name.
          if (appId && appId > 0 && !(context === TRAIN_CONTEXT && appId === trainAppId)) sources.push({ name: context, appId });
          return [context];
        });
        const classicOf = (p?: Classic | null) => Array.isArray(p?.contexts) || Array.isArray(p?.checks)
          ? [...(p?.contexts ?? []), ...namesOf(p?.checks ?? [])] : undefined;
        let ruleChecks: string[] | undefined;
        let classicChecks: string[] | undefined;
        try {
          const rules = (await g.pages(`/repos/${repo}/rules/branches/${encodeURIComponent(base)}`, { auth, reads: true, complete: true })) as
            { type?: string; parameters?: { required_status_checks?: Check[] } }[];
          ruleChecks = namesOf(rules.flatMap((r) => r.type === "required_status_checks" ? r.parameters?.required_status_checks ?? [] : []));
        } catch (error) {
          if (noPlan(error)) ruleChecks = [];
          else if (error instanceof GithubRateLimited) throw error;
          else if (!absent(error, 404) && !absent(error, 403)) failure = error;
        }
        try {
          classicChecks = classicOf(await g.rest("GET", `/repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`, { auth, reads: true }) as Classic | null);
        } catch (error) {
          // No protection on the branch, or none its plan has: nothing it requires.
          if (absent(error, 404) || noPlan(error)) classicChecks = [];
          else if (!absent(error, 403)) failure ??= error;
          else {
            // That endpoint takes a repo admin's permission, which the App hasn't: the branch itself names them too.
            try {
              const b = (await g.rest("GET", `/repos/${repo}/branches/${encodeURIComponent(base)}`, { auth, reads: true })) as {
                protected?: boolean;
                protection?: { required_status_checks?: Classic };
              } | null;
              classicChecks = classicOf(b?.protection?.required_status_checks) ?? (b?.protected === false ? [] : undefined);
            } catch (error) {
              if (!absent(error, 403) && !absent(error, 404)) failure ??= error;
            }
          }
        }
        if (failure && !ruleChecks && !classicChecks) throw failure;
        const known = await service.db.transaction(team, (tx) => keepRequirements(tx, repo, base, {
          ...(ruleChecks && { ruleChecks }), ...(classicChecks && { classicChecks }),
        }));
        if (failure) throw failure;
        const names = new Set([...(known.ruleChecks ?? []), ...(known.classicChecks ?? [])]);
        return { names: [...names], complete: ruleChecks !== undefined && classicChecks !== undefined, ...(sources.length && { sources }) };
      }), (r) => r.complete),
    rules: (service, team, repo, base) =>
      call(service, team, repo, async (g, auth) => {
        // The hub's `rulesFromAnswers`: a ruleset's pull request rule, or the base's classic protection, read through
        // GraphQL (`branchProtectionRule`), which the App can read where the REST endpoint needs a repo admin's
        // permission. Approvals required, or code owners' reviews, both hold a PR for a person. The merge method is
        // the first of squash, rebase and merge that every ruleset and the repo's settings allow.
        let approval = false;
        let dismissStale = false;
        const allowed: string[][] = [];
        // Where the base requires branches up to date (the hub's up_to_date.ts `upToDateFrom`), and whether the App
        // administers the repo, so may edit that rule.
        let rulesRead: unknown;
        let classicRead: unknown;
        let admin = false;
        try {
          const rules = (await g.rest("GET", `/repos/${repo}/rules/branches/${encodeURIComponent(base)}`, { auth, reads: true })) as
            | {
                type?: string;
                parameters?: { required_approving_review_count?: number; require_code_owner_review?: boolean; dismiss_stale_reviews_on_push?: boolean; require_last_push_approval?: boolean; allowed_merge_methods?: string[] };
              }[]
            | null;
          rulesRead = rules;
          for (const r of rules ?? []) {
            if (r.type !== "pull_request") continue;
            const p = r.parameters ?? {};
            if ((p.required_approving_review_count ?? 0) > 0 || p.require_code_owner_review === true) approval = true;
            if (p.dismiss_stale_reviews_on_push === true || p.require_last_push_approval === true) dismissStale = true;
            if (Array.isArray(p.allowed_merge_methods)) allowed.push(p.allowed_merge_methods);
          }
        } catch (error) {
          if (!(error instanceof GithubError && (error.status === 404 || error.status === 403))) throw error;
        }
        try {
          const out = (await g.graphql(CLASSIC_RULE, { owner: ownerOf(repo), name: nameOf(repo), ref: `refs/heads/${base}` }, auth)) as {
            repository?: {
              ref?: {
                branchProtectionRule?: {
                  requiresApprovingReviews?: boolean;
                  requiredApprovingReviewCount?: number | null;
                  requiresCodeOwnerReviews?: boolean;
                  dismissesStaleReviews?: boolean;
                  requireLastPushApproval?: boolean;
                } | null;
              } | null;
            };
          } | null;
          const c = out?.repository?.ref?.branchProtectionRule;
          classicRead = c;
          // `requiresApprovingReviews` alone is "a pull request is required": its count may be 0, which asks for no approval.
          if (c && ((c.requiresApprovingReviews === true && (c.requiredApprovingReviewCount ?? 0) > 0) || c.requiresCodeOwnerReviews === true)) approval = true;
          if (c && (c.dismissesStaleReviews === true || c.requireLastPushApproval === true)) dismissStale = true;
        } catch (error) {
          if (!(error instanceof GithubError && !unanswered(error))) throw error;
        }
        try {
          const r = (await g.rest("GET", `/repos/${repo}`, { auth, reads: true })) as Record<string, unknown> | null;
          if (r) allowed.push(METHODS.filter((m) => r[m === "merge" ? "allow_merge_commit" : `allow_${m}_merge`] !== false));
          admin = (r?.permissions as { admin?: unknown } | undefined)?.admin === true;
        } catch (error) {
          if (!(error instanceof GithubError && !unanswered(error))) throw error;
        }
        // None allowed is GitHub's to refuse: the train asks for a squash, as before.
        const method = METHODS.find((m) => allowed.every((list) => list.includes(m))) ?? "squash";
        return { approval, dismissStale, method, upToDate: upToDateFrom(rulesRead, classicRead), admin };
      }),
    reviewDecision: (service, team, repo, n) =>
      call(service, team, repo, async (g, auth) => {
        const out = (await g.graphql(DECISION, { owner: ownerOf(repo), name: nameOf(repo), n }, auth)) as { repository?: { pullRequest?: { reviewDecision?: string | null } } } | null;
        return out?.repository?.pullRequest?.reviewDecision ?? undefined;
      }),
    branchSha: (service, team, repo, ref) =>
      call(service, team, repo, async (g, auth) => {
        const r = (await g.rest("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(ref)}`, { auth, reads: true })) as { object?: { sha?: unknown } } | null;
        if (typeof r?.object?.sha !== "string") throw new Error(`GitHub's answer for ${repo}'s branch ${ref} had no commit`);
        return r.object.sha.toLowerCase();
      }),
    recentCommits: (service, team, repo, ref, count) =>
      call(service, team, repo, async (g, auth) => {
        const r = (await g.rest("GET", `/repos/${repo}/commits?sha=${encodeURIComponent(ref)}&per_page=${count}`, { auth, reads: true })) as { sha?: unknown }[] | null;
        if (!Array.isArray(r) || !r.every((c) => typeof c?.sha === "string")) throw new Error(`GitHub's answer for ${repo}'s commits on ${ref} wasn't a list of commits`);
        return r.map((c) => String(c.sha).toLowerCase());
      }),
    recentPulls: (service, team, repo) =>
      call(service, team, repo, async (g, auth) => {
        const pulls = (await g.rest("GET", `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`, { auth, reads: true })) as PullTimes[] | null;
        if (!Array.isArray(pulls)) throw new Error(`GitHub's answer for ${repo}'s pull requests wasn't a list`);
        return { pulls, more: pulls.length >= 100 };
      }),
    range: async (service, team, repo, from, head) => {
      const c = await compared(service, team, repo, from, head);
      return c.base === undefined || c.commits === undefined ? undefined : { base: c.base, commits: c.commits };
    },
    contains: async (service, team, repo, ancestor, sha) => {
      const c = await compared(service, team, repo, ancestor, sha);
      if (c.base === undefined) throw new Error(`GitHub's comparison of ${ancestor} and ${sha} in ${repo} had no merge base`);
      return c.base === ancestor.toLowerCase();
    },
    commit: (service, team, repo, sha) =>
      call(service, team, repo, async (g, auth) => {
        const c = (await g.rest("GET", `/repos/${repo}/git/commits/${encodeURIComponent(sha)}`, { auth, reads: true })) as { tree?: { sha?: unknown }; parents?: unknown } | null;
        if (typeof c?.tree?.sha !== "string" || !Array.isArray(c.parents)) throw new Error(`GitHub's answer for the commit ${sha} in ${repo} had no tree or parents`);
        return { tree: c.tree.sha.toLowerCase(), parents: (c.parents as { sha?: unknown }[]).map((p) => String(p?.sha).toLowerCase()) };
      }),
    commitDiff: (service, team, repo, sha) => call(service, team, repo, (g, auth) => g.text(`/repos/${repo}/commits/${sha}`, "application/vnd.github.diff", { auth, reads: true })),
    reach: (service, team, repo) => call(service, team, repo, async (g, auth) => void (await g.rest("GET", `/repos/${repo}`, { auth, reads: true }))),
    file: (service, team, repo, path, ref, maxBytes) =>
      call(service, team, repo, async (g, auth): Promise<RepoFile | undefined> => {
        // The contents API's JSON, whose `size` comes before the content is used: GitHub leaves the content out of a
        // file over 1 MB, so the answer stays small whatever the repo commits there.
        const at = `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`;
        let found: unknown;
        try {
          found = await g.rest("GET", at, { auth, reads: true });
        } catch (error) {
          if (error instanceof GithubError && error.status === 404) return undefined;
          throw error;
        }
        const f = found as { type?: unknown; size?: unknown; encoding?: unknown; content?: unknown } | null;
        if (Array.isArray(found) || f?.type !== "file") return { refused: `${path} on ${ref} is not a file` };
        const size = typeof f.size === "number" ? f.size : Number.POSITIVE_INFINITY;
        if (size > maxBytes) return { refused: `${path} on ${ref} is ${size} bytes, over the ${maxBytes} the train reads` };
        if (f.encoding !== "base64" || typeof f.content !== "string") return { refused: `${path} on ${ref} came in an unexpected shape` };
        return { text: Buffer.from(f.content, "base64").toString("utf8") };
      }),
    addedFiles: (service, team, repo, n) =>
      call(service, team, repo, async (g, auth) => {
        const files = (await g.pages(`/repos/${repo}/pulls/${n}/files`, { auth, reads: true }, undefined, 30)) as { filename?: unknown; status?: unknown }[];
        return files.filter((f) => f.status === "added" && typeof f.filename === "string").map((f) => f.filename as string);
      }),
    pullFiles: (service, team, repo, n) =>
      call(service, team, repo, async (g, auth) => {
        const files = (await g.pages(`/repos/${repo}/pulls/${n}/files`, { auth, reads: true }, undefined, 30)) as { filename?: unknown; previous_filename?: unknown; status?: unknown; patch?: unknown }[];
        // GitHub lists 3,000 at most: a list that long may be cut, so it decides nothing.
        if (files.length >= 3000) return undefined;
        return files
          .filter((f) => typeof f.filename === "string")
          .map((f) => {
            const file: MergeFile = { path: f.filename as string, status: typeof f.status === "string" ? f.status : "modified" };
            if (typeof f.previous_filename === "string") file.previousPath = f.previous_filename;
            if (typeof f.patch === "string") file.patch = f.patch;
            return file;
          });
      }),
    fileNames: (service, team, repo, rawDir, ref) =>
      call(service, team, repo, async (g, auth) => {
        const dir = rawDir.replace(/\/+$/, "");
        let listed: unknown;
        try {
          listed = await g.rest("GET", `/repos/${repo}/contents/${dir.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, { auth, reads: true });
        } catch (error) {
          if (error instanceof GithubError && error.status === 404) return [];
          throw error;
        }
        if (!Array.isArray(listed)) throw new Error(`${dir} on ${ref} is not a directory`);
        return (listed as { name?: unknown; type?: unknown }[]).filter((e) => e.type === "file" && typeof e.name === "string").map((e) => e.name as string);
      }),
    merge: (service, team, repo, n, sha, method, message) =>
      call(service, team, repo, (g, auth) =>
        g.merge(repo, n, { sha, method, ...(message && method === "squash" ? { title: message.title } : {}), ...(message && method !== "rebase" ? { message: message.body } : {}) }, auth),
      ),
    createBranch: (service, team, repo, branch, sha) =>
      call(service, team, repo, async (g, auth) => void (await g.rest("POST", `/repos/${repo}/git/refs`, { auth, body: { ref: `refs/heads/${branch}`, sha } }))),
    deleteBranch: (service, team, repo, branch) =>
      call(service, team, repo, async (g, auth) => {
        try {
          await g.rest("DELETE", `/repos/${repo}/git/refs/heads/${branch}`, { auth });
        } catch (error) {
          if (!(error instanceof GithubError && (error.status === 404 || error.status === 422))) throw error;
        }
      }),
    mergeInto: (service, team, repo, branch, sha, message) =>
      call(service, team, repo, async (g, auth): Promise<BranchMerge> => {
        let out: { sha?: unknown } | null;
        try {
          out = (await g.rest("POST", `/repos/${repo}/merges`, { auth, body: { base: branch, head: sha, commit_message: message } })) as { sha?: unknown } | null;
        } catch (error) {
          if (error instanceof GithubError && error.status === 409) return { kind: "conflict" };
          throw error;
        }
        // 204: the branch already has it.
        if (out === null) return { kind: "nothing" };
        if (typeof out.sha !== "string") throw new Error(`merging into ${branch} returned no sha`);
        return { kind: "merged", sha: out.sha.toLowerCase() };
      }),
    openPull: (service, team, repo, head, base, title, body, draft) =>
      call(service, team, repo, async (g, auth) => {
        const made = (await g.rest("POST", `/repos/${repo}/pulls`, { auth, body: { head, base, title, body, ...(draft && { draft }) } })) as { number?: unknown } | null;
        if (typeof made?.number !== "number") throw new Error(`GitHub's answer to the PR on ${repo} had no number`);
        return made.number;
      }),
    reopen: (service, team, repo, n) => changes(service, team, repo, n, (g, auth) => g.rest("PATCH", `/repos/${repo}/pulls/${n}`, { auth, body: { state: "open" } })),
    close: (service, team, repo, n, comment) =>
      changes(service, team, repo, n, async (g, auth) => {
        const body = `${comment}\n\n${TRAIN_MARK}`;
        if (!comment.startsWith("Landed as ") || !(await postedLanding(g, auth, repo, n, body))) {
          await g.rest("POST", `/repos/${repo}/issues/${n}/comments`, { auth, body: { body } });
        }
        await g.rest("PATCH", `/repos/${repo}/pulls/${n}`, { auth, body: { state: "closed" } });
      }),
    rerunJob: (service, team, repo, job) => call(service, team, repo, async (g, auth) => void (await g.rest("POST", `/repos/${repo}/actions/jobs/${job}/rerun`, { auth }))),
    rerunRun: (service, team, repo, run) => call(service, team, repo, async (g, auth) => void (await g.rest("POST", `/repos/${repo}/actions/runs/${run}/rerun`, { auth }))),
    cancelRun: (service, team, repo, run) =>
      call(service, team, repo, async (g, auth) => {
        try {
          await g.rest("POST", `/repos/${repo}/actions/runs/${run}/cancel`, { auth });
        } catch (error) {
          // It ended before the cancel came.
          if (!(error instanceof GithubError && error.status === 409)) throw error;
        }
      }),
    workflowRun: (service, team, repo, run) =>
      call(service, team, repo, async (g, auth) => {
        const r = (await g.rest("GET", `/repos/${repo}/actions/runs/${run}`, { auth, reads: true })) as { id?: unknown; status?: string | null; updated_at?: string | null } | null;
        if (typeof r?.id !== "number") throw new Error(`GitHub's answer for workflow run ${run} of ${repo} had no id`);
        return { status: r.status ?? null, updated_at: r.updated_at ?? null };
      }),
    workflowFiles: (service, team, repo, ref) =>
      call(service, team, repo, async (g, auth) => {
        const out = (await g.graphql(WORKFLOWS, { owner: ownerOf(repo), name: nameOf(repo), at: `${ref}:${WORKFLOWS_DIR}` }, auth)) as {
          repository?: { object?: { entries?: WorkflowEntry[] } | null } | null;
        } | null;
        if (!out?.repository) throw new Error(`GitHub's answer for the workflows of ${repo} had no repository`);
        // No such folder on that commit.
        if (out.repository.object === null) return [];
        const entries = out.repository.object?.entries;
        if (!Array.isArray(entries)) throw new Error(`the workflows of ${repo} came in an unexpected shape`);
        const files: [string, string][] = [];
        for (const { name, type, mode, object: blob } of entries) {
          if (type !== "blob" || mode === SYMLINK || !(name.endsWith(".yml") || name.endsWith(".yaml"))) continue;
          const read = files.length < WORKFLOWS_MAX && typeof blob?.text === "string" && !blob.isTruncated && blob.text.length <= WORKFLOW_MAX_CHARS;
          files.push([`${WORKFLOWS_DIR}/${name}`, read ? blob.text! : UNREAD_WORKFLOW]);
        }
        return files;
      }),
    ciRules: (service, team, repo, base) =>
      call(service, team, repo, async (g, auth) => {
        let rules: { type?: string; parameters?: { workflows?: { path?: unknown; repository_id?: number }[]; code_scanning_tools?: { tool?: unknown }[] } }[] = [];
        try {
          rules = (await g.pages(`/repos/${repo}/rules/branches/${encodeURIComponent(base)}`, { auth, reads: true, complete: true })) as typeof rules;
        } catch (error) {
          if (!noPlan(error)) throw error;
        }
        let workflows: { name?: unknown; path?: unknown; state?: unknown }[] | undefined;
        try {
          workflows = (await g.pages(`/repos/${repo}/actions/workflows`, { auth, reads: true, complete: true }, "workflows", 100)) as typeof workflows;
        } catch (error) {
          if (!absent(error, 403) && !absent(error, 404)) throw error;
        }
        // Code Quality's rule has no effect where the repo hasn't switched it on, which lists its workflow.
        const hasQuality = rules.some((r) => r.type === "code_quality");
        const quality = hasQuality && (workflows?.some((w) => w.path === QUALITY_PATH && w.state === "active") ?? true);
        const runs = rules.flatMap((r) => (r.type === "workflows" ? r.parameters?.workflows ?? [] : [])).flatMap((w) => (typeof w.path === "string" ? [{ path: w.path, repository_id: w.repository_id }] : []));
        const scans = rules.flatMap((r) => (r.type === "code_scanning" ? r.parameters?.code_scanning_tools ?? [] : [])).flatMap((t) => (typeof t.tool === "string" ? [t.tool] : []));
        const waits = quality || rules.some((r) => r.type === "workflows" || r.type === "code_scanning");
        const disabled = workflows?.flatMap((w) => (typeof w.path === "string" && String(w.state).startsWith("disabled") ? [w.path] : []));
        // A hub receiving this workspace needs the last known workflow gates too. The service waits on
        // unread gates directly (ruledRuns), so these never substitute for a fresh read here.
        const names = workflows?.flatMap((w) => w.state === "active" && typeof w.name === "string" && !String(w.path).startsWith("dynamic/") ? [w.name] : []);
        await service.db.transaction(team, (tx) => keepRequirements(tx, repo, base, {
          ...(names && { workflows: [...new Set(names)] }),
          gates: { ruled: waits, runs, scans: [...new Set(scans)], ...(hasQuality && { quality: quality ? "on" : "off" }) },
        }));
        return { disabled, waits, runs, scans: [...new Set(scans)], quality };
      }),
    headRuns: (service, team, repo, sha) =>
      call(service, team, repo, async (g, auth) => (await g.pages(`/repos/${repo}/actions/runs?head_sha=${sha}`, { auth, reads: true }, "workflow_runs")) as HeadRun[]),
    pushes,
    headPush: async (service, team, repo, branch, sha) => (await pushes(service, team, repo, branch)).pushes.find((p) => p.sha === sha),
    pushedFiles: (service, team, repo, base, sha, before) =>
      call(service, team, repo, async (g, auth) => {
        const compare = async (range: string) => (await g.rest("GET", `/repos/${repo}/compare/${range}`, { auth, reads: true })) as Compared | null;
        const compared = [`${before}...${sha}`, `${sha}...${before}`];
        if (before === undefined) {
          const made = await compare(`${encodeURIComponent(base)}...${sha}`);
          // With a merge among them, or with commits not listed, which one is the first isn't told.
          if (!made?.commits?.length || made.commits.length !== made.total_commits || made.commits.some((c) => c.parents?.length !== 1)) return undefined;
          compared.splice(0, 2, `${made.commits[0]!.parents![0]!.sha}...${sha}`);
        }
        // Each side's files that aren't as in the merge base: their blobs there, "" for one it has no more.
        const sides: Map<string, string>[] = [];
        for (const range of compared) {
          const files = (await compare(range))?.files;
          // GitHub lists 300 of a comparison's files at most.
          if (!Array.isArray(files) || files.length >= 300) return undefined;
          const side = new Map<string, string>();
          for (const f of files) if (f.status === "renamed" && f.previous_filename !== undefined) side.set(f.previous_filename, "");
          for (const f of files) side.set(f.filename, f.status === "removed" ? "" : (f.sha ?? `unknown at ${range}`));
          sides.push(side);
        }
        const all = new Set(sides.flatMap((s) => [...s.keys()]));
        return [...all].filter((p) => sides.length === 1 || sides[0]!.get(p) !== sides[1]!.get(p));
      }),
    pullEvents: (service, team, repo, n, sinceMs) =>
      call(service, team, repo, async (g, auth) => {
        const list = (await g.pages(`/repos/${repo}/issues/${n}/events`, { auth, reads: true }, undefined, 30)) as { event?: unknown; created_at?: unknown }[];
        if (list.length >= 3000) return undefined;
        return list.map((e): [string, number] => [String(e.event), Date.parse(String(e.created_at))]).filter(([, at]) => !(at < sinceMs));
      }),
    holdActor: (service, team, repo, n) =>
      call(service, team, repo, async (g, auth) => {
        const list = (await g.pages(`/repos/${repo}/issues/${n}/events`, { auth, reads: true }, undefined, 30)) as {
          event?: unknown;
          label?: { name?: unknown } | null;
          actor?: { login?: unknown } | null;
        }[];
        let login: string | undefined;
        for (const e of list) {
          if (e.event === "labeled" && typeof e.label?.name === "string" && e.label.name.toLowerCase() === "hold" && typeof e.actor?.login === "string") login = e.actor.login;
        }
        return login;
      }),
    issueComments: (service, team, repo, n, sinceMs) =>
      call(service, team, repo, async (g, auth) => {
        const since = encodeURIComponent(new Date(sinceMs).toISOString());
        const list = (await g.pages(`/repos/${repo}/issues/${n}/comments?since=${since}`, { auth, reads: true }, undefined, 10)) as {
          body?: unknown;
          created_at?: unknown;
        }[];
        return list.flatMap((c) => {
          const ms = typeof c.created_at === "string" ? parseMs(c.created_at) : undefined;
          return typeof c.body === "string" && ms !== undefined ? [{ atMs: ms, body: c.body }] : [];
        });
      }),
    createLabel: (service, team, repo, name, color, description) =>
      call(service, team, repo, async (g, auth) => {
        try {
          await g.rest("POST", `/repos/${repo}/labels`, { auth, body: { name, color, description } });
        } catch (error) {
          // The repo has it already.
          if (!(error instanceof GithubError && error.status === 422)) throw error;
        }
      }),
    addLabel: (service, team, repo, n, name) => changes(service, team, repo, n, (g, auth) => g.rest("POST", `/repos/${repo}/issues/${n}/labels`, { auth, body: { labels: [name] } })),
    removeLabel: (service, team, repo, n, name) =>
      changes(service, team, repo, n, async (g, auth) => {
        try {
          await g.rest("DELETE", `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(name)}`, { auth });
        } catch (error) {
          if (!(error instanceof GithubError && error.status === 404)) throw error;
        }
      }),
    labelledPulls: (service, team, repo, name) =>
      call(service, team, repo, async (g, auth) => {
        const issues = (await g.rest("GET", `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(name)}&per_page=100`, { auth, reads: true })) as { number?: unknown; pull_request?: unknown }[] | null;
        return (issues ?? []).filter((i) => i.pull_request != null && typeof i.number === "number").map((i) => i.number as number);
      }),
    openPulls: (service, team, repo) =>
      call(service, team, repo, async (g, auth) => ((await g.rest("GET", `/repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=100`, { auth, reads: true })) as Pull[] | null) ?? []),
    pullsFrom: (service, team, repo, branch) =>
      call(service, team, repo, async (g, auth) => {
        const owner = ownerOf(repo);
        const head = encodeURIComponent(`${owner}:${branch}`);
        return ((await g.rest("GET", `/repos/${repo}/pulls?state=all&head=${head}&sort=created&direction=desc&per_page=30`, { auth, reads: true })) as Pull[] | null) ?? [];
      }),
    retarget: (service, team, repo, n, base) => changes(service, team, repo, n, (g, auth) => g.rest("PATCH", `/repos/${repo}/pulls/${n}`, { auth, body: { base } })),
    editBody: (service, team, repo, n, body) => changes(service, team, repo, n, (g, auth) => g.rest("PATCH", `/repos/${repo}/pulls/${n}`, { auth, body: { body } })),
    jobLog: (service, team, repo, job) => call(service, team, repo, (g, auth) => readJobLog(service, team, repo, job, g, auth)),
  };
}

/** The latest run of each check in `runs`, first-seen order (the hub's train/github.ts `latest`; ./reruns.ts). */
export { latest };

/** A list GitHub answered under `key`, or a refusal naming what came back instead. */
const listOf = <T>(answer: unknown, key: string, what: string): T[] => {
  const list = (answer as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(list)) throw new Error(`GitHub's answer for ${what} had no ${key}`);
  return list as T[];
};

/** What the watch after a merge asks of GitHub through `open` (./watched.ts `AfterGithub`): the hub's `gh api` reads. */
export function afterMergeGithub(open: Open = TEAM_APP): Full<AfterGithub> {
  const call = caller(open);
  return {
    defaultBranch: (service, team, repo) =>
      call(service, team, repo, async (g, auth) => {
        const r = (await g.rest("GET", `/repos/${repo}`, { auth, reads: true })) as { default_branch?: unknown } | null;
        if (typeof r?.default_branch !== "string") throw new Error(`GitHub's answer for ${repo} had no default branch`);
        return r.default_branch;
      }),
    checkRuns: (service, team, repo, ref) =>
      call(service, team, repo, async (g, auth) => {
        const runs = (await g.pages(`/repos/${repo}/commits/${encodeURIComponent(ref)}/check-runs`, { auth, reads: true }, "check_runs")) as CheckRun[];
        remember(reportedOn(service, team, repo), ref, { runs, statuses: [] });
        return latest(runs);
      }),
    shaRunEvents: (service, team, repo, sha, branch) =>
      call(service, team, repo, async (g, auth) => {
        const filter = branch === undefined ? "" : `&branch=${encodeURIComponent(branch)}`;
        const runs = listOf<{ id: number; event: string }>(await g.rest("GET", `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100${filter}`, { auth, reads: true }), "workflow_runs", `the runs of ${sha}`);
        return runs.map((r): [number, string] => [r.id, r.event]);
      }),
    // GitHub reports such a job as cancelled, and says why only in the notes on its check run, whose id is the job's.
    hitTimeLimit: (service, team, repo, job) =>
      call(service, team, repo, async (g, auth) => {
        const notes = await g.rest("GET", `/repos/${repo}/check-runs/${job}/annotations?per_page=100`, { auth, reads: true });
        if (!Array.isArray(notes)) throw new Error(`GitHub's answer for the notes on job ${job} was no list`);
        return notes.some((n: { message?: unknown } | null) => /exceeded the maximum execution time/i.test(String(n?.message)));
      }),
    checkAttempts: (service, team, repo, sha, name) =>
      call(service, team, repo, async (g, auth) =>
        listOf<CheckRun>(await g.rest("GET", `/repos/${repo}/commits/${sha}/check-runs?filter=all&check_name=${encodeURIComponent(name)}&per_page=100`, { auth, reads: true }), "check_runs", `the runs of ${name} on ${sha}`),
      ),
    rerunJob: (service, team, repo, job) => call(service, team, repo, async (g, auth) => void (await g.rest("POST", `/repos/${repo}/actions/jobs/${job}/rerun`, { auth }))),
    rerunFailedJobs: (service, team, repo, run) => call(service, team, repo, async (g, auth) => void (await g.rest("POST", `/repos/${repo}/actions/runs/${run}/rerun-failed-jobs`, { auth }))),
    jobLog: (service, team, repo, job) => call(service, team, repo, (g, auth) => readJobLog(service, team, repo, job, g, auth)),
    scheduledRuns: (service, team, repo, base) =>
      call(service, team, repo, async (g, auth) =>
        listOf<WorkflowRun>(await g.rest("GET", `/repos/${repo}/actions/runs?branch=${encodeURIComponent(base)}&event=schedule&status=completed&per_page=50`, { auth, reads: true }), "workflow_runs", `the scheduled runs on ${base}`),
      ),
    runJobs: (service, team, repo, run) =>
      call(service, team, repo, async (g, auth) => listOf<RunJob>(await g.rest("GET", `/repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`, { auth, reads: true }), "jobs", `the jobs of run ${run}`)),
    commitsSince: (service, team, repo, from, sha) =>
      call(service, team, repo, async (g, auth) => {
        const c = (await g.rest("GET", `/repos/${repo}/compare/${encodeURIComponent(from)}...${encodeURIComponent(sha)}`, { auth, reads: true })) as {
          commits?: { sha: string; commit: { message: string } }[];
          total_commits?: number;
        } | null;
        if (!Array.isArray(c?.commits)) throw new Error(`GitHub's answer for the commits since ${from} had no commits`);
        return { commits: c.commits.map((x): [string, string] => [x.sha.slice(0, 12), x.commit.message.split("\n")[0] ?? ""]), total: c.total_commits ?? c.commits.length };
      }),
    mergedPulls: (service, team, repo, sinceMs) =>
      call(service, team, repo, async (g, auth) => {
        // The hub's github.ts `mergedPulls`: at most MERGED_PAGES pages of MERGED_PAGE, so no history is read whole.
        const out = [];
        for (let page = 1; page <= MERGED_PAGES; page++) {
          const pulls = (await g.rest("GET", `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${MERGED_PAGE}&page=${page}`, { auth, reads: true })) as ClosedPull[] | null;
          if (!Array.isArray(pulls)) throw new Error(`GitHub's answer for the closed PRs of ${repo} was no list`);
          const last = pulls.at(-1);
          const lastAt = last?.updated_at ? parseMs(last.updated_at) : undefined;
          for (const p of pulls) {
            const m = merged(p);
            if (m) out.push(m);
          }
          if (pulls.length < MERGED_PAGE || last === undefined || lastAt === undefined || lastAt < sinceMs) break;
        }
        return out;
      }),
    mergedBy: (service, team, repo, n) =>
      call(service, team, repo, async (g, auth) => {
        const p = (await g.rest("GET", `/repos/${repo}/pulls/${n}`, { auth, reads: true })) as { merged_by?: { login?: unknown; type?: unknown } | null } | null;
        const by = p?.merged_by;
        return by && typeof by.login === "string" ? ({ login: by.login, type: typeof by.type === "string" ? by.type : "User" } satisfies MergedBy) : undefined;
      }),
  };
}

/** Whole seconds of a GitHub time (the package's `parseMs`); undefined when it isn't one. */
const seconds = (iso: string) => {
  const ms = parseMs(iso);
  return ms === undefined ? undefined : Math.floor(ms / 1000);
};

/** One node of a file's history as the query answers it (the hub's reverts.ts `version`). */
function version(node: unknown): Version | undefined {
  const n = node as { oid?: unknown; messageHeadline?: unknown; committedDate?: unknown; file?: { oid?: unknown } | null } | null;
  if (typeof n?.oid !== "string" || typeof n.committedDate !== "string") return undefined;
  const at = seconds(n.committedDate);
  if (at === undefined) return undefined;
  const v: Version = { commit: n.oid.toLowerCase(), subject: typeof n.messageHeadline === "string" ? n.messageHeadline : "", at };
  if (typeof n.file?.oid === "string") v.blob = n.file.oid.toLowerCase();
  return v;
}

/** A file of a compare or a commit, as GitHub lists it. */
type ListedFile = { filename: string; previous_filename?: string | null; sha?: string | null; status: string };
const changedFile = (f: ListedFile): ChangedFile => ({
  path: f.filename,
  ...(f.previous_filename ? { previous: f.previous_filename } : {}),
  ...(f.sha ? { blob: f.sha.toLowerCase() } : {}),
  status: f.status,
});

/** What the review gate's undone-work check (./reverts.ts) asks of GitHub through `open`: the hub's `gh api` reads. */
export function revertsGithub(open: Open = TEAM_APP): RevertsGithub {
  const call = caller(open);
  return {
    pull: (service, team, repo, n) =>
      call(service, team, repo, async (g, auth) => {
        const p = (await g.rest("GET", `/repos/${repo}/pulls/${n}`, { auth, reads: true })) as { title?: unknown; body?: unknown; base?: { ref?: unknown } } | null;
        if (typeof p?.base?.ref !== "string") throw new Error(`GitHub's answer for ${repo}#${n} had no base`);
        return { base: { ref: p.base.ref }, title: typeof p.title === "string" ? p.title : "", body: typeof p.body === "string" ? p.body : "" };
      }),
    compare: (service, team, repo, base, head) =>
      call(service, team, repo, async (g, auth) => {
        const path = `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
        const c = (await g.rest("GET", path, { auth, reads: true })) as {
          base_commit?: { sha?: unknown };
          merge_base_commit?: { commit?: { committer?: { date?: unknown } } };
          files?: ListedFile[];
        } | null;
        const date = c?.merge_base_commit?.commit?.committer?.date;
        const mergeBaseAt = typeof date === "string" ? seconds(date) : undefined;
        if (mergeBaseAt === undefined) throw new Error(`GitHub's answer for ${base}...${head} had no merge base time`);
        if (typeof c?.base_commit?.sha !== "string") throw new Error(`GitHub's answer for ${base}...${head} had no base commit`);
        return { base: c.base_commit.sha, mergeBaseAt, files: Array.isArray(c.files) ? c.files.map(changedFile) : [] };
      }),
    history: (service, team, repo, at, paths) =>
      call(service, team, repo, async (g, auth) => {
        // The hub's reverts.ts `histories`: one query, each path's history an alias of its own.
        const variables: Record<string, string> = { owner: ownerOf(repo), name: nameOf(repo), at };
        let params = "$owner:String!,$name:String!,$at:String!";
        let fields = "";
        paths.forEach((path, i) => {
          variables[`p${i}`] = path;
          params += `,$p${i}:String!`;
          fields += ` f${i}:history(first:${DEPTH + 1},path:$p${i}){nodes{oid messageHeadline committedDate file(path:$p${i}){oid}}}`;
        });
        const query = `query(${params}){repository(owner:$owner,name:$name){object(expression:$at){...on Commit{${fields}}}}}`;
        const data = (await g.graphql(query, variables, auth)) as { repository?: { object?: Record<string, { nodes?: unknown[] } | undefined> | null } } | null;
        const commit = data?.repository?.object ?? {};
        return paths.map((_, i) => {
          const nodes = commit[`f${i}`]?.nodes;
          return Array.isArray(nodes) ? nodes.map(version).filter((v): v is Version => v !== undefined) : [];
        });
      }),
    commitFiles: (service, team, repo, sha) =>
      call(service, team, repo, async (g, auth) => {
        const c = (await g.rest("GET", `/repos/${repo}/commits/${encodeURIComponent(sha)}`, { auth, reads: true })) as { files?: ListedFile[] } | null;
        return Array.isArray(c?.files) ? c.files.map(changedFile) : [];
      }),
  };
}

/** The edit of a base's up-to-date rule through `open` (./up_to_date.ts): each ruleset read and put back, then classic protection's strict flag. */
export function upToDateGithub(open: Open = TEAM_APP): Full<Omit<UpToDateGithub, "defaultBranch">> {
  const call = caller(open);
  return {
    async turnOffStrict(service, team, repo, base, u) {
      for (const id of u.rulesets) {
        // Cut off halfway it is no answer: put back, it would take the place of the ruleset's rules.
        const rules = await call(service, team, repo, async (g, auth) =>
          withoutUpToDate(whole(whole<{ rules?: unknown }>(await g.rest("GET", `/repos/${repo}/rulesets/${id}`, { auth, reads: true })).rules)),
        );
        await call(service, team, repo, (g, auth) => g.rest("PUT", `/repos/${repo}/rulesets/${id}`, { auth, body: { rules } }));
      }
      if (u.classic) await call(service, team, repo, (g, auth) => g.rest("PATCH", `/repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`, { auth, body: { strict: false } }));
    },
  };
}

const REVERT_NODE = "query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { id } } }";
const REVERT = "mutation($id: ID!, $body: String!) { revertPullRequest(input: { pullRequestId: $id, body: $body }) { revertPullRequest { number url } } }";

/** What "Merge, then verify"'s bisect asks of GitHub through `open` (./verify.ts): a commit's PRs, and a PR's revert. */
export function verifyGithub(open: Open = TEAM_APP): Full<VerifyGithub> {
  const call = caller(open);
  return {
    mergedPullsOf: (service, team, repo, sha) =>
      call(service, team, repo, async (g, auth) => {
        const pulls = (await g.rest("GET", `/repos/${repo}/commits/${encodeURIComponent(sha)}/pulls`, { auth, reads: true })) as { number?: unknown; merged_at?: unknown }[] | null;
        if (!Array.isArray(pulls)) throw new Error(`GitHub's answer for the PRs of ${sha} was no list`);
        return pulls.filter((p) => typeof p.number === "number" && typeof p.merged_at === "string").map((p) => p.number as number);
      }),
    workflowRun: (service, team, repo, run) =>
      call(service, team, repo, async (g, auth) => {
        const r = (await g.rest("GET", `/repos/${repo}/actions/runs/${run}`, { auth, reads: true })) as { path?: unknown; head_sha?: unknown } | null;
        if (typeof r?.path !== "string" || typeof r.head_sha !== "string") throw new Error(`GitHub's answer for run ${run} had no workflow path or commit`);
        // A dynamic run's path carries its event after `@`.
        return { path: r.path.split("@")[0]!, head_sha: r.head_sha };
      }),
    revertPull: (service, team, repo, n, body) =>
      call(service, team, repo, async (g, auth) => {
        const found = (await g.graphql(REVERT_NODE, { owner: ownerOf(repo), name: nameOf(repo), n }, auth)) as { repository?: { pullRequest?: { id?: unknown } | null } } | null;
        const id = found?.repository?.pullRequest?.id;
        if (typeof id !== "string") throw new Error(`no node id for #${n}`);
        // GitHub titles it `Revert "<the PR's title>"`.
        const made = (await g.graphql(REVERT, { id, body }, auth)) as { revertPullRequest?: { revertPullRequest?: { number?: unknown; url?: unknown } | null } } | null;
        const pr = made?.revertPullRequest?.revertPullRequest;
        if (typeof pr?.number !== "number" || typeof pr.url !== "string") throw new Error("GitHub answered without the revert PR");
        return { number: pr.number, url: pr.url };
      }),
  };
}
