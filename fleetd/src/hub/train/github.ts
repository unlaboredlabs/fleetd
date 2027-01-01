// What the train and the rest of the hub ask of GitHub (host_api.ts `HostApi`), through the `gh` CLI on the hub machine: PRs,
// rebasing a PR's branch, batch branches built by merges, patch ids, check runs on a head, the `fleetd/train` commit
// status, the pinned squash merge, and recently merged PRs, to report merges outside it. The train runs no git of its
// own but `git patch-id`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneUrl, hostOf, nameOf, ownerOf } from "../../shared/git_host.ts";
import { draftMutation } from "../tasks/change.ts";
import { GH_FLOOR } from "../doctor/checks.ts";
import type { CiInfo, ProjectInspect } from "../../shared/contracts.ts";
import type { GhRepos, RepoFacts } from "../../shared/sessions.ts";
import { ghRepoList } from "../../node/actions/clone.ts";
import { canWrite as mayPush, isLogin, ISSUE_LABEL, type IssueSeen, type Labelling, readIssue } from "../issues/rules.ts";
import { build, type GitHubAnswers, noAnswers } from "../projects/inspect.ts";
import { createRequest, githubSaid, ownerOf as ownerOfNew, type RepoCreateCall } from "../projects/repo_create_rules.ts";
import { peopleQuery, type PersonFinding, readPeople } from "../reviews/people_rules.ts";
import type { Deployment } from "../watchers/rules.ts";
import { type GhOut, type GhRunner, GhStartError } from "./gh.ts";
import { type FreshLike, freshGithub, parseMs } from "./seams.ts";
import type { MergeFile } from "./merge_rules.ts";
import { BATCH_MARKER, TRAIN_CONTEXT, TRAIN_MARK } from "./text.ts";
import { type ClosedPull, MERGED_PAGE, MERGED_PAGES, type MergedPull, merged } from "../work/landing_rules.ts";

export { MERGED_PAGES, type MergedPull } from "../work/landing_rules.ts";

export { BATCH_MARKER, batchHeads } from "./text.ts";
import { type CheckRun, type CommitStatus, workflowRun } from "./checks.ts";
import { type Known, remember, type Shown } from "./other_ci.ts";
import { Budget, limitNote, limitReset, limitText, noRulesOnPlan, rateLimited } from "./budget.ts";
import {
  type BaseConfig,
  type BaseRules,
  type BranchMerge,
  type BranchState,
  type BranchUpdate,
  type ChangedFile,
  type CommentId,
  type Comparison,
  type Gates,
  GhError,
  type HostApi,
  isSha,
  type MergeMethod,
  type MergeOutcome,
  type OpenPull,
  type Pull,
  type PullTimes,
  type ReadRequirements,
  type RepoMade,
  type RunJob,
  type ShaRun,
  type UpToDate,
  type Version,
  type WorkflowRun,
} from "./host_types.ts";
import { historyQuery } from "./reverts.ts";
import { upToDateFrom, withoutUpToDate } from "./up_to_date.ts";

export { type CheckRun, type CommitStatus, jobOf, workflowRun } from "./checks.ts";
export {
  type BaseConfig,
  type BaseRules,
  type BranchMerge,
  type BranchUpdate,
  type Gates,
  GhError,
  type GhErrorKind,
  held,
  HOLD_LABEL,
  isSha,
  type Label,
  labelled,
  type MergeMethod,
  type MergeOutcome,
  type OpenPull,
  type Pull,
  type PullHead,
  type ReadRequirements,
  type RunJob,
  type ShaRun,
  type WorkflowRun,
} from "./host_types.ts";
export { MERGED_LABEL, NEXT_LABEL, TRAIN_CONTEXT, TRAIN_MARK } from "./text.ts";

export const GH_AUTH_FIX = "run `gh auth login` on the workspace's machine";
/** How often a read GitHub fails transiently is tried in all, the waits between doubling from `READ_RETRY_FIRST_MS`. */
export const READ_TRIES = 3;
const READ_RETRY_FIRST_MS = 1000;

export { limitReset } from "./budget.ts";

/** An error of `repo`'s host, GitHub without one, as a Change's state line: the wait in plain words for a used-up rate limit, else the host's words. */
export function githubWhy(error: unknown, repo = ""): string {
  const reset = limitReset(error);
  const { name } = hostOf(repo);
  return reset !== undefined ? limitNote(reset, name) : `${name}: ${(error as Error).message}`;
}

/** A pull as serde reads it: the fields with defaults filled. Undefined when a required one is missing. */
export function readPull(v: unknown): Pull | undefined {
  const p = v as Record<string, any> | null;
  if (!p || typeof p.state !== "string" || !p.head || !p.base) return undefined;
  if (typeof p.head.ref !== "string" || typeof p.head.sha !== "string" || typeof p.base.ref !== "string") return undefined;
  return {
    ...p,
    number: typeof p.number === "number" ? p.number : 0,
    title: typeof p.title === "string" ? p.title : "",
    merged: p.merged === true,
    labels: Array.isArray(p.labels) ? p.labels : [],
    draft: p.draft === true,
  } as Pull;
}

/** GitHub found it conflicts with its base. Never while GitHub still works it out. */
export const conflicts = (pull: Pull) => pull.mergeable === false || pull.mergeable_state === "dirty";

/** The latest run of each check in `runs`, first-seen order. */
export function latest(runs: CheckRun[]): CheckRun[] {
  const order: string[] = [];
  const twins = new Map<string, CheckRun[]>();
  for (const r of runs) {
    const seen = twins.get(r.name);
    if (seen === undefined) {
      order.push(r.name);
      twins.set(r.name, [r]);
    } else seen.push(r);
  }
  return order.map((n) => standing(twins.get(n)!));
}

/**
 * The run that stands for a check among its runs: the newest, except that a cancelled twin never stands in for a run
 * that is still going, and a skipped twin never stands in for a run that ran. Chosen from them all at once, not pairwise,
 * so the order GitHub lists them in doesn't change it.
 */
function standing(twins: CheckRun[]): CheckRun {
  let pool = twins;
  if (pool.some((r) => r.status !== "completed")) pool = pool.filter((r) => r.conclusion !== "cancelled");
  if (pool.some((r) => r.conclusion !== "skipped")) pool = pool.filter((r) => r.conclusion !== "skipped");
  return pool.reduce((newest, r) => (r.id > newest.id ? r : newest));
}

/**
 * GitHub's squash message from the repo's settings and the PR's commit messages, oldest first. One commit gives its
 * own subject and body; several give the PR's title and a `* ` line per commit, with their `Co-authored-by` trailers
 * gathered once at the end, as GitHub does.
 */
export function squashText(pull: Pull, titleFrom: string, bodyFrom: string, messages: string[]): [string, string] {
  const split = (m: string): [string, string] => {
    const t = m.replaceAll("\r\n", "\n").trim();
    const nl = t.indexOf("\n");
    return nl < 0 ? [t, ""] : [t.slice(0, nl).trim(), t.slice(nl + 1).trim()];
  };
  const one = messages.length === 1 ? split(messages[0]!) : undefined;
  const title = one && titleFrom === "COMMIT_OR_PR_TITLE" ? one[0] : pull.title.trim();
  let body: string;
  if (bodyFrom === "PR_BODY") {
    body = (pull.body ?? "").replaceAll("\r\n", "\n");
  } else if (bodyFrom === "BLANK") {
    body = "";
  } else if (one) {
    body = one[1];
  } else {
    const coAuthor = (l: string) => l.toLowerCase().startsWith("co-authored-by:");
    const coAuthors: string[] = [];
    const lines: string[] = [];
    for (const raw of messages) {
      const m = raw.replaceAll("\r\n", "\n");
      const kept = m
        .trim()
        .split("\n")
        .filter((l) => !coAuthor(l.trim()));
      lines.push(`* ${kept.join("\n").trim()}`);
      for (const l of m.split("\n").map((x) => x.trim()).filter(coAuthor)) {
        if (!coAuthors.some((c) => c.toLowerCase() === l.toLowerCase())) coAuthors.push(l);
      }
    }
    body = lines.join("\n\n");
    if (coAuthors.length > 0) body = `${body}\n\n---------\n\n${coAuthors.join("\n")}`;
  }
  return [`${title} (#${pull.number})`, body];
}

