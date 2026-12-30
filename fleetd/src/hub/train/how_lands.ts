// Whether a repo's changes can land without pull requests, from what its git host says of it, pure: the words the
// settings show under How changes land (`ProjectSettings.landing`). A change then lands as fleetd's app pushing one
// commit on the base, whose checks ran on a push of `fleetd/land/<n>`. So a rule only a pull request can satisfy, a branch
// the app may not push, and checks that no such push starts each keep the repo on pull requests.
import type { RepoLandingCant } from "../../shared/contracts.ts";
import { hostOf } from "../../shared/git_host.ts";
import { gatedName, jobFiles } from "./next_rules.ts";
import { runsOnPr } from "./pr_workflows.ts";

/** A rule GitHub applies to a branch (`rules/branches/<branch>`). */
export type BranchRule = { type?: string; ruleset_id?: number; ruleset_source_type?: string; ruleset_source?: string };
/** A branch's classic protection, as GraphQL's `branchProtectionRule` and `refUpdateRule` tell it. */
export type ClassicRule = { needsPr: boolean; signed: boolean; deployed: boolean | undefined; locked: boolean; canPush: boolean };
/** What `repo`'s host says of it. Rules the app is let around are left out by whoever reads them. */
export type LandingFacts = {
  base: string;
  /** The rules of the base, and of a branch `fleetd/land/<n>`. */
  rules: BranchRule[];
  landRules: BranchRule[];
  classic?: ClassicRule;
  archived: boolean;
  canPush?: boolean;
  /** The base's workflow files that are switched on, each path with its text. */
  files: [string, string][];
  /** The checks the base requires. */
  required: string[];
};
/** What is kept of a look at a repo: why it can't, the workflows only a pull request starts, and whether anything checks a change. */
export type LandingLook = { cant?: RepoLandingCant; prOnly: string[]; checks: boolean };

/** The branch a change without a pull request is checked on. */
export const LAND_BRANCH = "fleetd/land/1";

/**
 * Rules one checked commit on top of the base satisfies, or that a pull request's merge meets in the same way. Any rule
 * not here, one fleetd doesn't know too, is taken to need a pull request.
 */
const MET = new Set([
  "branch_name_pattern", "commit_author_email_pattern", "commit_message_pattern", "committer_email_pattern", "copilot_code_review", "creation", "deletion",
  "file_extension_restriction", "file_path_restriction", "max_file_path_length", "max_file_size", "non_fast_forward", "required_linear_history", "required_status_checks",
]);
/** Rules that stop the train making its own branch and pointing it at a commit nothing has checked yet. */
const STOPS_LAND = new Set(["creation", "non_fast_forward", "required_status_checks"]);
/** The others, as GitHub names them. */
const NAMES: Record<string, string> = {
  code_quality: "Require code quality results",
  code_scanning: "Require code scanning results",
  creation: "Restrict creations",
  merge_queue: "Require merge queue",
  non_fast_forward: "Block force pushes",
  pull_request: "Require a pull request before merging",
  required_deployments: "Require deployments to succeed",
  required_signatures: "Require signed commits",
  required_status_checks: "Require status checks to pass",
  update: "Restrict updates",
  workflows: "Require workflows to pass before merging",
};
const nameOf = (rule: BranchRule) => NAMES[rule.type ?? ""] ?? rule.type ?? "a rule it doesn't name";

/** Whether `rule` could keep a change from landing: only for these is it asked whether the app is let around it. */
export const mayStop = (rule: BranchRule, land: boolean): boolean => !MET.has(rule.type ?? "") || (land && STOPS_LAND.has(rule.type ?? ""));

/** The page an admin changes `rule` on. */
function ruleUrl(repo: string, rule: BranchRule): string {
  const of = rule.ruleset_source_type === "Organization" && rule.ruleset_source ? `organizations/${rule.ruleset_source}` : repo;
  return `https://${hostOf(repo).key}/${of}/settings/rules${rule.ruleset_id === undefined ? "" : `/${rule.ruleset_id}`}`;
}

