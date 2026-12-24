// Cursor Origin, shared by hub and cloud. All paths are relative to https://api.cursor.com.
import { type GitHostSource, type HostAct, HostError, type MergedPr } from "../hub/metrics/source.ts";
import { type GhPull, type PrPages, type Read, PAGE_SIZE, PATCH_MAX_BYTES } from "../hub/prs/shapes.ts";
import { GhError, held, type HostApi, type MergeOutcome, UNSUPPORTED } from "../hub/train/host_types.ts";
import { landedAs } from "../hub/train/host_rules.ts";
import { checks, requiredChecks } from "../hub/train/rules.ts";
import type { MergedPull } from "../hub/work/landing_rules.ts";
import { HOSTS, repoOfKey } from "../shared/git_host.ts";
import type { HostCall } from "./call.ts";
import { date, ensure, list, missing, numberOf, originApi, repoPath, row, sha, text } from "./origin_api.ts";
import { originChecks, type OriginRerequests, policy } from "./origin_checks.ts";
import { commits, originCode, refPath, refSha } from "./origin_code.ts";
import { type OriginPull, originPulls, pr, pulls, readPull } from "./origin_pulls.ts";

export { originGrant } from "./origin_api.ts";

type Client = HostApi & GitHostSource & PrPages & Pick<ReturnType<typeof originPulls>, "replyToReview">;

const why = (e: unknown) => e instanceof GhError ? e.message : "Could not read Origin";

async function pageRead<T>(read: () => Promise<T>): Promise<Read<T>> {
  try { return { value: await read() }; } catch (e) { return { error: why(e) }; }
}

async function metric<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); } catch (e) { throw new HostError(why(e)); }
}

const unsupported = async () => UNSUPPORTED;
const refused = (message: string, status = 409): MergeOutcome => ({ kind: "refused", message, status });

function merged(p: OriginPull): MergedPull {
  ensure(p.merged && p.merged_at && p.merge_commit_sha);
  return { number: p.number, mergedAt: p.merged_at, mergeSha: p.merge_commit_sha, head: p.head.ref,
    base: p.base.ref, authorBot: p.author?.bot, createdAt: p.created_at };
}