/** `git patch-id --stable` of `diff`, by the hub's git, which needs no repository for it. */
export async function stablePatchId(diff: string): Promise<string> {
  let child;
  try {
    child = Bun.spawn(["git", "patch-id", "--stable"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  } catch (error) {
    throw new Error(`git patch-id could not start on the workspace's machine: ${error}`);
  }
  child.stdin.write(diff);
  await child.stdin.end();
  const out = await new Response(child.stdout).text();
  await child.exited;
  // "<patch id> <commit id>", the commit id zeros for a diff read from stdin; nothing for an empty diff.
  const id = out.split(/\s+/).find(Boolean);
  if (id === undefined || !isSha(id)) throw new Error("the diff against its merge base is empty");
  return id;
}

type Reply = { ok: true; value: unknown } | { ok: false; status: number; message: string };

const authHint = (stderr: string) => {
  const s = stderr.toLowerCase();
  return s.includes("gh auth login") || s.includes("not logged in") || s.includes("authentication required");
};

/** `HTTP nnn` in gh's stderr. */
export function httpStatus(stderr: string): number {
  for (const m of stderr.matchAll(/HTTP (\d{3})(?!\d)/g)) return Number(m[1]);
  return 0;
}

/** Whether a failed answer may well be different a moment later: a 5xx, a timeout, or a rate limit. */
export function transient(status: number, message: string): boolean {
  if (status >= 500 || rateLimited(status, message)) return true;
  if (status === 0) return ["timed out", "timeout", "deadline exceeded"].some((t) => message.toLowerCase().includes(t));
  return false;
}

/** `gh api -i`'s answer: its status line and headers (names lowercased), then its body; all body when it has none. */
export function httpAnswer(stdout: string): { status?: number; headers: Map<string, string>; body: string } {
  const headers = new Map<string, string>();
  const line = /^HTTP\/[\d.]+ (\d{3})/.exec(stdout);
  if (!line) return { headers, body: stdout };
  const end = /\r?\n\r?\n/.exec(stdout);
  const head = end ? stdout.slice(0, end.index) : stdout;
  for (const h of head.split(/\r?\n/).slice(1)) {
    const colon = h.indexOf(":");
    if (colon > 0) headers.set(h.slice(0, colon).trim().toLowerCase(), h.slice(colon + 1).trim());
  }
  return { status: Number(line[1]), headers, body: end ? stdout.slice(end.index + end[0].length) : "" };
}

/**
 * The text of GETs' answers kept with their ETags, to ask again conditionally: an unchanged answer (304) costs no API
 * call. The oldest go past it; an answer longer than `KEPT_ANSWER` isn't kept.
 */
const KEPT_TEXT = 32 * 1024 * 1024;
const KEPT_ANSWER = 1024 * 1024;

/** `owner/name` of a `repos/<owner>/<name>/...` path, lowercased: the `github:<repo>` freshness source. */
function repoOfPath(path: string): string | undefined {
  if (!path.startsWith("repos/")) return undefined;
  const [owner, name] = path.slice(6).split(/[/?]/);
  return owner !== undefined && name !== undefined ? `${owner}/${name}`.toLowerCase() : undefined;
}

/** The account whose budget a call spends: a `repos/<owner>/...` path's owner, or GraphQL's `owner` field. */
function budgetOwner(path: string, fields: [string, string][]): string {
  if (path.startsWith("repos/")) return path.slice(6).split(/[/?]/)[0] ?? "";
  return fields.find(([k]) => k === "owner")?.[1] ?? "";
}

/** `s` percent-encoded for a URL path (`/` kept when `path`) or query value. */
export function encodeUrl(s: string, path: boolean): string {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9\-._~]/.test(c)) out += c;
    else if (c === "/" && path) out += "/";
    else out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** gh's reason in `stderr`: its last line, or the line naming a flag it doesn't know, which comes above its usage. */
function lastLine(stderr: string): string {
  const last = stderr.match(/^unknown flag: .*/m)?.[0] ?? stderr.trim().split("\n").at(-1) ?? "";
  return [...(last.startsWith("gh: ") ? last.slice(4) : last)].slice(0, 500).join("");
}

const short = (sha: string) => sha.slice(0, 12);
/** The most files GitHub lists for a commit or a comparison: a list this long may be cut. */
const LISTED_FILES = 300;
/** The most commits of a new branch read for its files. */
const PUSHED_COMMITS = 20;

/** The repo's workflows and branch rules as adding a project reads them (projects/inspect.rs, its CI part). */
export function ciFromAnswers(workflows: unknown, branch: unknown, rules: unknown): CiInfo & { requiredComplete: boolean } {
  const ci = { requiredChecks: [] as string[], requiredComplete: true, workflows: [] as string[] };
  const push = (list: string[], v: string) => {
    if (!list.includes(v)) list.push(v);
  };
  const rows = (workflows as { workflows?: unknown } | null)?.workflows;
  if (Array.isArray(rows)) {
    for (const w of rows as Record<string, unknown>[]) {
      // GitHub's own dynamic workflows (Copilot, Dependabot) are not the repo's CI.
      const dynamic = typeof w.path === "string" && w.path.startsWith("dynamic/");
      if (!dynamic && w.state === "active" && typeof w.name === "string") push(ci.workflows, w.name);
    }
  }
  const contexts = (branch as any)?.protection?.required_status_checks?.contexts;
  if (Array.isArray(contexts)) for (const c of contexts) if (typeof c === "string") push(ci.requiredChecks, c);
  // A protected branch that doesn't say which checks its classic protection requires: its rulesets' are not all.
  if (!Array.isArray(contexts) && (branch as any)?.protected !== false) ci.requiredComplete = false;
  if (Array.isArray(rules)) {
    for (const rule of rules as Record<string, any>[]) {
      if (rule.type !== "required_status_checks") continue;
      const checks = rule.parameters?.required_status_checks;
      if (Array.isArray(checks)) for (const c of checks) if (typeof c?.context === "string") push(ci.requiredChecks, c.context);
    }
  }
  return ci;
}

/** The rules that hold a merge until something no `required_status_checks` names has run on its head: an organization's required workflow, a scan. */
const RUN_RULES = ["workflows", "code_scanning", "code_quality"];

/** GitHub's own workflow that analyses a PR for Code Quality, listed among a repo's once that is enabled there. */
export const QUALITY_PATH = "dynamic/github-code-quality/codeql";

/** The check it shows on a PR, by GitHub's docs, alone or before ` / <its job>`; on PRs seen, only its workflow run tells. */
export const QUALITY_CHECK = "CodeQL - Code Quality";

/** The workflow files switched off in the repo's Actions settings, by path, and what the base's rules wait for that they don't name as checks. */
export function gatesFromAnswers(workflows: unknown, rules: unknown): { disabled: string[]; gates: Gates } {
  const rows = (workflows as { workflows?: unknown } | null)?.workflows;
  const disabled = (Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []).filter((w) => typeof w.state === "string" && w.state.startsWith("disabled") && typeof w.path === "string").map((w) => w.path as string);
  const gating = (Array.isArray(rules) ? (rules as Record<string, any>[]) : []).filter((r) => RUN_RULES.includes(r?.type));
  const listed = (key: string) => gating.flatMap((r) => (Array.isArray(r.parameters?.[key]) ? (r.parameters[key] as Record<string, any>[]) : []));
  const runs = listed("workflows").filter((w) => typeof w.path === "string") as Gates["runs"];
  const scans = listed("code_scanning_tools").map((t) => t.tool).filter((t): t is string => typeof t === "string");
  // "If Code Quality isn't enabled on the repository, this rule has no effect" (GitHub's REST schema): enabled, its
  // workflow is listed.
  const enabled = Array.isArray(rows) && rows.some((w) => w?.path === QUALITY_PATH && w.state === "active");
  const quality = !gating.some((r) => r.type === "code_quality") ? undefined : enabled ? "on" : "off";
  return { disabled, gates: { ruled: quality === "on" || gating.some((r) => r.type !== "code_quality"), runs, scans: [...new Set(scans)], quality } };
}

const METHODS: MergeMethod[] = ["squash", "rebase", "merge"];

/**
 * A base's rules from its rulesets (`rules/branches/<base>`), its classic protection (GraphQL's `branchProtectionRule`,
 * null without one) and the repo's settings. An answer left undefined wasn't read.
 */
export function rulesFromAnswers(rules: unknown, classic: unknown, repo: unknown): Omit<BaseRules, "unread"> {
  let approval = false;
  let dismissStale = false;
  const allowed: string[][] = [];
  if (Array.isArray(rules)) {
    for (const rule of rules as Record<string, any>[]) {
      if (rule.type !== "pull_request") continue;
      const p = rule.parameters ?? {};
      if (p.required_approving_review_count > 0 || p.require_code_owner_review === true) approval = true;
      if (p.dismiss_stale_reviews_on_push === true || p.require_last_push_approval === true) dismissStale = true;
      if (Array.isArray(p.allowed_merge_methods)) allowed.push(p.allowed_merge_methods);
    }
  }
  const c = classic as Record<string, any> | null | undefined;
  if (c) {
    // `requiresApprovingReviews` alone is "a pull request is required": its count may be 0, which asks for no approval.
    if ((c.requiresApprovingReviews === true && c.requiredApprovingReviewCount > 0) || c.requiresCodeOwnerReviews === true) approval = true;
    if (c.dismissesStaleReviews === true || c.requireLastPushApproval === true) dismissStale = true;
  }
  const r = repo as Record<string, unknown> | null | undefined;
  if (r) {
    const off = (key: string) => r[key] === false;
    allowed.push(METHODS.filter((m) => !off(m === "merge" ? "allow_merge_commit" : `allow_${m}_merge`)));
  }
  // None allowed is GitHub's to refuse: the train asks for a squash, as before.
  const method = METHODS.find((m) => allowed.every((list) => list.includes(m))) ?? "squash";
  return { approval, dismissStale, method };
}

export type Sleep = (ms: number) => Promise<void>;

/** `gh api`'s flag (gh 2.97.0 on) to print an answer holding terminal escape sequences. */
export const ALLOW_ESCAPES = "--allow-escape-sequences";

const ACCEPT = "Accept: application/vnd.github+json";

export const CLASSIC_RULE =
  "query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { " +
  "branchProtectionRule { requiresApprovingReviews requiredApprovingReviewCount requiresCodeOwnerReviews dismissesStaleReviews requireLastPushApproval requiresStrictStatusChecks } } } }";

export class TrainGitHub implements HostApi {
  /** What GitHub's answers say is left of each account's budget. */
  private readonly budget: Budget;
  /** Answers to GETs with their ETags, oldest first. */
  private readonly answers = new Map<string, { etag: string; text: string }>();
  private keptText = 0;
  /** Per repo, every report read here (other_ci.ts `remember`), kept as long as this client. */
  readonly reported = new Map<string, Known>();

  constructor(
    readonly gh: GhRunner,
    private readonly fresh: FreshLike,
    private readonly now: () => number,
    private readonly sleep: Sleep,
  ) {
    this.budget = new Budget(now);
  }

  private reached(path: string): void {
    const repo = repoOfPath(path);
    if (repo !== undefined) this.fresh.touch(freshGithub(repo), this.now());
  }

  private missed(path: string, why: string): void {
    const repo = repoOfPath(path);
    if (repo !== undefined) this.fresh.fail(freshGithub(repo), why);
  }

  /** One `gh` run: gh missing or not logged in is an error of its own kind. */
  private async run(args: string[]): Promise<GhOut> {
    let out: GhOut;
    try {
      out = await this.gh.run(args);
    } catch (error) {
      const spawn = error instanceof GhStartError ? error.message : String((error as Error)?.message ?? error);
      if (spawn === "ENOENT") {
        throw new GhError("missing", `gh is not installed on the workspace's machine: install the GitHub CLI, then ${GH_AUTH_FIX}`);
      }
      throw GhError.failed(`gh could not start: ${spawn}`);
    }
    if (out.exitCode === 4 || (out.exitCode !== 0 && authHint(out.stderr))) {
      throw new GhError("auth", `gh is not authenticated: ${GH_AUTH_FIX}`);
    }
    return out;
  }

  /** When `repo`'s owner's used-up budgets (REST, and GraphQL's for a branch update) reset: the last of them. */
  limitedUntil(repo: string): number | undefined {
    return this.budget.until(ownerOf(repo));
  }

  /** `ms`, or longer while GitHub's budget for `repo`'s owner (any, without one) is low or used up. */
  spread(ms: number, repo?: string): number {
    return this.budget.spread(ms, repo === undefined ? undefined : ownerOf(repo));
  }

  /** `gh api` with `accept` and `flags`: the answer's text, or `[status, message]` for a non-2xx answer. */
  async exchange(
    method: string,
    path: string,
    accept: string,
    fields: [string, string][] = [],
    flags: string[] = [],
  ): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string; body?: string }> {
    const owner = budgetOwner(path, fields);
    const resource = path === "graphql" ? "graphql" : "core";
    const until = this.budget.until(owner, resource);
    // GitHub would refuse it: nothing is asked until the limit resets.
    if (until !== undefined) throw new GhError("unavailable", `gh api ${path}: ${limitText(until)}`, until);
    const args = ["api", "-i", "-X", method, "-H", accept, path];
    for (const [k, v] of fields) {
      // `draft` is a JSON boolean; -f would send the string "true".
      args.push(k === "draft" ? "-F" : "-f", `${k}=${v}`);
    }
    args.push(...flags);
    const key = method === "GET" && fields.length === 0 ? `${accept}\u0000${path}` : undefined;
    const kept = key !== undefined ? this.answers.get(key) : undefined;
    if (kept) args.push("-H", `If-None-Match: ${kept.etag}`);
    // A read GitHub fails transiently is asked again, `READ_TRIES` times in all; a write could have landed. A rate
    // limit is not asked again: it is waited out.
    let tries = 1;
    let wait = READ_RETRY_FIRST_MS;
    let reply: { ok: true; text: string } | { ok: false; status: number; message: string; body?: string } | undefined;
    let thrown: GhError | undefined;
    let headers = new Map<string, string>();
    for (;;) {
      reply = undefined;
      thrown = undefined;
      try {
        const out = await this.run(args);
        const answer = httpAnswer(out.stdout);
        headers = answer.headers;
        this.budget.seen(owner, headers.get("x-ratelimit-resource") ?? resource, headers);
        if (out.exitCode === 0) {
          reply = { ok: true, text: answer.body };
          const etag = headers.get("etag");
          if (key !== undefined && etag !== undefined) this.keep(key, etag, answer.body);
        } else if (answer.status === 304 && kept) {
          // Unchanged since it was read: GitHub counts no call for it.
          reply = { ok: true, text: kept.text };
          this.keep(key!, kept.etag, kept.text);
        } else {
          // gh prints GitHub's error body on stdout; its message is the plainest reason.
          let message: string | undefined;
          try {
            const m = (JSON.parse(answer.body) as { message?: unknown }).message;
            if (typeof m === "string") message = m;
          } catch {}
          // Its whole body too: a refusal's reasons can be in `errors` (a 422's "Repository creation failed.").
          reply = { ok: false, status: answer.status ?? httpStatus(out.stderr), message: message ?? lastLine(out.stderr), body: answer.body };
        }
      } catch (error) {
        if (!(error instanceof GhError)) throw error;
        thrown = error;
      }
      if (reply && !reply.ok && rateLimited(reply.status, reply.message)) break;
      const why =
        reply && !reply.ok && transient(reply.status, reply.message)
          ? reply.message
          : thrown && thrown.kind === "failed" && transient(0, thrown.message)
            ? thrown.message
            : undefined;
      if (why === undefined || method !== "GET" || tries >= READ_TRIES) break;
      console.info(`train: GitHub failed a read of ${path} (try ${tries}): ${why}; asking again`);
      await this.sleep(wait);
      tries++;
      wait *= 2;
    }
    if (reply?.ok) this.reached(path);
    // GitHub answered, just not with what was asked for (404, 405, 409, 422): it was reached.
    else if (reply && reply.status >= 400 && reply.status < 500) this.reached(path);
    else if (reply) this.missed(path, reply.message);
    else if (thrown) this.missed(path, thrown.message);
    if (thrown) {
      if (thrown.kind === "failed" && transient(0, thrown.message)) throw new GhError("unavailable", thrown.message);
      throw thrown;
    }
    if (!reply!.ok && rateLimited(reply!.status, reply!.message)) {
      const reset = this.budget.usedUp(owner, headers.get("x-ratelimit-resource") ?? resource, headers);
      throw new GhError("unavailable", `gh api ${path}: ${limitText(reset)} (${reply!.message})`, reset);
    }
    return reply!;
  }

  /** Keeps `key`'s answer with its ETag, the newest last; the oldest go past `KEPT_TEXT`. */
  private keep(key: string, etag: string, text: string): void {
    const old = this.answers.get(key);
    if (old) {
      this.answers.delete(key);
      this.keptText -= old.text.length;
    }
    if (text.length > KEPT_ANSWER) return;
    this.answers.set(key, { etag, text });
    this.keptText += text.length;
    for (const [k, a] of this.answers) {
      if (this.keptText <= KEPT_TEXT) break;
      this.answers.delete(k);
      this.keptText -= a.text.length;
    }
  }

  /** `gh api {path} failed: {message}`, unavailable when GitHub failed transiently. */
  private static failed(path: string, status: number, message: string): GhError {
    return new GhError(transient(status, message) ? "unavailable" : "failed", `gh api ${path} failed: ${message}`, undefined, { status, message });
  }

  private async call(method: string, path: string, fields: [string, string][] = []): Promise<Reply> {
    const r = await this.exchange(method, path, ACCEPT, fields);
    if (!r.ok) return r;
    try {
      return { ok: true, value: JSON.parse(r.text === "" ? "null" : r.text) };
    } catch {
      throw GhError.failed(`gh api ${path} did not return JSON`);
    }
  }

  private async json<T>(method: string, path: string, fields: [string, string][] = [], check?: (v: unknown) => T | undefined): Promise<T> {
    const r = await this.call(method, path, fields);
    if (!r.ok) throw TrainGitHub.failed(path, r.status, r.message);
    const v = check ? check(r.value) : (r.value as T);
    if (v === undefined) throw GhError.failed(`gh api ${path} returned an unexpected shape`);
    return v;
  }

  /** A GET: `{ ok: false, status, message }` for a non-2xx answer. */
  async get(path: string): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
    return this.call("GET", path);
  }

  /** A `method` (PUT, PATCH) of `path` with the JSON in `file` as its body; throws why GitHub refused it. */
  private async putJson(path: string, file: string, method = "PUT"): Promise<void> {
    const r = await this.exchange(method, path, ACCEPT, [], ["--input", file]);
    if (!r.ok) throw TrainGitHub.failed(path, r.status, r.message);
  }

  /** A GraphQL query with string `vars`: its `data`, or an error when GitHub answers with errors. */
  async graphql(query: string, vars: [string, string][] = []): Promise<unknown> {
    const r = await this.call("POST", "graphql", [["query", query], ...vars]);
    if (!r.ok) throw TrainGitHub.failed("graphql", r.status, r.message);
    const v = r.value as { data?: unknown; errors?: { message?: string }[] } | null;
    if (v?.errors == null) return v?.data ?? null;
    throw GhError.failed(`gh api graphql failed: ${v.errors[0]?.message ?? "an error"}`);
  }

  pull(repo: string, n: number): Promise<Pull> {
    return this.json("GET", `repos/${repo}/pulls/${n}`, [], readPull);
  }

  /** The latest run of each check on `sha`. */
  async checkRuns(repo: string, sha: string): Promise<CheckRun[]> {
    return latest(await this.allCheckRuns(repo, sha));
  }

  checkSuites(repo: string, sha: string): Promise<unknown> {
    return this.json("GET", `repos/${repo}/commits/${sha}/check-suites?per_page=100`);
  }

  /** The check runs on `sha` as GitHub lists them. */
  async allCheckRuns(repo: string, sha: string): Promise<CheckRun[]> {
    const runs = await this.json("GET", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, [], (v) =>
      Array.isArray((v as any)?.check_runs) ? ((v as any).check_runs as CheckRun[]) : undefined,
    );
    this.remember(repo, sha, { runs, statuses: [] });
    return runs;
  }

  /** `asked`: the commit, or the branch, that `shown` was read of. */
  private remember(repo: string, asked: string, shown: Shown): void {
    const known = this.reported.get(repo) ?? (new Map() as Known);
    this.reported.set(repo, known);
    remember(known, asked, shown);
  }

  /** Every run of check `name` on `sha`, each attempt of its job too: GitHub's own list holds the newest only. */
  async checkAttempts(repo: string, sha: string, name: string): Promise<CheckRun[]> {
    const runs = await this.json("GET", `repos/${repo}/commits/${sha}/check-runs?filter=all&check_name=${encodeURIComponent(name)}&per_page=100`, [], (v) =>
      Array.isArray((v as any)?.check_runs) ? ((v as any).check_runs as CheckRun[]) : undefined,
    );
    this.remember(repo, sha, { runs, statuses: [] });
    return runs;
  }

  /** The finished runs on `base` that a schedule started, newest first: one page of 50. */
  scheduledRuns(repo: string, base: string): Promise<WorkflowRun[]> {
    return this.json("GET", `repos/${repo}/actions/runs?branch=${base}&event=schedule&status=completed&per_page=50`, [], (v) =>
      Array.isArray((v as any)?.workflow_runs) ? ((v as any).workflow_runs as WorkflowRun[]) : undefined,
    );
  }

  /**
   * The workflow runs on commit `sha`, whatever their branch, each its id and the event that started it (`push`,
   * `workflow_dispatch`, `schedule`...): one page of 100.
   */
  async shaRunEvents(repo: string, sha: string): Promise<[number, string][]> {
    return (await this.shaRuns(repo, sha)).map((r) => [r.id, r.event]);
  }

  /** The workflow runs on commit `sha`, each its id, its event and its workflow's id: one page of 100. */
  shaRuns(repo: string, sha: string): Promise<ShaRun[]> {
    return this.json("GET", `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`, [], (v) =>
      Array.isArray((v as any)?.workflow_runs) ? ((v as any).workflow_runs as ShaRun[]) : undefined,
    );
  }

  /** The jobs of a workflow run, each at its latest attempt. */
  runJobs(repo: string, run: number): Promise<RunJob[]> {
    return this.json("GET", `repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`, [], (v) =>
      Array.isArray((v as any)?.jobs) ? ((v as any).jobs as RunJob[]) : undefined,
    );
  }

  /** The commits on `sha` since `from`, oldest first, each its short sha and its title, and how many in all. */
  async commitsSince(repo: string, from: string, sha: string): Promise<{ commits: [string, string][]; total: number }> {
    const c = await this.json<{ commits: { sha: string; commit: { message: string } }[]; total_commits: number }>(
      "GET",
      `repos/${repo}/compare/${from}...${sha}`,
      [],
      (v) => (Array.isArray((v as any)?.commits) ? (v as any) : undefined),
    );
    return { commits: c.commits.map((x) => [short(x.sha), x.commit.message.split("\n")[0] ?? ""]), total: c.total_commits };
  }

  /** The newest commit status of each context on `sha`. */
  async statuses(repo: string, sha: string): Promise<CommitStatus[]> {
    let commit: string | undefined;
    const statuses = await this.json("GET", `repos/${repo}/commits/${sha}/status?per_page=100`, [], (v) => {
      commit = str((v as any)?.sha);
      return Array.isArray((v as any)?.statuses) ? ((v as any).statuses as CommitStatus[]) : undefined;
    });
    this.remember(repo, sha, { runs: [], statuses, sha: commit });
    return statuses;
  }

  /**
   * Whether Actions job `job`, reported cancelled, was cut off at its `timeout-minutes`: GitHub says so only in the notes
   * on its check run, whose id is the job's.
   */
  hitTimeLimit(repo: string, job: number): Promise<boolean> {
    return this.json("GET", `repos/${repo}/check-runs/${job}/annotations?per_page=100`, [], (v) =>
      Array.isArray(v) ? v.some((a) => /exceeded the maximum execution time/i.test(String(a?.message))) : undefined,
    );
  }

  /** Re-runs Actions job `job` and the jobs that need it, and nothing else of its workflow run. */
  async rerunJob(repo: string, job: number): Promise<void> {
    await this.json("POST", `repos/${repo}/actions/jobs/${job}/rerun`, [], (v) => v ?? null);
  }

  /** Re-runs the failed jobs of finished workflow run `run` and the jobs that need them, as a new attempt. */
  async rerunFailedJobs(repo: string, run: number): Promise<void> {
    await this.json("POST", `repos/${repo}/actions/runs/${run}/rerun-failed-jobs`, [], (v) => v ?? null);
  }

  /** Workflow run `run`, at its latest attempt. */
  workflowRun(repo: string, run: number): Promise<WorkflowRun> {
    return this.json("GET", `repos/${repo}/actions/runs/${run}`, [], (v) => (typeof (v as any)?.id === "number" ? (v as WorkflowRun) : undefined));
  }

  /** Re-runs every job of finished workflow run `run`, as a new attempt. */
  async rerunRun(repo: string, run: number): Promise<void> {
    await this.json("POST", `repos/${repo}/actions/runs/${run}/rerun`, [], (v) => v ?? null);
  }

  /** Cancels workflow run `run`: its queued and running jobs stop. GitHub answers 409 for one that has ended. */
  async cancelRun(repo: string, run: number): Promise<void> {
    const path = `repos/${repo}/actions/runs/${run}/cancel`;
    const r = await this.exchange("POST", path, ACCEPT);
    if (!r.ok && r.status !== 409) throw TrainGitHub.failed(path, r.status, r.message);
  }

  /** The log of Actions job `job`, as text, terminal escape sequences and all: never print it. */
  async jobLog(repo: string, job: number): Promise<string> {
    const path = `repos/${repo}/actions/jobs/${job}/logs`;
    // Every job log holds escape sequences (GitHub colours its step headers), and gh since 2.97.0 refuses to print a
    // response with any unless told to; a gh before it doesn't know the flag, and prints the log as it is.
    let r = await this.exchange("GET", path, ACCEPT, [], [ALLOW_ESCAPES]);
    if (!r.ok && r.message.startsWith(`unknown flag: ${ALLOW_ESCAPES}`)) r = await this.exchange("GET", path, ACCEPT);
    if (!r.ok) throw GhError.failed(`the log of job ${job}: ${r.message}`);
    return r.text;
  }

  /** Posts `fleetd/train=success` on `sha`. */
  async postTrainStatus(repo: string, sha: string, description: string): Promise<void> {
    const fields: [string, string][] = [
      ["state", "success"],
      ["context", TRAIN_CONTEXT],
      ["description", [...description].slice(0, 140).join("")],
    ];
    await this.json("POST", `repos/${repo}/statuses/${sha}`, fields, (v) => v ?? null);
  }

  /**
   * Merges by `method` pinned to `sha`; `message` is the squash commit's title and body when GitHub's default won't do.
   * A merge commit keeps GitHub's title and takes the body; a rebase lands the PR's own commits, with no message.
   */
  async merge(repo: string, n: number, sha: string, message?: [string, string], method: MergeMethod = "squash"): Promise<MergeOutcome> {
    const fields: [string, string][] = [
      ["merge_method", method],
      ["sha", sha],
    ];
    if (message && method === "squash") fields.push(["commit_title", message[0]]);
    if (message && method !== "rebase") fields.push(["commit_message", message[1]]);
    const r = await this.call("PUT", `repos/${repo}/pulls/${n}/merge`, fields);
    if (!r.ok) {
      if (r.status === 405 || r.status === 409) return { kind: "refused", status: r.status, message: r.message };
      throw GhError.failed(`merging ${repo}#${n} failed: ${r.message}`);
    }
    const m = r.value as { sha?: unknown; merged?: unknown } | null;
    if (typeof m?.sha !== "string" || typeof m.merged !== "boolean") {
      throw GhError.failed(`merging ${repo}#${n} returned an unexpected shape`);
    }
    return m.merged ? { kind: "merged", sha: m.sha } : { kind: "refused", status: 405, message: "GitHub did not merge it" };
  }

  /** The squash message GitHub writes for `pull` by the repo's settings: its title and body. */
  async squashMessage(repo: string, pull: Pull): Promise<[string, string]> {
    const settings = await this.json<Record<string, unknown>>("GET", `repos/${repo}`, [], (v) => (v && typeof v === "object" ? (v as any) : undefined));
    const titleFrom = typeof settings.squash_merge_commit_title === "string" ? settings.squash_merge_commit_title : "COMMIT_OR_PR_TITLE";
    const bodyFrom = typeof settings.squash_merge_commit_message === "string" ? settings.squash_merge_commit_message : "COMMIT_MESSAGES";
    const messages: string[] = [];
    if (titleFrom === "COMMIT_OR_PR_TITLE" || bodyFrom === "COMMIT_MESSAGES") {
      // GitHub lists at most 250 commits of a PR.
      for (let page = 1; page <= 3; page++) {
        const commits = await this.json<{ commit: { message: string } }[]>(
          "GET",
          `repos/${repo}/pulls/${pull.number}/commits?per_page=100&page=${page}`,
          [],
          (v) => (Array.isArray(v) ? v : undefined),
        );
        messages.push(...commits.map((c) => c.commit.message));
        if (commits.length < 100) break;
      }
    }
    return squashText(pull, titleFrom, bodyFrom, messages);
  }

  /**
   * Rebases the PR's branch onto its base on GitHub (`gh pr update-branch --rebase`); with `rebase` false GitHub merges
   * the base into it instead, which rewrites none of its commits.
   */
  async updateBranch(repo: string, n: number, rebase = true): Promise<BranchUpdate> {
    const path = `repos/${repo}/pulls/${n}`;
    // gh asks GitHub's GraphQL API for it.
    const owner = ownerOf(repo);
    const until = this.budget.until(owner, "graphql");
    if (until !== undefined) throw new GhError("unavailable", `rebasing ${repo}#${n}: ${limitText(until)}`, until);
    let out: GhOut;
    try {
      out = await this.run(["pr", "update-branch", String(n), ...(rebase ? ["--rebase"] : []), "--repo", repo]);
    } catch (error) {
      this.missed(path, (error as Error).message);
      throw error;
    }
    const conflict = out.stderr.toLowerCase().includes("conflict");
    if (out.exitCode !== 0 && !conflict) {
      const why = lastLine(out.stderr);
      if (why.toLowerCase().includes("rate limit")) {
        const reset = this.budget.usedUp(owner, "graphql", new Map());
        throw new GhError("unavailable", `rebasing ${repo}#${n}: ${limitText(reset)} (${why})`, reset);
      }
      // A gh from before `pr update-branch` (Ubuntu's and Debian's own) knows neither it nor --rebase.
      if (/unknown (flag|command)/i.test(why)) {
        this.missed(path, why);
        throw GhError.failed(
          `rebasing ${repo}#${n} on GitHub failed: the workspace's gh is too old for gh pr update-branch, which needs gh ${GH_FLOOR.join(".")} or newer (fleetd doctor says how to install it; gh said: ${why})`,
        );
      }
      // GitHub refuses a rebase it can't do (a branch with merge commits in it): the base merged in instead, as the
      // train squashes it anyway, never the same refusal again at every take (the cloud's train sat on fleetd#2436).
      if (rebase) return this.updateBranch(repo, n, false);
      this.missed(path, why);
      throw GhError.failed(`rebasing ${repo}#${n} on GitHub failed: ${why}`);
    }
    this.reached(path);
    return out.exitCode !== 0 ? "conflict" : out.stdout.includes("PR branch updated") ? "rebased" : "current";
  }

  /** Where `branch` points now. */
  async branchSha(repo: string, branch: string): Promise<string> {
    const r = await this.json<{ object: { sha: string } }>("GET", `repos/${repo}/git/ref/heads/${branch}`, [], (v) =>
      typeof (v as any)?.object?.sha === "string" ? (v as any) : undefined,
    );
    return r.object.sha.toLowerCase();
  }

  /** A commit's tree and parents, in order (a merge commit's first is the branch it merged into). */
  async commit(repo: string, sha: string): Promise<{ tree: string; parents: string[] }> {
    const c = await this.json<{ tree: { sha: string }; parents: { sha: string }[] }>("GET", `repos/${repo}/git/commits/${sha}`, [], (v) =>
      typeof (v as any)?.tree?.sha === "string" && Array.isArray((v as any)?.parents) ? (v as any) : undefined,
    );
    return { tree: c.tree.sha.toLowerCase(), parents: c.parents.map((p) => String(p.sha).toLowerCase()) };
  }

  /** Whether `sha` has `ancestor` in it: their merge base is `ancestor`, however many commits `sha` adds on it. */
  async contains(repo: string, ancestor: string, sha: string): Promise<boolean> {
    const c = await this.json<{ merge_base_commit: { sha: string } }>("GET", `repos/${repo}/compare/${ancestor}...${sha}`, [], (v) =>
      typeof (v as any)?.merge_base_commit?.sha === "string" ? (v as any) : undefined,
    );
    return c.merge_base_commit.sha.toLowerCase() === ancestor.toLowerCase();
  }

  /** Where `branch` points now; undefined when it is gone. */
  async branchTip(repo: string, branch: string): Promise<string | undefined> {
    const path = `repos/${repo}/git/ref/heads/${branch}`;
    const r = await this.call("GET", path);
    if (!r.ok) {
      if (r.status === 404) return undefined;
      throw TrainGitHub.failed(path, r.status, r.message);
    }
    const sha = (r.value as { object?: { sha?: unknown } } | null)?.object?.sha;
    if (typeof sha !== "string") throw GhError.failed(`gh api ${path} returned an unexpected shape`);
    return sha.toLowerCase();
  }

  async createBranch(repo: string, branch: string, sha: string): Promise<void> {
    await this.json("POST", `repos/${repo}/git/refs`, [
      ["ref", `refs/heads/${branch}`],
      ["sha", sha],
    ], (v) => v ?? null);
  }

  /** Merges `sha` into `branch` on GitHub, a merge commit with `message`. */
  async mergeInto(repo: string, branch: string, sha: string, message: string): Promise<BranchMerge> {
    const r = await this.call("POST", `repos/${repo}/merges`, [
      ["base", branch],
      ["head", sha],
      ["commit_message", message],
    ]);
    if (r.ok) {
      if (r.value === null) return { kind: "nothing" };
      const s = (r.value as { sha?: unknown }).sha;
      if (typeof s !== "string") throw GhError.failed(`merging into ${branch} returned no sha`);
      return { kind: "merged", sha: s.toLowerCase() };
    }
    if (r.status === 409) return { kind: "conflict" };
    throw GhError.failed(`merging ${short(sha)} into ${branch} failed: ${r.message}`);
  }

  /** The patch id of `sha` against its merge base with `base`, the diff from GitHub. */
  async patchId(repo: string, base: string, sha: string): Promise<string> {
    if (!isSha(sha)) throw GhError.failed(`not a full commit SHA: ${[...sha].slice(0, 80).join("")}`);
    return this.patchIdFrom(repo, await this.branchSha(repo, base), sha);
  }

  /** The patch id of `sha` against its merge base with the commit `from`. */
  async patchIdFrom(repo: string, from: string, sha: string): Promise<string> {
    const at = `${repo}@${short(sha)}`;
    const diff = await this.diff(repo, from, sha);
    try {
      return await stablePatchId(diff);
    } catch (error) {
      throw GhError.failed(`the patch id of ${at}: ${(error as Error).message}`);
    }
  }

  /** The diff of `sha` against its merge base with the commit `from`, as GitHub shows it. */
  async diff(repo: string, from: string, sha: string): Promise<string> {
    const r = await this.exchange("GET", `repos/${repo}/compare/${from}...${sha}`, "Accept: application/vnd.github.diff");
    if (!r.ok) throw GhError.failed(`the diff of ${repo}@${short(sha)}: ${r.message}`);
    return r.text;
  }

  /** The patch id of the commit `sha` alone: its diff against its first parent. */
  async commitPatchId(repo: string, sha: string): Promise<string> {
    const at = `${repo}@${short(sha)}`;
    const r = await this.exchange("GET", `repos/${repo}/commits/${sha}`, "Accept: application/vnd.github.diff");
    if (!r.ok) throw GhError.failed(`the diff of ${at}: ${r.message}`);
    try {
      return await stablePatchId(r.text);
    } catch (error) {
      throw GhError.failed(`the patch id of ${at}: ${(error as Error).message}`);
    }
  }

  /** The commits `sha` has on its merge base with `from`, oldest first, and that merge base; undefined when partial. */
  async range(repo: string, from: string, sha: string): Promise<{ base: string; commits: string[] } | undefined> {
    const c = await this.json<{ merge_base_commit: { sha: string }; commits: { sha: string }[]; total_commits: number }>(
      "GET",
      `repos/${repo}/compare/${from}...${sha}`,
      [],
      (v) => (Array.isArray((v as any)?.commits) && (v as any).merge_base_commit ? (v as any) : undefined),
    );
    if (c.commits.length !== c.total_commits) return undefined;
    return { base: c.merge_base_commit.sha.toLowerCase(), commits: c.commits.map((x) => x.sha.toLowerCase()) };
  }

  /**
   * Comments on the PR with why (marked as the train's), then closes it. `once`: no comment when the PR already has
   * that one, as a close tried again after its comment went out does.
   */
  async close(repo: string, n: number, comment: string, once = false): Promise<void> {
    const body = `${comment}\n\n${TRAIN_MARK}`;
    if (!once || !(await this.commented(repo, n, body))) await this.json("POST", `repos/${repo}/issues/${n}/comments`, [["body", body]], (v) => v ?? null);
    await this.json("PATCH", `repos/${repo}/pulls/${n}`, [["state", "closed"]], (v) => v ?? null);
  }

  /**
   * What GitHub says closed PR `n` last: `#<pr>` or a commit's short sha when it closed it itself, as a PR or commit
   * that landed on the default branch named it with a closing keyword ("fix #821"); undefined for a close by someone.
   */
  async closedBy(repo: string, n: number): Promise<string | undefined> {
    const [owner, name] = [ownerOf(repo), nameOf(repo)];
    const query =
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequest(number: ${n}) { ` +
      "timelineItems(itemTypes: [CLOSED_EVENT], last: 1) { nodes { ... on ClosedEvent { closer { __typename " +
      "... on PullRequest { number } ... on Commit { oid } } } } } } } }";
    const data = (await this.graphql(query, [["owner", owner], ["name", name]])) as any;
    const pull = data?.repository?.pullRequest;
    if (pull == null) throw GhError.failed(`the close of ${repo}#${n} was not answered`);
    const closer = pull.timelineItems?.nodes?.[0]?.closer;
    if (typeof closer?.number === "number") return `#${closer.number}`;
    return typeof closer?.oid === "string" ? short(closer.oid) : undefined;
  }

  /** Comments on the PR with why (marked as the train's), once, then reopens it. */
  async reopen(repo: string, n: number, comment: string): Promise<void> {
    const body = `${comment}\n\n${TRAIN_MARK}`;
    if (!(await this.commented(repo, n, body))) await this.json("POST", `repos/${repo}/issues/${n}/comments`, [["body", body]], (v) => v ?? null);
    await this.json("PATCH", `repos/${repo}/pulls/${n}`, [["state", "open"]], (v) => v ?? null);
  }

  /** Whether one of the PR's first 1,000 comments is `body`. */
  private async commented(repo: string, n: number, body: string): Promise<boolean> {
    for (let page = 1; page <= 10; page++) {
      const comments = await this.json<{ body?: string | null }[]>("GET", `repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`, [], (v) =>
        Array.isArray(v) ? v : undefined,
      );
      if (comments.some((c) => c.body?.trim() === body.trim())) return true;
      if (comments.length < 100) break;
    }
    return false;
  }

  /** Opens a PR from `head` into `base`, or, when one is already open, retitles it. Its number. */
  async openPull(repo: string, head: string, base: string, title: string, body: string, draft: boolean): Promise<number> {
    const open = await this.openPullFor(repo, head);
    if (open !== undefined) {
      await this.editPull(repo, open, [
        ["title", title],
        ["body", body],
      ]);
      return open;
    }
    const opened = await this.json<{ number: number }>(
      "POST",
      `repos/${repo}/pulls`,
      [
        ["head", head],
        ["base", base],
        ["title", title],
        ["body", body],
        ["draft", draft ? "true" : "false"],
      ],
      (v) => (typeof (v as any)?.number === "number" ? (v as any) : undefined),
    );
    return opened.number;
  }

  /** The open PR whose head is `branch` of `repo`, if any. */
  async openPullFor(repo: string, branch: string): Promise<number | undefined> {
    return (await this.pullsFor(repo, branch, "open"))[0]?.number;
  }

  /** PRs whose head is `branch` of `repo`, in `state`, newest first. */
  pullsFor(repo: string, branch: string, state: string): Promise<Pull[]> {
    const owner = ownerOf(repo);
    return this.json("GET", `repos/${repo}/pulls?head=${owner}:${branch}&state=${state}&per_page=10`, [], (v) =>
      Array.isArray(v) ? (v.map(readPull).filter(Boolean) as Pull[]) : undefined,
    );
  }

  /** PATCHes the PR: title, body, base or state. */
  async editPull(repo: string, n: number, fields: [string, string][]): Promise<void> {
    const draft = fields.find(([key]) => key === "draft")?.[1];
    const rest = fields.filter(([key]) => key !== "draft");
    if (rest.length) await this.json("PATCH", `repos/${repo}/pulls/${n}`, rest, (v) => v ?? null);
    if (draft !== undefined) {
      const current = await this.pull(repo, n);
      if (String(current.draft) === draft) return;
      if (!current.node_id) throw GhError.failed("GitHub didn't return the pull request's id.");
      // AppGh and the rate budget select the installation from these repository fields.
      await this.graphql(draftMutation(draft === "true"), [["owner", ownerOf(repo)], ["name", nameOf(repo)], ["id", current.node_id]]);
    }
  }

  /** The repo's branches whose names start with `prefix`. */
  async matchingBranches(repo: string, prefix: string): Promise<string[]> {
    const refs = await this.json<{ ref: string }[]>("GET", `repos/${repo}/git/matching-refs/heads/${prefix}?per_page=100`, [], (v) =>
      Array.isArray(v) ? v : undefined,
    );
    return refs.filter((r) => r.ref.startsWith("refs/heads/")).map((r) => r.ref.slice("refs/heads/".length));
  }

  /** Deletes a branch of the train's own; one already gone counts as deleted. */
  async deleteBranch(repo: string, branch: string): Promise<void> {
    const r = await this.call("DELETE", `repos/${repo}/git/refs/heads/${branch}`);
    if (!r.ok && r.status !== 404 && r.status !== 422) throw GhError.failed(`deleting ${branch} on ${repo} failed: ${r.message}`);
  }

  /** Creates the repo's label `name`; one the repo already has counts as created. */
  async createLabel(repo: string, name: string, color: string, description: string): Promise<void> {
    const r = await this.call("POST", `repos/${repo}/labels`, [
      ["name", name],
      ["color", color],
      ["description", description],
    ]);
    if (!r.ok && r.status !== 422) throw GhError.failed(`creating the label ${name} on ${repo} failed: ${r.message}`);
  }

  /** Comments on the PR (marked as the train's), unless one of its comments says that already. */
  async commentOnce(repo: string, n: number, comment: string): Promise<void> {
    const body = `${comment}\n\n${TRAIN_MARK}`;
    if (!(await this.commented(repo, n, body))) await this.json("POST", `repos/${repo}/issues/${n}/comments`, [["body", body]], (v) => v ?? null);
  }

  async addLabel(repo: string, n: number, name: string): Promise<void> {
    await this.json("POST", `repos/${repo}/issues/${n}/labels`, [["labels[]", name]], (v) => v ?? null);
  }

  /** Takes `name` off the PR; one without it counts as done. */
  async removeLabel(repo: string, n: number, name: string): Promise<void> {
    const r = await this.call("DELETE", `repos/${repo}/issues/${n}/labels/${name.replaceAll(":", "%3A")}`);
    // GitHub failing for a moment is unavailable, as for every other call: its caller tries again on a later pass.
    if (!r.ok && r.status !== 404) throw TrainGitHub.failed(`repos/${repo}/issues/${n}/labels/${name}`, r.status, r.message);
  }

  /** Each workflow file in `.github/workflows` on `branch`, by path, with its text. */
  async workflowFiles(repo: string, branch: string): Promise<[string, string][]> {
    const at = encodeUrl(branch, false);
    const r = await this.call("GET", `repos/${repo}/contents/.github/workflows?ref=${at}`);
    if (!r.ok) {
      if (r.status === 404) return [];
      throw GhError.failed(`the workflows of ${repo}: ${r.message}`);
    }
    if (!Array.isArray(r.value)) throw GhError.failed(`the workflows of ${repo} came in an unexpected shape`);
    const files: [string, string][] = [];
    for (const e of r.value as { path: string; type: string }[]) {
      if (e.type !== "file" || !(e.path.endsWith(".yml") || e.path.endsWith(".yaml"))) continue;
      const t = await this.exchange("GET", `repos/${repo}/contents/${encodeUrl(e.path, true)}?ref=${at}`, "Accept: application/vnd.github.raw");
      if (!t.ok) throw GhError.failed(`${e.path}: ${t.message}`);
      files.push([e.path, t.text]);
    }
    return files;
  }

  /** The text of the file `path` on `branch`; undefined when it has none. */
  async file(repo: string, path: string, branch: string): Promise<string | undefined> {
    const at = encodeUrl(branch, false);
    const r = await this.exchange("GET", `repos/${repo}/contents/${encodeUrl(path, true)}?ref=${at}`, "Accept: application/vnd.github.raw");
    if (r.ok) return r.text;
    if (r.status === 404) return undefined;
    throw GhError.failed(`${path} on ${branch}: ${r.message}`);
  }

  async reviewFile(repo: string, path: string, sha: string): Promise<string | undefined | null> {
    const text = await this.file(repo, path, sha);
    if (text !== undefined) return text;
    const commit = `repos/${repo}/git/commits/${sha}`;
    const result = await this.call("GET", commit);
    if (result.ok) return undefined;
    if (result.status === 404) return null;
    throw TrainGitHub.failed(commit, result.status, result.message);
  }

  /** The names of the files in the directory `dir` on `branch`; none when it has no such directory. */
  async fileNames(repo: string, rawDir: string, branch: string): Promise<string[]> {
    const at = encodeUrl(branch, false);
    const dir = rawDir.replace(/\/+$/, "");
    const r = await this.call("GET", `repos/${repo}/contents/${encodeUrl(dir, true)}?ref=${at}`);
    if (!r.ok) {
      if (r.status === 404) return [];
      throw GhError.failed(`${dir} on ${branch}: ${r.message}`);
    }
    if (!Array.isArray(r.value)) throw GhError.failed(`${dir} on ${branch} is not a directory`);
    return (r.value as { name: string; type: string }[]).filter((e) => e.type === "file").map((e) => e.name);
  }

  /** The paths a PR adds, by GitHub's list of its files (up to 3,000). */
  async addedFiles(repo: string, n: number): Promise<string[]> {
    const added: string[] = [];
    for (let page = 1; page <= 30; page++) {
      const files = await this.json<{ filename: string; status: string }[]>(
        "GET",
        `repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`,
        [],
        (v) => (Array.isArray(v) ? v : undefined),
      );
      added.push(...files.filter((f) => f.status === "added").map((f) => f.filename));
      if (files.length < 100) break;
    }
    return added;
  }

  /**
   * A PR's files as GitHub lists them, each with its diff's hunks where GitHub gives them; undefined past the 3,000
   * GitHub lists at most, as the list is cut there.
   */
  async pullFiles(repo: string, n: number): Promise<MergeFile[] | undefined> {
    const out: MergeFile[] = [];
    for (let page = 1; page <= 30; page++) {
      const files = await this.json<{ filename: string; previous_filename?: string; status: string; patch?: string }[]>(
        "GET",
        `repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`,
        [],
        (v) => (Array.isArray(v) ? v : undefined),
      );
      for (const f of files) {
        const file: MergeFile = { path: f.filename, status: f.status };
        if (typeof f.previous_filename === "string") file.previousPath = f.previous_filename;
        if (typeof f.patch === "string") file.patch = f.patch;
        out.push(file);
      }
      if (files.length < 100) return out;
    }
    return undefined;
  }

  /** The newest 100 pushes to `branch`, or to all of the repo's, newest first: each one's commit, branch, when, and the commit before it (undefined: it made the branch). `more`: the page was full. */
  async pushes(repo: string, branch?: string): Promise<{ pushes: { sha: string; at: number; branch: string; before?: string }[]; more: boolean }> {
    const list = await this.json<{ ref?: string; before?: string; after?: string; timestamp?: string }[]>("GET", `repos/${repo}/activity?${branch === undefined ? "" : `ref=${encodeUrl(`refs/heads/${branch}`, false)}&`}per_page=100`, [], (v) => (Array.isArray(v) ? v : undefined));
    const pushes = list.flatMap((a) => {
      const [sha, before] = [String(a.after).toLowerCase(), String(a.before).toLowerCase()];
      const at = Date.parse(String(a.timestamp));
      // One with no commit after it took the branch away.
      if (Number.isNaN(at) || !isSha(sha) || !isSha(before) || /^0+$/.test(sha)) return [];
      const push = { sha, at, branch: branch ?? String(a.ref).replace(/^refs\/heads\//, "") };
      return [/^0+$/.test(before) ? push : { ...push, before }];
    });
    return { pushes, more: list.length >= 100 };
  }

  /** The push that made `sha` the head of `branch`; undefined when GitHub doesn't list it. */
  async headPush(repo: string, branch: string, sha: string): Promise<{ at: number; before?: string } | undefined> {
    return (await this.pushes(repo, branch)).pushes.find((p) => p.sha === sha);
  }

  /**
   * The files that differ between `before` and `sha`, by the blobs each has changed from their merge base; with no
   * `before` (`sha` made its branch), from the parent of its first commit over `base`. Undefined when GitHub may not
   * list them all.
   */
  async pushedFiles(repo: string, base: string, sha: string, before?: string): Promise<string[] | undefined> {
    const compared = [`${before}...${sha}`, `${sha}...${before}`];
    if (before === undefined) {
      const made = await this.range(repo, base, sha);
      if (!made || made.commits.length > PUSHED_COMMITS) return undefined;
      const parents: string[][] = [];
      for (const c of made.commits) parents.push((await this.commit(repo, c)).parents);
      // With a merge among them, which commit is the first isn't told.
      if (parents.length === 0 || parents.some((p) => p.length !== 1)) return undefined;
      compared.splice(0, 2, `${parents[0]![0]}...${sha}`);
    }
    // Each side's files that aren't as in the merge base: their blobs there, "" for one it has no more.
    const sides: Map<string, string>[] = [];
    for (const range of compared) {
      const files = await this.json<{ filename: string; previous_filename?: string; status?: string; sha?: string | null }[]>("GET", `repos/${repo}/compare/${range}`, [], (v) => (Array.isArray((v as any)?.files) ? (v as any).files : undefined));
      if (files.length >= LISTED_FILES) return undefined;
      const side = new Map<string, string>();
      for (const f of files) if (f.status === "renamed" && f.previous_filename !== undefined) side.set(f.previous_filename, "");
      for (const f of files) side.set(f.filename, f.status === "removed" ? "" : (f.sha ?? `unknown at ${range}`));
      sides.push(side);
    }
    const all = new Set(sides.flatMap((s) => [...s.keys()]));
    return [...all].filter((p) => sides.length === 1 || sides[0]!.get(p) !== sides[1]!.get(p));
  }

  /** What happened to PR `n` since `sinceMs`, by GitHub's names of its events (`labeled`, `reopened`…); undefined past 3,000 of them. */
  async pullEvents(repo: string, n: number, sinceMs: number): Promise<[string, number][] | undefined> {
    const out: [string, number][] = [];
    for (let page = 1; page <= 30; page++) {
      const list = await this.json<{ event?: unknown; created_at?: unknown }[]>("GET", `repos/${repo}/issues/${n}/events?per_page=100&page=${page}`, [], (v) => (Array.isArray(v) ? v : undefined));
      out.push(...list.map((e): [string, number] => [String(e.event), Date.parse(String(e.created_at))]).filter(([, at]) => !(at < sinceMs)));
      if (list.length < 100) return out;
    }
    return undefined;
  }

  /** Who last added label `name` to PR `n`; undefined when unknown or past 3,000 events. */
  async labelActor(repo: string, n: number, name: string): Promise<string | undefined> {
    const want = name.toLowerCase();
    let actor: string | undefined;
    for (let page = 1; page <= 30; page++) {
      const list = await this.json<{ event?: unknown; label?: { name?: unknown } | null; actor?: { login?: unknown } | null }[]>(
        "GET",
        `repos/${repo}/issues/${n}/events?per_page=100&page=${page}`,
        [],
        (v) => (Array.isArray(v) ? v : undefined),
      );
      for (const e of list) {
        if (e.event === "labeled" && typeof e.label?.name === "string" && e.label.name.toLowerCase() === want && typeof e.actor?.login === "string" && e.actor.login !== "") {
          actor = e.actor.login;
        }
      }
      if (list.length < 100) return actor;
    }
    return undefined;
  }

  /** Issue/PR comments posted on PR `n` at or after `sinceMs`; undefined past 3,000 comments. */
  async pullComments(repo: string, n: number, sinceMs: number): Promise<{ atMs: number; body: string }[] | undefined> {
    const since = encodeURIComponent(new Date(sinceMs).toISOString());
    const out: { atMs: number; body: string }[] = [];
    for (let page = 1; page <= 30; page++) {
      const list = await this.json<{ created_at?: unknown; body?: unknown }[]>(
        "GET",
        `repos/${repo}/issues/${n}/comments?since=${since}&per_page=100&page=${page}`,
        [],
        (v) => (Array.isArray(v) ? v : undefined),
      );
      for (const c of list) {
        const atMs = Date.parse(String(c.created_at ?? ""));
        if (Number.isFinite(atMs) && atMs >= sinceMs) out.push({ atMs, body: String(c.body ?? "") });
      }
      if (list.length < 100) return out;
    }
    return undefined;
  }

  /** The repo's open PRs that carry the label `name` (one page). */
  async labelledPulls(repo: string, name: string): Promise<number[]> {
    const issues = await this.json<{ number: number; pull_request?: unknown }[]>(
      "GET",
      `repos/${repo}/issues?state=open&labels=${name}&per_page=100`,
      [],
      (v) => (Array.isArray(v) ? v : undefined),
    );
    return issues.filter((i) => i.pull_request != null).map((i) => i.number);
  }

  /** The newest `n` commits on `branch`, newest first. */
  async recentCommits(repo: string, branch: string, n: number): Promise<string[]> {
    const list = await this.json<{ sha: string }[]>("GET", `repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${n}`, [], (v) =>
      Array.isArray(v) && v.every((c) => typeof (c as any)?.sha === "string") ? (v as { sha: string }[]) : undefined,
    );
    return list.map((c) => c.sha.toLowerCase());
  }

  /** The repo's default branch. */
  async defaultBranch(repo: string): Promise<string> {
    const r = await this.json<{ default_branch: string }>("GET", `repos/${repo}`, [], (v) =>
      typeof (v as any)?.default_branch === "string" ? (v as any) : undefined,
    );
    return r.default_branch;
  }

  /** The repo's newest 100 PRs, open or not, the one that changed last first. `more`: the page was full. */
  async recentPulls(repo: string): Promise<{ pulls: PullTimes[]; more: boolean }> {
    const pulls = await this.json<PullTimes[]>("GET", `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`, [], (v) => (Array.isArray(v) ? v : undefined));
    return { pulls, more: pulls.length >= 100 };
  }

  /** The repo's open PRs, newest first (one page). */
  openPulls(repo: string): Promise<OpenPull[]> {
    return this.json("GET", `repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=100`, [], (v) =>
      Array.isArray(v)
        ? (v as any[]).map((p) => ({
            number: p.number,
            draft: p.draft === true,
            head: p.head,
            title: String(p.title ?? ""),
            body: String(p.body ?? ""),
            labels: Array.isArray(p.labels) ? p.labels.map((l: { name?: unknown }) => String(l?.name ?? "")) : [],
          }))
        : undefined,
    );
  }

  /** Closed PRs that were merged, most recently updated first, paged until one was last updated before `sinceMs`. */
  async mergedPulls(repo: string, sinceMs: number): Promise<MergedPull[]> {
    const out: MergedPull[] = [];
    for (let page = 1; page <= MERGED_PAGES; page++) {
      const pulls = await this.json<ClosedPull[]>(
        "GET",
        `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${MERGED_PAGE}&page=${page}`,
        [],
        (v) => (Array.isArray(v) ? v : undefined),
      );
      const full = pulls.length === MERGED_PAGE;
      const last = pulls.at(-1);
      const lastAt = last?.updated_at ? parseMs(last.updated_at) : undefined;
      const passed = last === undefined || lastAt === undefined || lastAt < sinceMs;
      for (const p of pulls) {
        const m = merged(p);
        if (m) out.push(m);
      }
      if (!full || passed) break;
    }
    return out;
  }

  /** The merged PRs a commit came from. */
  async mergedPullsOf(repo: string, sha: string): Promise<MergedPull[]> {
    const pulls = await this.json<ClosedPull[]>("GET", `repos/${repo}/commits/${sha}/pulls`, [], (v) => (Array.isArray(v) ? v : undefined));
    return pulls.map(merged).filter((m): m is MergedPull => m !== undefined);
  }

  /**
   * GitHub's own answer on PR `n`'s reviews: `APPROVED`, `REVIEW_REQUIRED` or `CHANGES_REQUESTED`; undefined where
   * its base requires none, and (seen on a ruleset, 2026-11) while a conversation its base wants resolved is open: a
   * merge is then refused for that rule, whatever its approvals.
   */
  async reviewDecision(repo: string, n: number): Promise<string | undefined> {
    const [owner, name] = [ownerOf(repo), nameOf(repo)];
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequest(number: ${n}) { reviewDecision } } }`;
    const data = (await this.graphql(query, [["owner", owner], ["name", name]])) as { repository?: { pullRequest?: { reviewDecision?: unknown } | null } | null } | null;
    const pull = data?.repository?.pullRequest;
    if (pull == null) throw GhError.failed(`the reviews of ${repo}#${n} were not answered`);
    return typeof pull.reviewDecision === "string" ? pull.reviewDecision : undefined;
  }

  /**
   * `branch`'s rules: none where the repo's plan has no rules (a private repo of a free account, which GitHub answers
   * with a 403 that says to upgrade), as nothing can be required there. Any other refusal is an error.
   */
  private async branchRules(repo: string, branch: string): Promise<unknown> {
    const path = `repos/${repo}/rules/branches/${branch}`;
    const r = await this.call("GET", path);
    if (r.ok && Array.isArray(r.value)) return r.value;
    if (r.ok) throw GhError.failed(`gh api ${path} returned an unexpected shape`);
    if (noRulesOnPlan(r.status, r.message)) return [];
    throw TrainGitHub.failed(path, r.status, r.message);
  }

  /**
   * The repo's workflows, the checks `branch` requires and its rules. A read of the workflows or the required checks
   * failing is an error, never "no CI", once the others are read and `keep` has what they say; one of the rules' own
   * reads failing is named in `rules.unread`.
   */
  async ciConfig(repo: string, branch: string, keep?: (read: ReadRequirements) => void): Promise<BaseConfig> {
    const obj = (v: unknown) => (v !== null && typeof v === "object" ? v : undefined);
    const failed: unknown[] = [];
    const part = <T>(read: Promise<T>): Promise<T | undefined> => read.catch((error) => void failed.push(error));
    const listWorkflows = async () => {
      const workflows: unknown[] = [];
      for (let page = 1; ; page++) {
        const rows = ((await this.json("GET", `repos/${repo}/actions/workflows?per_page=100${page > 1 ? `&page=${page}` : ""}`, [], obj)) as { workflows?: unknown }).workflows;
        if (!Array.isArray(rows)) throw GhError.failed("GitHub omitted the workflow list");
        workflows.push(...rows);
        if (rows.length < 100) break;
      }
      return { workflows };
    };
    const workflows = await part(listWorkflows());
    const protection = await part(this.json("GET", `repos/${repo}/branches/${branch}`, [], obj));
    const rules = await part(this.branchRules(repo, branch));
    const classicRead = ciFromAnswers(undefined, protection, undefined);
    keep?.({
      ...(workflows && { workflows: ciFromAnswers(workflows, undefined, undefined).workflows }),
      ...(classicRead.requiredComplete && { classicChecks: classicRead.requiredChecks }),
      // Whether Code Quality is on is told by the workflows: with those unread, a rule for it counts.
      ...(rules !== undefined && { ruleChecks: ciFromAnswers(undefined, undefined, rules).requiredChecks, gates: gatesFromAnswers(workflows ?? { workflows: [{ path: QUALITY_PATH, state: "active" }] }, rules).gates }),
    });
    if (failed.length > 0) throw failed[0];
    const unread: string[] = [];
    const soft = async <T>(what: string, read: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await read();
      } catch (error) {
        unread.push(`${what}: ${(error as Error).message}`);
        return undefined;
      }
    };
    const classic = await soft("its branch protection", async () => {
      const [owner, name] = [ownerOf(repo), nameOf(repo)];
      const data = (await this.graphql(CLASSIC_RULE, [["owner", owner], ["name", name], ["ref", `refs/heads/${branch}`]])) as any;
      return (data?.repository?.ref?.branchProtectionRule ?? null) as unknown;
    });
    const settings = await soft("the repo's merge methods", () => this.json("GET", `repos/${repo}`, [], obj));
    const admin = (settings as { permissions?: { admin?: unknown } } | undefined)?.permissions?.admin === true;
    return { ...ciFromAnswers(workflows, protection, rules), ...gatesFromAnswers(workflows, rules), rules: { ...rulesFromAnswers(rules, classic, settings), unread, upToDate: upToDateFrom(rules, classic), admin } };
  }

  // ---- what other parts of the hub ask, each with the one call only it makes ----------------------------------------

  /** `base`...`head`: the base's commit, when the merge base was committed, and the files `head` changes. */
  async compare(repo: string, base: string, head: string): Promise<Comparison> {
    const path = `repos/${repo}/compare/${base}...${head}`;
    const c = await this.json<{ base_commit: { sha: string }; merge_base_commit?: { commit?: { committer?: { date?: string } } }; files?: ListedFile[] }>("GET", path, [], anObject);
    const date = c.merge_base_commit?.commit?.committer?.date;
    const mergeBaseAt = date ? seconds(date) : undefined;
    if (mergeBaseAt === undefined) throw GhError.failed(`gh api ${path}: no merge base time`);
    return { base: c.base_commit.sha, mergeBaseAt, files: (c.files ?? []).map(changedFile) };
  }

  /** The files commit `sha` changed, as GitHub lists them. */
  async commitFiles(repo: string, sha: string): Promise<ChangedFile[]> {
    const c = await this.json<{ files?: ListedFile[] }>("GET", `repos/${repo}/commits/${sha}`, [], anObject);
    return (c.files ?? []).map(changedFile);
  }

  /** Each path's last changes on the commit `at`, newest first (reverts.ts `historyQuery`). */
  async history(repo: string, at: string, paths: string[]): Promise<Version[][]> {
    const { query, vars } = historyQuery(ownerOf(repo), nameOf(repo), at, paths);
    const data = (await this.graphql(query, vars)) as any;
    const commit = data?.repository?.object ?? {};
    return paths.map((_, i) => {
      const nodes = commit[`f${i}`]?.nodes;
      return Array.isArray(nodes) ? nodes.map(version).filter((v): v is Version => v !== undefined) : [];
    });
  }

  /** Turns off strict status checks on `base`, in the rulesets and the classic protection `u` names, and nothing else. */
  async turnOffStrict(repo: string, base: string, u: UpToDate): Promise<void> {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fleetd-up-to-date-"));
    try {
      for (const id of u.rulesets) {
        const path = `repos/${repo}/rulesets/${id}`;
        const got = await this.get(path);
        if (!got.ok) throw new Error(`gh api ${path} failed: ${got.message}`);
        const file = join(dir, `ruleset-${id}.json`);
        writeFileSync(file, JSON.stringify({ rules: withoutUpToDate((got.value as { rules?: unknown })?.rules) }));
        await this.putJson(path, file);
      }
      if (u.classic) {
        const file = join(dir, "classic.json");
        writeFileSync(file, JSON.stringify({ strict: false }));
        await this.putJson(`repos/${repo}/branches/${base}/protection/required_status_checks`, file, "PATCH");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** GitHub's revert of merged PR `n`, as a PR of its own with `body`. */
  async revertPull(repo: string, n: number, body: string): Promise<{ number: number; url: string }> {
    const slash = repo.indexOf("/");
    const vars: [string, string][] = [
      ["owner", repo.slice(0, slash)],
      ["name", repo.slice(slash + 1)],
    ];
    const found = (await this.graphql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequest(number:${n}){id}}}`, vars)) as any;
    const id = found?.repository?.pullRequest?.id;
    if (typeof id !== "string") throw new Error(`no node id for #${n}`);
    // GitHub titles it `Revert "<the PR's title>"`.
    const made = (await this.graphql(
      "mutation($id:ID!,$body:String!){revertPullRequest(input:{pullRequestId:$id,body:$body}){revertPullRequest{number url}}}",
      [
        ["id", id],
        ["body", body],
      ],
    )) as any;
    const pr = made?.revertPullRequest?.revertPullRequest;
    if (typeof pr?.number !== "number" || typeof pr?.url !== "string") throw new Error("GitHub answered without the revert PR");
    return { number: pr.number, url: pr.url };
  }

  /** People's findings that still stand on each of the PRs `numbers`, in one query (reviews/people_rules.ts). */
  async people(repo: string, numbers: number[]): Promise<Map<number, PersonFinding[]>> {
    const [owner, name] = [ownerOf(repo), nameOf(repo)];
    const data = await this.graphql(peopleQuery(numbers), [
      ["owner", owner ?? ""],
      ["name", name ?? ""],
    ]);
    return readPeople(data, numbers);
  }

  async replyToReview(repo: string, n: number, replyTo: string, body: string): Promise<void> {
    if (!/^[1-9]\d*$/.test(replyTo)) throw GhError.failed("Invalid GitHub review comment id.");
    await this.json("POST", `repos/${repo}/pulls/${n}/comments/${replyTo}/replies`, [["body", body]], v => v ?? null);
  }

  /** Posts the review's comment on PR `n`: its id. */
  async postReviewComment(repo: string, n: number, body: string): Promise<number> {
    const made = await this.exchange("POST", `repos/${repo}/issues/${n}/comments`, ACCEPT, [["body", body]]);
    if (!made.ok) throw new Error(`GitHub refused the review comment (HTTP ${made.status}): ${made.message}`);
    const id = (JSON.parse(made.text) as { id?: unknown }).id;
    if (typeof id !== "number") throw new Error("GitHub's answer to the review comment had no id");
    return id;
  }

  /** Edits review comment `id`; false when someone deleted it. */
  async editReviewComment(repo: string, id: CommentId, body: string): Promise<boolean> {
    const edited = await this.exchange("PATCH", `repos/${repo}/issues/comments/${id}`, ACCEPT, [["body", body]]);
    if (!edited.ok && edited.status !== 404) throw new Error(`GitHub refused to edit the review comment (HTTP ${edited.status}): ${edited.message}`);
    return edited.ok;
  }

  /** A GET for a watcher: its answer, or an error with GitHub's status and words. */
  private async seen(path: string): Promise<unknown> {
    const got = await this.get(path);
    if (!got.ok) throw new Error(`GitHub answered ${got.status} for ${path.split("?")[0]}: ${got.message}`);
    return got.value;
  }

  /** `base`'s newest commit with its checks and statuses; the default branch without a `base`. */
  async baseState(repo: string, base?: string): Promise<BranchState> {
    const branch = base ?? str(((await this.seen(`repos/${repo}`)) as { default_branch?: unknown }).default_branch) ?? "main";
    const commit = (await this.seen(`repos/${repo}/commits/${encodeURIComponent(branch)}`)) as {
      sha?: unknown;
      commit?: { message?: unknown; committer?: { date?: unknown } };
    };
    const sha = str(commit.sha);
    if (sha === undefined) return { branch, checks: [], statuses: [] };
    const [runs, status] = (await Promise.all([
      this.seen(`repos/${repo}/commits/${sha}/check-runs?per_page=100`),
      this.seen(`repos/${repo}/commits/${sha}/status`),
    ])) as [
      { check_runs?: CheckRun[] },
      { statuses?: { context: string; state: string; target_url?: string | null }[] },
    ];
    const checks = latest(Array.isArray(runs.check_runs) ? runs.check_runs : []).map((c) => ({
      name: c.name,
      status: c.status,
      conclusion: c.conclusion,
      startedAt: c.started_at,
      completedAt: c.completed_at,
      url: c.html_url,
    }));
    const statuses = (Array.isArray(status.statuses) ? status.statuses : []).map((s) => ({ context: s.context, state: s.state, url: s.target_url }));
    const at = str(commit.commit?.committer?.date);
    const said = str(commit.commit?.message)?.split("\n")[0];
    return { branch, head: { sha, ...(at ? { at } : {}), ...(said ? { message: said } : {}) }, checks, statuses };
  }

  /** Whether the repo has any GitHub deployment. */
  async hasDeployments(repo: string): Promise<boolean> {
    const list = await this.seen(`repos/${repo}/deployments?per_page=1`);
    return Array.isArray(list) && list.length > 0;
  }

  /** The newest deployment in each environment, at most 8 of them, each with its latest status. */
  async deployments(repo: string): Promise<Deployment[]> {
    const list = (await this.seen(`repos/${repo}/deployments?per_page=50`)) as { id: number; environment: string; ref?: string; sha?: string; created_at?: string }[];
    const newest = new Map<string, Deployment>();
    for (const d of Array.isArray(list) ? list : []) {
      if (newest.has(d.environment) || newest.size >= 8) continue;
      newest.set(d.environment, { id: d.id, environment: d.environment, ...(d.ref ? { ref: d.ref } : {}), ...(d.sha ? { sha: d.sha } : {}), ...(d.created_at ? { createdAt: d.created_at } : {}) });
    }
    await Promise.all(
      [...newest.values()].map(async (d) => {
        const statuses = (await this.seen(`repos/${repo}/deployments/${d.id}/statuses?per_page=1`)) as {
          state?: string;
          created_at?: string;
          description?: string;
          log_url?: string;
          environment_url?: string;
        }[];
        const s = Array.isArray(statuses) ? statuses[0] : undefined;
        if (!s) return;
        if (s.state) d.state = s.state;
        if (s.created_at) d.stateAt = s.created_at;
        if (s.description) d.description = s.description;
        const url = s.log_url || s.environment_url;
        if (url) d.url = url;
      }),
    );
    return [...newest.values()];
  }

  /**
   * GitHub's view of `repo` before it is added (projects/inspect.ts): what can't be read is named in it, gh missing or
   * signed out included. `no_access` when gh is signed in but can't see the repo.
   */
  async inspectRepo(repo: string, local: RepoFacts | undefined): Promise<ProjectInspect | { kind: "no_access" }> {
    const answers: GitHubAnswers = noAnswers();
    const notes: string[] = [];
    let ghOk = true;
    try {
      const got = await this.get(`repos/${repo}`);
      if (got.ok) answers.repo = got.value;
      else if (got.status === 404) return { kind: "no_access" };
      else answers.unread.push(`${repo} (HTTP ${got.status}: ${got.message})`);
    } catch (e) {
      if (!(e instanceof GhError)) throw e;
      if (e.kind === "failed" || e.kind === "unavailable") answers.unread.push(`${repo} (${e.message})`);
      else {
        ghOk = false;
        notes.push(e.message);
      }
    }
    if (answers.repo !== undefined) {
      const v = answers.repo as { default_branch?: unknown } | null;
      const branch = typeof v?.default_branch === "string" ? v.default_branch : "main";
      const read = async (path: string): Promise<{ ok: true; value: unknown } | { ok: false; why: string }> => {
        try {
          const got = await this.get(path);
          if (got.ok) return got;
          // A private repo of a free account has no branch rules or rulesets, as the merge train reads its 403 too.
          if (noRulesOnPlan(got.status, got.message) && path.includes("/rules")) return { ok: true, value: [] };
          return { ok: false, why: `HTTP ${got.status}: ${got.message}` };
        } catch (e) {
          if (!(e instanceof GhError)) throw e;
          return { ok: false, why: e.message };
        }
      };
      const [b, rules, sets, wf] = await Promise.all([
        read(`repos/${repo}/branches/${branch}`),
        read(`repos/${repo}/rules/branches/${branch}`),
        read(`repos/${repo}/rulesets`),
        read(`repos/${repo}/actions/workflows`),
      ]);
      const take = (what: string, got: { ok: true; value: unknown } | { ok: false; why: string }) => {
        if (got.ok) return got.value;
        answers.unread.push(`${what} (${got.why})`);
        return undefined;
      };
      answers.branch = take("branch protection", b);
      answers.rules = take("branch rules", rules);
      answers.workflows = take("workflows", wf);
      // Without ruleset names the rules still apply; they show as "ruleset <id>".
      if (sets.ok) answers.rulesets = sets.value;
    }
    return build(repo, answers, local, notes, ghOk);
  }

  /** The login gh is signed in as, or why GitHub didn't say. */
  async login(): Promise<{ login: string } | { why?: string }> {
    const me = await this.get("user");
    if (!me.ok) return { why: me.message };
    const login = (me.value as { login?: unknown } | null)?.login;
    return typeof login === "string" ? { login } : {};
  }

  /** Whether GitHub shows gh's login a repo of that name; a refusal counts as none, for the create to say why. */
  async repoExists(repo: string): Promise<boolean> {
    return (await this.get(`repos/${repo}`)).ok;
  }

  /** Makes `want` on GitHub, with a README as its first commit; `login`, the account gh is signed in as. */
  async createRepo(want: RepoCreateCall, login: string): Promise<RepoMade> {
    const { path, body } = createRequest(want, login);
    const full = `${ownerOfNew(want, login)}/${want.name}`;
    const fields: [string, string][] = [["name", body.name], ...(body.description !== undefined ? [["description", body.description] as [string, string]] : [])];
    const out = await this.exchange("POST", path, ACCEPT, fields, ["-F", `private=${body.private}`, "-F", "auto_init=true"]);
    if (!out.ok) {
      let said = out.message.trim().replace(/\.$/u, "");
      try {
        said = githubSaid(JSON.parse(out.body ?? "")) || said;
      } catch {}
      return { kind: "refused", status: out.status, said };
    }
    let made = full;
    let url = cloneUrl(full);
    try {
      const got = JSON.parse(out.text) as { full_name?: unknown; html_url?: unknown };
      if (typeof got.full_name === "string") made = got.full_name;
      if (typeof got.html_url === "string") url = got.html_url;
    } catch {}
    return { kind: "created", repo: made, url };
  }

  /** `gh repo list` with gh's own login on this machine: its repos, then each of its orgs'. */
  repoList(): Promise<GhRepos> {
    return ghRepoList();
  }

  // Issues as orders are GitHub's alone: these are `GitHubIssueReads`, on no host's interface.

  /** The repo's open issues labelled `fleetd`, newest update first: one page of 100. */
  async labelledIssues(repo: string): Promise<IssueSeen[]> {
    const path = `repos/${repo}/issues?labels=${ISSUE_LABEL}&state=open&sort=updated&direction=desc&per_page=100`;
    const r = await this.exchange("GET", path, ACCEPT);
    if (!r.ok) throw issueFailed(path, r);
    const list = parsed(r.text);
    return Array.isArray(list) ? list.flatMap((v) => readIssue(repo, v) ?? []) : [];
  }

  /** One issue, with who closed it; undefined when GitHub has none (deleted, or a PR). */
  async issue(repo: string, n: number): Promise<{ issue: IssueSeen; closedBy?: string } | undefined> {
    const path = `repos/${repo}/issues/${n}`;
    const r = await this.exchange("GET", path, ACCEPT);
    if (!r.ok && (r.status === 404 || r.status === 410)) return undefined;
    if (!r.ok) throw issueFailed(path, r);
    const v = parsed(r.text) as { closed_by?: { login?: unknown } | null } | undefined;
    const issue = readIssue(repo, v);
    if (!issue) return undefined;
    const by = v?.closed_by?.login;
    return typeof by === "string" ? { issue, closedBy: by } : { issue };
  }

  /** The last times issue `n` was labelled `fleetd`, oldest first. */
  async labellings(repo: string, n: number): Promise<Labelling[]> {
    const [owner, name] = [ownerOf(repo), nameOf(repo)];
    // The number is the hub's own integer; owner and name go as variables, which also pick the App's token.
    const query =
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { issue(number: ${Math.trunc(n)}) { ` +
      `timelineItems(itemTypes: [LABELED_EVENT], last: ${LABELLINGS}) { nodes { ... on LabeledEvent { id createdAt ` +
      "label { name } actor { login __typename } } } } } } }";
    const data = (await this.graphql(query, [
      ["owner", owner ?? ""],
      ["name", name ?? ""],
    ])) as { repository?: { issue?: { timelineItems?: { nodes?: unknown[] } } | null } | null } | null;
    const nodes = data?.repository?.issue?.timelineItems?.nodes ?? [];
    const out: Labelling[] = [];
    for (const node of nodes) {
      const e = node as { id?: unknown; createdAt?: unknown; label?: { name?: unknown }; actor?: { login?: unknown; __typename?: unknown } | null };
      if (typeof e.id !== "string" || typeof e.createdAt !== "string") continue;
      if (typeof e.label?.name !== "string" || e.label.name.toLowerCase() !== ISSUE_LABEL) continue;
      const login = typeof e.actor?.login === "string" ? e.actor.login : "";
      out.push({ id: e.id, at: e.createdAt, actor: login || "someone", actorIsBot: e.actor?.__typename !== "User" });
    }
    return out;
  }

  /** Whether `login` may push to the repo. */
  async canWrite(repo: string, login: string): Promise<boolean> {
    if (!isLogin(login)) return false;
    const r = await this.get(`repos/${repo}/collaborators/${login}/permission`);
    // Not a collaborator at all: GitHub answers 404.
    if (!r.ok && r.status === 404) return false;
    if (!r.ok) throw issueFailed("the labeller's permission", r);
    return mayPush(r.value as { permission?: unknown; role_name?: unknown });
  }

  /** Comments on issue or PR `n`. */
  async commentOnIssue(repo: string, n: number, body: string): Promise<void> {
    const path = `repos/${repo}/issues/${n}/comments`;
    const r = await this.exchange("POST", path, ACCEPT, [["body", body]]);
    if (!r.ok) throw issueFailed(path, r);
  }

  /** Sets PR `n`'s description, for the issue's `Fixes` line. */
  async setPullBody(repo: string, n: number, body: string): Promise<void> {
    const path = `repos/${repo}/pulls/${n}`;
    const r = await this.exchange("PATCH", path, ACCEPT, [["body", body]]);
    if (!r.ok) throw issueFailed(path, r);
  }
}

/** What the issues area asks of the train's reader: issues are GitHub's alone, so no host's interface has them. */
export type GitHubIssueReads = Pick<TrainGitHub, "labelledIssues" | "issue" | "labellings" | "canWrite" | "commentOnIssue" | "setPullBody" | "pull">;

/** The last labellings of an issue that GraphQL reads, newest last; far more than an issue is ever labelled again. */
const LABELLINGS = 20;

const issueFailed = (path: string, r: { status: number; message: string }) => new Error(`gh api ${path}: ${r.status} ${r.message}`);

function parsed(text: string): unknown {
  try {
    return JSON.parse(text === "" ? "null" : text);
  } catch {
    return undefined;
  }
}

type ListedFile = { filename: string; previous_filename?: string | null; sha?: string | null; status: string };

const anObject = (v: unknown) => (v !== null && typeof v === "object" ? (v as any) : undefined);

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

const seconds = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
};

const changedFile = (f: ListedFile): ChangedFile => ({
  path: f.filename,
  ...(f.previous_filename ? { previous: f.previous_filename } : {}),
  ...(f.sha ? { blob: f.sha.toLowerCase() } : {}),
  status: f.status,
});

/** One change of a file, from its node in `historyQuery`'s answer. */
function version(node: any): Version | undefined {
  if (typeof node?.oid !== "string" || typeof node.committedDate !== "string") return undefined;
  const at = seconds(node.committedDate);
  if (at === undefined) return undefined;
  const v: Version = { commit: node.oid.toLowerCase(), subject: typeof node.messageHeadline === "string" ? node.messageHeadline : "", at };
  if (typeof node.file?.oid === "string") v.blob = node.file.oid.toLowerCase();
  return v;
}
