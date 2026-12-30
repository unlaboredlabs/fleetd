// What GitHub says of a repo for its How changes land (./how_lands.ts), read as the team's App: the rules of its default
// branch and of the branches the train would make, whether the App is let around the ones that could stop it, and the
// workflows and checks. Reads alone; a read that fails is thrown, never taken for "no rule".
import { type BranchRule, type ClassicRule, LAND_BRANCH, type LandingFacts, mayStop } from "fleetd/hub/train/how_lands";
import { nameOf, ownerOf } from "fleetd/shared/git_host";
import type { Service } from "../area.ts";
import { appForRepo, GithubError } from "../github/index.ts";
import { caller, noPlan, type Open, trainGithub } from "./github.ts";
import { type TrainGithub, UNREAD_WORKFLOW } from "./host.ts";
import { requiredNames } from "./own_checks.ts";

export type LandingReads = { facts(service: Service, team: string, repo: string): Promise<LandingFacts> };

const CLASSIC = `query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) {
  branchProtectionRule { requiresApprovingReviews requiresCommitSignatures requiresDeployments lockBranch }
  refUpdateRule { viewerCanPush requiredApprovingReviewCount requiresSignatures }
} } }`;
type Classic = {
  branchProtectionRule?: { requiresApprovingReviews?: boolean; requiresCommitSignatures?: boolean; requiresDeployments?: boolean; lockBranch?: boolean } | null;
  refUpdateRule?: { viewerCanPush?: boolean; requiredApprovingReviewCount?: number | null; requiresSignatures?: boolean } | null;
};
/** The answers of `current_user_can_bypass` that hold for a push too, not for a pull request's merge alone. */
const AROUND = new Set(["always", "exempt"]);

const app: Open = (service, team, repo) => appForRepo(service, team, repo);

export function landingReads(host: Pick<TrainGithub, "required" | "workflowFiles" | "ciRules"> = trainGithub(app), open: Open = app): LandingReads {
  const call = caller(open);
  return {
    async facts(service, team, repo) {
      const read = await call(service, team, repo, async (g, auth) => {
        const about = (await g.rest("GET", `/repos/${repo}`, { auth, reads: true })) as { default_branch?: unknown; archived?: unknown; permissions?: { push?: boolean } } | null;
        const base = about?.default_branch;
        if (typeof base !== "string") throw new Error(`GitHub's answer for ${repo} had no default branch`);
        const rulesOf = async (branch: string) => {
          try {
            return (await g.pages(`/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`, { auth, reads: true, complete: true })) as BranchRule[];
          } catch (error) {
            // A private repo on a plan without rules: it has none.
            if (noPlan(error)) return [];
            throw error;
          }
        };
        let partial = false;
        const [rules, landRules, classic] = await Promise.all([
          rulesOf(base),
          rulesOf(LAND_BRANCH),
          g.graphql(CLASSIC, { owner: ownerOf(repo), name: nameOf(repo), ref: `refs/heads/${base}` }, auth, () => { partial = true; }) as Promise<{ repository?: { ref?: Classic | null } | null } | null>,
        ]);
        if (!classic?.repository?.ref) throw new Error(`GitHub's answer for ${repo}'s branch protection had no default branch`);
        // The list has a rule whoever asks; its own set says whether this App is let around it.
        const asked = [...rules.filter((r) => mayStop(r, false)), ...landRules.filter((r) => mayStop(r, true))].flatMap((r) => (r.ruleset_id === undefined ? [] : [r.ruleset_id]));
        const around = new Set<number>();
        for (const id of new Set(asked)) {
          try {
            const set = (await g.rest("GET", `/repos/${repo}/rulesets/${id}`, { auth, reads: true })) as { current_user_can_bypass?: unknown } | null;
            if (AROUND.has(String(set?.current_user_can_bypass))) around.add(id);
          } catch (error) {
            // One the App may not read is one it isn't let around.
            if (!(error instanceof GithubError && (error.status === 403 || error.status === 404))) throw error;
          }
        }
        const applies = (r: BranchRule) => r.ruleset_id === undefined || !around.has(r.ruleset_id);
        // Without admin access GitHub can hide the protection rule but still show the update rule.
        // A review count of zero still requires a PR. Only the protection rule says whether deployments are required.
        const { branchProtectionRule: p, refUpdateRule: update } = classic.repository.ref;
        if (p === undefined || update === undefined || (partial && !update)) throw new Error(`GitHub did not return the protection of ${repo}'s default branch`);
        const kept: ClassicRule | undefined = p || update ? {
          needsPr: p?.requiresApprovingReviews === true || update?.requiredApprovingReviewCount != null,
          signed: p?.requiresCommitSignatures === true || update?.requiresSignatures === true,
          deployed: p?.requiresDeployments,
          locked: p?.lockBranch === true,
          canPush: update?.viewerCanPush === true,
        } : undefined;
        return { base, archived: about?.archived === true, canPush: about?.permissions?.push, rules: rules.filter(applies), landRules: landRules.filter(applies), ...(kept ? { classic: kept } : {}) };
      });
      const [files, { disabled }, required] = await Promise.all([
        host.workflowFiles(service, team, repo, read.base),
        host.ciRules(service, team, repo, read.base),
        host.required(service, team, repo, read.base, true),
      ]);
      if (!required.complete || !disabled) throw new Error(`GitHub did not return all the checks of ${repo}`);
      const active = files.filter(([path]) => !disabled.includes(path));
      if (active.some(([, text]) => text === UNREAD_WORKFLOW)) throw new Error(`GitHub did not return every workflow of ${repo}`);
      return { ...read, files: active, required: requiredNames(required) };
    },
  };
}
