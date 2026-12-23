// One GitCafe client for the hub and cloud. The transport owns authentication
// and pacing. Nothing here selects a host or installs an app.
import { cloneUrl } from "../shared/git_host.ts";
import { type HostApi, UNSUPPORTED } from "../hub/train/host_types.ts";
import { obj, parseYaml } from "../hub/train/next_rules.ts";
import { Api, type CafeCall, ensure, HttpError, key, name, nullable, one, root } from "./gitcafe/api.ts";
import { checkApi } from "./gitcafe/checks.ts";
import { codeApi } from "./gitcafe/code.ts";
import { mergeApi } from "./gitcafe/merge.ts";
import { pulls, reviewApi } from "./gitcafe/pulls.ts";
import { metrics, pages } from "./gitcafe/reads.ts";
import { rules } from "./gitcafe/rules.ts";

export function gitcafe(call: CafeCall) {
  const api = new Api(call);
  const checks = checkApi(api);
  const code = codeApi(api, checks);
  const reviews = reviewApi(api);

  async function config(repo: string, branch: string) {
    const r = await rules(api, repo, branch);
    const method = r.methods[0];
    ensure(method, "no supported merge strategy");
    const workflows = (await code.workflowFiles(repo, branch)).map(([path, text]) => {
      const doc = obj(parseYaml(text));
      ensure(doc, "cannot read workflow");
      return doc.name === undefined ? path : name(doc.name);
    });
    const ci = { workflows, requiredChecks: [...r.required.keys()] };
    const merge = {
      protected: !!r.names.length,
      rulesets: r.names,
      strict: r.strict,
      requiredReviews: r.approvals,
      squashAllowed: r.methods.includes("squash"),
    };
    return { ci, merge, method, dismissStale: r.dismissStale };
  }

  const host: HostApi = {
    ...pulls(api),
    ...reviews,
    ...checks,
    ...code,
    ...mergeApi(api, code),
    limitedUntil: (repo) => call.limitedUntil?.(repo),
    spread: (ms, repo) => call.spread?.(ms, repo) ?? ms,
    async ciConfig(repo, branch, keep) {
      const { ci, merge, method, dismissStale } = await config(repo, branch);
      keep?.({ workflows: ci.workflows, ruleChecks: ci.requiredChecks });
      return { ...ci, requiredComplete: true, rules: { method, approval: merge.requiredReviews > 0, dismissStale, unread: [] } };
    },
    async turnOffStrict() {
      return UNSUPPORTED;
    },
    async login() {
      return { login: name((await api.get("/api/auth/principal")).handle) };
    },
    async repoExists(repo) {
      try {
        return !!name((await api.get(root(repo) + "/")).id);
      } catch (e) {
        if (e instanceof HttpError && e.status === 404) return false;
        throw e;
      }
    },
    async repoList() {
      try {
        const owners = new Set<string>();
        const repos = (await api.items("/api/repos?affiliation=member")).map((r) => {
          const owner = name(r.owner);
          const repo = key(owner + "/" + name(r.name));
          owners.add(owner);
          return {
            nameWithOwner: repo,
            url: cloneUrl(repo),
            isPrivate: one(r.visibility, "public", "private") === "private",
            description: nullable(r.description) ?? undefined,
          };
        });
        return { owners: [...owners], repos };
      } catch (e) {
        return { owners: [], repos: [], problem: (e as Error).message };
      }
    },
    // POST /orgs/{slug}/repos creates an empty repo. HostApi promises a first commit.
    async createRepo() {
      return UNSUPPORTED;
    },
    async inspectRepo(repo) {
      let info;
      try {
        info = await api.get(root(repo) + "/");
      } catch (e) {
        if (e instanceof HttpError && [403, 404].includes(e.status)) return { kind: "no_access" };
        throw e;
      }
      const defaultBranch = name(info.defaultBranch);
      ensure((await api.get(root(repo) + "/github/mode")).mirror === null, "This repo lives on GitHub. Add it from there.");
      const { ci, merge } = await config(repo, defaultBranch);
      return { repo: key(repo), defaultBranch, ci, merge, notes: [], leadNeeds: "" };
    },
    // No deployments API.
    async hasDeployments() {
      return false;
    },
    async deployments() {
      return [];
    },
  };
  return {
    ...host,
    ...pages(api, host),
    ...metrics(api, host),
    replyToReview: reviews.replyToReview,
    jobLog: checks.jobLog,
    runJobs: checks.runJobs,
  };
}