/** appId is the public reporting identity. Only its own suite/run may stand in for fleetd/train. */
export function origin(call: HostCall & { appId?: string; rerequests?: OriginRerequests }): Client {
  const api = originApi(call);
  const { methods, pull, files, reviews, comments, replyToReview } = originPulls(api, call.appId);
  const { readChecks, ...runs } = originChecks(api, call.appId, call.rerequests);
  const code = originCode(api, runs.checkRuns);

  async function* updated(repo: string, state: string, since: number, after?: string) {
    for await (const page of api.pages(pulls(repo) + "?state=" + state + "&sortBy=updated&direction=desc&pageSize=100", "pullRequests", after)) {
      for (const data of page) {
        const p = readPull(data, repo);
        if (Date.parse(p.updated) < since) return;
        yield p;
      }
    }
  }
  async function mergedPullsOf(repo: string, id: string) {
    return (await api.all(pulls(repo) + "?state=merged&mergeCommitShas=" + sha(id), "pullRequests")).map(v => {
      const p = readPull(v, repo);
      ensure(p.merge_commit_sha === id);
      return merged(p);
    });
  }
  async function pagePull(repo: string, p: OriginPull): Promise<GhPull> {
    const current = p.state === "open" ? await runs.checkRuns(repo, p.head.sha, p.base.ref) : [];
    return {
      number: p.number, title: p.title, isDraft: p.draft, author: p.author && { login: p.author.login },
      state: p.merged ? "MERGED" : p.state.toUpperCase(), headRefName: p.head.ref, headRefOid: p.head.sha,
      createdAt: p.created_at, updatedAt: p.updated, mergedAt: p.merged_at, closedAt: p.closed,
      statusCheckRollup: current.map(c => ({ __typename: "CheckRun", name: c.name, status: c.status.toUpperCase(),
        conclusion: c.conclusion?.toUpperCase(), detailsUrl: c.html_url, startedAt: c.started_at, completedAt: c.completed_at })),
    };
  }
  return {
    ...methods, ...code, ...runs, replyToReview,
    limitedUntil: repo => call.limitedUntil?.(repo),
    spread: (ms, repo) => call.spread?.(ms, repo) ?? ms,
    // CI is reported exclusively through check runs. An empty status list leaves missing required checks pending.
    async statuses() { return []; },
    async shaRuns() { return []; },
    async shaRunEvents() { return []; },
    async checkAttempts() { throw GhError.failed("Origin only lists current check attempts"); },
    scheduledRuns: unsupported, workflowRun: unsupported, runJobs: unsupported, jobLog: unsupported,
    rerunRun: unsupported, cancelRun: unsupported, rerunFailedJobs: unsupported, turnOffStrict: unsupported,
    async ciConfig(repo, branch, keep) {
      const { config } = await policy(api, repo, branch, call.appId);
      config.workflows = (await code.workflowFiles(repo, branch)).map(([path]) => path);
      keep?.({ workflows: config.workflows, ruleChecks: config.requiredChecks });
      return config;
    },
    updateBranch: unsupported, mergeInto: unsupported, revertPull: unsupported,
    async createBranch(repo, branch, head) {
      const ref = await api.request("POST", repoPath(repo) + "/git/refs", { ref: "refs/heads/" + branch, sha: sha(head) });
      ensure(refSha(row(ref), branch) === head);
    },
    async deleteBranch(repo, branch) {
      try {
        const body = await api.request("DELETE", repoPath(repo) + "/git/refs/" + refPath(branch));
        ensure(body === undefined || body === null || body === "");
      } catch (e) { if (!missing(e)) throw e; }
    },
    async squashMessage(_repo, p) { return [`${p.title} (#${p.number})`, p.body ?? ""]; },
    async merge(repo, n, head, _message, method, checkedBase) {
      // The pinned REST merge can't set a message. Origin's merge commit gets no fleetd trailers.
      // Neither preview (mergeability or merge_ref) is evidence of a merge.
      sha(head);
      const before = await pull(repo, n);
      if (before.parent) return refused(`Merge parent #${before.parent} first. Origin merges the whole stack below this PR.`);
      if (held(before)) return refused("Origin PR is on hold");
      if (before.head.sha !== head || before.state !== "open" || before.draft) return refused("Origin PR moved or is no longer ready");
      const base = before.base.ref;
      const rules = await policy(api, repo, base, call.appId);
      if (rules.config.rules.approval) return refused("Waiting for independent review on Origin");
      const how = method ?? rules.config.rules.method;
      if (how === "rebase" || !rules[how]) return refused("Origin disallows this merge method");
      const { runs: current, baseSha } = await readChecks(repo, head, base, rules.config.requiredChecks);
      if (requiredChecks(current, [], rules.config.requiredChecks).kind !== "green" || current.some(c => checks([c]).kind !== "green")) {
        return refused("Origin checks have not passed");
      }
      // A base push doesn't update the PR version's base.sha. Use the live tip for the landing check.
      const expectedBase = await code.branchSha(repo, base);
      if (baseSha !== undefined && expectedBase !== baseSha) return refused("Base branch moved");
      if (checkedBase && (base !== checkedBase.ref || expectedBase !== checkedBase.sha)) return refused("Base branch moved");
      const ready = await pull(repo, n);
      if (held(ready)) return refused("Origin PR is on hold");
      if (ready.parent || ready.draft || ready.state !== "open" || ready.base.ref !== base || ready.head.sha !== head) {
        return refused("Origin PR changed before merge");
      }
      let status = 409;
      let unclear = true;
      let numbers: number[] = [];
      let reported: OriginPull | undefined;
      let commit: string | undefined;
      try {
        const result = row(await api.request("POST", pr(repo, n) + "/merge", { expectedHeadSha: head, mergeMethod: how }));
        numbers = list(result.mergedPullNumbers).map(numberOf);
        reported = readPull(result.pullRequest, repo, n);
        commit = sha(result.mergeCommitSha);
      } catch (e) {
        if (e instanceof GhError && e.answer) {
          if (e.answer.status !== 412) status = e.answer.status;
          unclear = e.answer.status >= 500;
        }
      }
      // Even success can ignore expectedHeadSha on an already merged PR. The target can also be
      // retargeted or reparented without a push. Read back once and never replay the POST.
      const changed = (p: OriginPull) => p.parent || p.head.sha !== head || p.base.ref !== base;
      const extra = numbers.some(number => number !== n);
      const after = await pull(repo, n).catch(error => {
        // A failed read must not discard evidence of a wrong landing from the write itself.
        if (reported?.merged && (extra || changed(reported))) return reported;
        throw error;
      });
      // 412 is reserved for an unexpected landing: the train stops and alerts the lead.
      const unexpected = (p: OriginPull, detail: string) => refused(
        `Origin unexpected landing: #${n} head ${p.head.sha} into ${p.base.ref} at ${p.merge_commit_sha ?? commit ?? "unknown"}` +
        (p.parent ? `, parent #${p.parent}` : "") + `. ${detail} Expected ${head} into ${base} at ${expectedBase}.`, 412);
      if (extra) {
        return unexpected(after.merged ? after : reported ?? after, `Origin merged ${numbers.map(number => "#" + number).join(", ")}.`);
      }
      if (reported?.merged && changed(reported)) return unexpected(reported, "The merge response differed from the checked PR.");
      if (after.merged && after.merge_commit_sha) {
        if (changed(after)) return unexpected(after, "The landed PR differs from the checked PR.");
        if ((commit && commit !== after.merge_commit_sha) || (reported?.merged && reported.merge_commit_sha !== after.merge_commit_sha)) {
          return unexpected(after, `The merge response named ${commit ?? reported?.merge_commit_sha}.`);
        }
        // PR base.sha describes the PR version, whereas the first parent is the actual base at landing.
        const [parent] = (await code.commit(repo, after.merge_commit_sha)).parents;
        if (parent !== expectedBase) return unexpected(after, `Actual base commit: ${parent ?? "unknown"}.`);
        return { kind: "merged", sha: after.merge_commit_sha };
      }
      const out = changed(after) ? refused("Origin PR changed during merge") : refused("Origin did not confirm the merge", status);
      return unclear ? { ...out, unclear } : out;
    },
    async landed(repo, n, head, base) {
      const p = await pull(repo, n);
      // PR base.sha describes the PR version, whereas the first parent is the actual base at landing.
      const on = p.merge_commit_sha ? (await code.commit(repo, p.merge_commit_sha)).parents[0] : undefined;
      return landedAs(repo, { sha: head, base }, { ...p, on });
    },
    async mergedPulls(repo, since) {
      const out: MergedPull[] = [];
      for await (const p of updated(repo, "merged", since)) out.push(merged(p));
      return out;
    },
    mergedPullsOf,
    async login() { return { why: "Origin installations have no personal login" }; },
    async repoExists(repo) {
      try { await api.meta(repo); return true; } catch (e) { if (missing(e)) return false; throw e; }
    },
    async repoList() {
      try {
        const data = await api.all("/installation/repos", "repositories");
        const repos = data.filter(v => !v.mirror).map(v => {
          const nameWithOwner = repoOfKey(HOSTS.origin.key + "/" + text(v.fullName));
          ensure(nameWithOwner);
          return { nameWithOwner, url: text(v.webUrl), isPrivate: v.visibility === "private", pushedAt: v.pushedAt ? date(v.pushedAt) : undefined };
        });
        return { owners: [...new Set(repos.map(r => r.nameWithOwner.split("/")[1]!))], repos };
      } catch (e) { return { owners: [], repos: [], problem: e instanceof GhError ? e.message : "Could not list Origin repos" }; }
    },
    // The creation endpoint leaves an empty repo. The first commit requires a git push.
    createRepo: unsupported,
    async inspectRepo(repo) {
      try {
        const defaultBranch = await code.defaultBranch(repo);
        const { config, reviews, names, squash, strict } = await policy(api, repo, defaultBranch, call.appId);
        const workflows = (await code.workflowFiles(repo, defaultBranch)).map(([path]) => path);
        return { repo, defaultBranch, ci: { workflows, requiredChecks: config.requiredChecks },
          merge: { protected: names.length > 0, requiredReviews: reviews, rulesets: names, squashAllowed: squash, strict },
          leadNeeds: "ready", notes: [] };
      } catch (e) { if (missing(e) || e instanceof GhError && e.kind === "auth") return { kind: "no_access" }; throw e; }
    },
    async hasDeployments() { return false; },
    async deployments() { return []; },

    page(repo, closed, after) {
      return pageRead(async () => {
        const { items, next } = await api.page(pulls(repo) + `?state=${closed ? "closed" : "open"}&sortBy=updated&pageSize=${PAGE_SIZE}`, "pullRequests", after);
        const result: GhPull[] = [];
        for (const item of items) result.push(await pagePull(repo, readPull(item, repo)));
        return { pulls: result, next };
      });
    },
    detail(repo, n) {
      return pageRead(async () => {
        const p = await pull(repo, n);
        return { pull: await pagePull(repo, p), body: p.body, baseRefName: p.base.ref, additions: p.additions, deletions: p.deletions,
          changedFiles: p.changed, mergeCommit: p.merge_commit_sha ? { oid: p.merge_commit_sha } : undefined, reviews: await reviews(repo, n) };
      });
    },
    files(repo, n, head, page) {
      return pageRead(async () => {
        const data = await files(repo, n);
        ensure((await pull(repo, n)).head.sha === head, "Origin PR head moved");
        return data.slice(page * 100, page * 100 + 100).map(f => ({ filename: f.path, previous_filename: f.previousPath,
          additions: f.additions, deletions: f.deletions, status: f.status, patch: f.patch && Buffer.byteLength(f.patch) <= PATCH_MAX_BYTES ? f.patch : null }));
      });
    },

    async signedIn() { return undefined; },
    repoInfo(repo) { return metric(async () => ({ defaultBranch: await code.defaultBranch(repo.path) })); },
    mergedSince(repo, since, after) {
      return metric(async () => {
        const main = await code.defaultBranch(repo.path);
        const result: MergedPr[] = [];
        for await (const p of updated(repo.path, "merged", since, after)) {
          const item = merged(p);
          result.push({ ...item, title: p.title, url: p.url, headIsDefault: item.head === main,
            author: !p.author ? "unknown" : p.author.bot ? "bot" : "human", mergedBy: "unknown", createdMs: Date.parse(p.created_at),
            updatedMs: Date.parse(p.updated), mergedMs: Date.parse(item.mergedAt), additions: p.additions, deletions: p.deletions, batchMembers: [] });
        }
        return { pulls: result };
      });
    },
    defaultCommits(repo, branch, since, stopAt) {
      return metric(async () => {
        const result = [];
        for await (const c of commits(api, repo.path, branch)) {
          if (stopAt ? c.sha === stopAt : c.atMs < since) break;
          result.push(c);
        }
        return result;
      });
    },
    prsOfCommit(repo, head) { return metric(async () => (await mergedPullsOf(repo.path, head)).map(p => p.number)); },
    acts() {
      return { actsSince: (repo, since) => metric(async () => {
        const result: HostAct[] = [];
        for await (const p of updated(repo, "all", since)) {
          const items = [...await reviews(repo, p.number), ...await comments(repo, p.number)];
          for (const item of items) {
            const review = "submittedAt" in item;
            const atMs = Date.parse(review ? item.submittedAt : item.createdAt);
            if (item.author && atMs >= since) result.push({ kind: review ? "review" : "comment", id: item.id, prNumber: p.number, atMs,
              login: item.author.login, bot: item.author.bot, head: p.head.ref, lines: p.additions + p.deletions });
          }
        }
        return result;
      }) };
    },
  };
}