/** Why the host's rules keep `repo` on pull requests; undefined when they don't. */
function ruledOut(repo: string, { base, rules, landRules, classic, archived, canPush }: LandingFacts): RepoLandingCant | undefined {
  if (archived) return { why: "no_push", line: `${repo} is archived on GitHub, so nothing can land in it.` };
  if (canPush === false) return { why: "no_push", line: `fleetd's app may not push to ${repo}. An admin of the repo can give it write access on GitHub.` };
  const classicUrl = `https://${hostOf(repo).key}/${repo}/settings/branches`;
  const needsPr = rules.find((r) => r.type === "pull_request");
  if (needsPr || classic?.needsPr) {
    return { why: "rule_needs_pr", line: `GitHub's rules for ${base} only accept pull requests. An admin of the repo can change that on GitHub.`, url: needsPr ? ruleUrl(repo, needsPr) : classicUrl };
  }
  const noPush = rules.find((r) => r.type === "update");
  if (noPush || classic?.locked || classic?.canPush === false) {
    return { why: "no_push", line: `fleetd's app may not push to ${base}. An admin of the repo can let it, in the rule on GitHub.`, url: noPush ? ruleUrl(repo, noPush) : classicUrl };
  }
  const other = rules.find((r) => mayStop(r, false));
  const classicOther = classic?.signed ? NAMES.required_signatures : classic?.deployed ? NAMES.required_deployments : undefined;
  if (other || classicOther) {
    return { why: "other_rule", line: `A GitHub rule for ${base} asks for something only a pull request can give: ${other ? nameOf(other) : classicOther}.`, url: other ? ruleUrl(repo, other) : classicUrl };
  }
  if (classic && classic.deployed !== false) {
    return { why: "rules_unread", line: `GitHub didn't show fleetd whether ${base} requires deployments. Keep using pull requests.`, url: classicUrl };
  }
  const land = landRules.find((r) => mayStop(r, true));
  if (land) return { why: "no_push", line: `A GitHub rule keeps fleetd's app from its own branches, fleetd/land/**: ${nameOf(land)}. An admin of the repo can leave them out of it.`, url: ruleUrl(repo, land) };
  return undefined;
}

export function lookAt(repo: string, facts: LandingFacts): LandingLook {
  const shape = { base: facts.base, head: LAND_BRANCH };
  // A path filter decides change by change: such a workflow counts as one that starts.
  const starts = (file: [string, string], event: (name: string) => boolean) => runsOnPr([file], shape, event) !== false;
  const onLand = facts.files.filter((f) => starts(f, (e) => e === "push"));
  const onPr = facts.files.filter((f) => !onLand.includes(f) && starts(f, (e) => e === "pull_request" || e === "pull_request_target"));
  const reports = (files: [string, string][], check: string) => jobFiles(files).some(([, names]) => names.some((name) => gatedName(name, check)));
  const missed = facts.required.filter((check) => reports(onPr, check) && !reports(onLand, check));
  const cant =
    ruledOut(repo, facts) ??
    (missed.length > 0 || (onPr.length > 0 && onLand.length === 0)
      ? {
          why: "checks_dont_start",
          line: `${missed.length > 0 ? `${missed.join(", ")} ${missed.length === 1 ? "starts" : "start"}` : "This repo's checks start"} only on pull requests. ${missed.length === 1 ? "It also needs" : "They also need"} to start on pushes to fleetd/land/**.`,
        }
      : undefined);
  return { ...(cant ? { cant } : {}), prOnly: onPr.map(([path]) => path.split("/").at(-1)!), checks: onLand.length > 0 || facts.required.length > 0 };
}

/** For a repo on a host where fleetd can't yet make sure that it alone writes the base. */
export const otherHost = (repo: string): LandingLook => ({ cant: { why: "host", line: `${hostOf(repo).name}: fleetd can't yet make sure that only it writes the main branch there.` }, prOnly: [], checks: true });
/** While the host's rules haven't been read, and when they couldn't be. */
export const NOT_READ: RepoLandingCant = { why: "rules_unread", line: "GitHub couldn't be read just now. Try again in a minute." };

/** The lines under the choice; `verifies`: the bot merges, then verifies. */
export function landingNotes(look: LandingLook, verifies: boolean): string[] {
  return [
    ...(verifies ? ["In this repo every change is checked before it lands."] : []),
    ...(look.checks ? [] : ["fleetd found no checks in this repo, so review alone decides."]),
    ...(look.prOnly.length > 0 ? [`Only pull requests start these workflows, so they won't run here: ${look.prOnly.join(", ")}.`] : []),
  ];
}
