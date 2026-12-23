import type { CheckRun } from "../hub/train/checks.ts";
import { type BaseConfig, UNSUPPORTED } from "../hub/train/host_types.ts";
import { isRed } from "../hub/train/rules.ts";
import { TRAIN_CONTEXT } from "../hub/train/text.ts";
import { branchSha } from "./origin_code.ts";
import { actor, type Api, count, date, ensure, flag, list, repoPath, type Row, row, segment, sha, text } from "./origin_api.ts";

// Display names are not identities. Escape each key independently so "/" in a key cannot change its meaning.
function identity(kind: string, id: string, suite: string, run?: string) {
  ensure(["app", "service_account", "user"].includes(kind));
  return [kind, id, suite, ...(run === undefined ? [] : [run])].map(segment).join("/");
}

// `*` and `?` within one name, `**` alone in its place any names (none too, but at the end), as Bun.Glob reads them.
export function globbed(pattern: string, ref: string): boolean {
  const names = ref.split("/");
  const parts = pattern.split("/").map(p => p === "**" ? p : new RegExp("^" + p.replace(/[.+^$()|]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".") + "$", "su"));
  const from = (p: number, n: number): boolean => {
    const part = parts[p];
    if (part === undefined) return n === names.length;
    if (part === "**") return p + 1 === parts.length ? n < names.length : from(p + 1, n) || (n < names.length && from(p, n + 1));
    return n < names.length && (part as RegExp).test(names[n]!) && from(p + 1, n + 1);
  };
  return from(0, 0);
}

function applies(patterns: unknown, branch: string, main: string) {
  return list(patterns).some(v => {
    const pattern = text(v);
    if (pattern === "~ALL") return true;
    if (pattern === "~DEFAULT_BRANCH") return branch === main;
    ensure(pattern.startsWith("refs/heads/") && !/[\\[\]{}!]/.test(pattern), "Unknown Origin branch pattern");
    return globbed(pattern, "refs/heads/" + branch);
  });
}

// Origin accepts both spellings in pull_request parameters, with camelCase taking precedence.
function parameter(p: Row, key: string) {
  return key in p ? p[key] : p[key.replace(/[A-Z]/g, c => "_" + c.toLowerCase())];
}

/** The pull_request settings fleetd can't satisfy: `policy` refuses every pull request into a branch that has one. */
const BLOCKING = ["dismissStaleReviewsOnPush", "requireLastPushApproval", "requiredReviewThreadResolution"] as const;

/**
 * For the screens, before any pull request meets them: the settings on `branch` that `policy` refuses for, each with
 * its ruleset, and whether the branch requires fleetd/train from this app. Reads what `policy` reads and refuses nothing.
 */
export async function blocking(api: Api, repo: string, branch: string, appId?: string) {
  const meta = await api.meta(repo);
  const found: { rule: string; ruleset: string }[] = [];
  let train = false;
  for (const set of list((await api.get(repoPath(repo) + "/rulesets")).rulesets).map(row)) {
    if (set.enforcement !== "active" || set.kind !== "merge_branch") continue;
    if (!applies(set.includedRefNames, branch, meta.defaultBranch) || applies(set.excludedRefNames ?? [], branch, meta.defaultBranch)) continue;
    for (const rule of list(set.rules).map(row)) {
      const p = row(rule.parameters ?? {});
      if (rule.ruleType === "pull_request") {
        for (const key of BLOCKING) if (flag(parameter(p, key) ?? false)) found.push({ rule: key, ruleset: text(set.name) });
      } else if (rule.ruleType === "require_status_checks") {
        train ||= list(p.requiredChecks).map(row).some(c => c.actorKind === "app" && c.actorId === appId && c.groupKey === "fleetd" && c.runKey === "train");
      }
    }
  }
  return { blocking: found, train };
}

export async function policy(api: Api, repo: string, branch: string, appId?: string) {
  const meta = await api.meta(repo);
  const sets = list((await api.get(repoPath(repo) + "/rulesets")).rulesets).map(row);
  const names: string[] = [], required = new Set<string>();
  let { merge, squash } = meta;
  let reviews = 0, approval = false, strict = false;
  for (const set of sets) {
    if (set.enforcement === "disabled" || set.enforcement === "evaluate") continue;
    ensure(set.enforcement === "active");
    if (set.kind === "push_tag") continue;
    if (set.kind !== "push_repository") {
      ensure(set.kind === "merge_branch" || set.kind === "push_branch");
      if (!applies(set.includedRefNames, branch, meta.defaultBranch) || applies(set.excludedRefNames ?? [], branch, meta.defaultBranch)) continue;
    }
    names.push(text(set.name));
    for (const actor of list(set.bypassActors ?? []).map(row)) {
      if (actor.app) ensure(appId && text(row(actor.app).id) !== appId, "Remove the Origin app rule bypass before merging");
      else ensure(actor.user || actor.group);
    }
    for (const rule of list(set.rules).map(row)) {
      const p = row(rule.parameters ?? {});
      if (set.kind === "push_branch" || set.kind === "push_repository") {
        if (rule.ruleType === "required_linear_history") merge = false;
        else if (set.kind === "push_repository" && rule.ruleType === "max_file_size") continue;
        else ensure(["deletion", "non_fast_forward", "block_direct_updates", "block_merges", "ref_name_pattern"].includes(text(rule.ruleType)));
      } else if (rule.ruleType === "require_branch_up_to_date") strict = true;
      else if (rule.ruleType === "pull_request") {
        for (const key of BLOCKING) {
          ensure(!flag(parameter(p, key) ?? false), `Origin rule ${key} blocks every matching pull request`);
        }
        reviews = Math.max(reviews, count(parameter(p, "requiredApprovingReviewCount") ?? 1));
        approval ||= reviews > 0 || flag(parameter(p, "requireCodeOwnerReview") ?? false) || list(parameter(p, "requiredReviewers") ?? []).length > 0;
        const allowed = parameter(p, "allowedMergeMethods");
        if (allowed !== undefined) {
          const methods = list(allowed);
          merge &&= methods.includes("merge");
          squash &&= methods.includes("squash");
        }
      } else {
        ensure(rule.ruleType === "require_status_checks", "Unknown Origin merge rule");
        const checks = list(p.requiredChecks).map(row);
        for (const c of checks) {
          const key = identity(text(c.actorKind), text(c.actorId), text(c.groupKey), c.runKey === undefined ? undefined : text(c.runKey));
          required.add(c.actorKind === "app" && c.actorId === appId && c.groupKey === "fleetd" && c.runKey === "train" ? TRAIN_CONTEXT : key);
        }
      }
    }
  }
  ensure(squash || merge, "Origin allows no common merge method on this branch");
  const config: BaseConfig = {
    requiredChecks: [...required], requiredComplete: true, workflows: [],
    rules: { method: squash ? "squash" : "merge", approval, dismissStale: false, unread: [],
      upToDate: { classic: strict, rulesets: [], orgRulesets: [] } },
  };
  return { config, merge, squash, strict, reviews, names };
}

type Attempt = { id: string; head: string; suite: string; key: string; reporter: string; updated: number; canRetry: boolean };

function attempt(r: Row) {
  const owner = actor(r.actor);
  return { id: text(r.id), head: sha(r.sha), suite: text(row(r.checkSuite).id), key: text(r.key),
    reporter: owner.id, updated: Date.parse(date(r.externalUpdatedAt)), canRetry: flag(r.isRerequestable ?? false) };
}

/** Supplied by the train for this installation. record durably keeps the maximum before returning. */
export type OriginRerequests = {
  read(repo: string, head: string): Promise<ReadonlyMap<string, number>>;
  record(repo: string, head: string, name: string, at: number): Promise<void>;
};

export function originChecks(api: Api, appId?: string, rerequests?: OriginRerequests) {
  // HostApi reruns by numeric id. Origin orders by externalUpdatedAt. Never guess which opaque id a tie meant.
  const handles = new Map<string, (Attempt & { name: string }) | null>();
  const handle = (repo: string, id: number) => JSON.stringify([repo, id]);

  async function readChecks(repo: string, head: string, base?: string, required?: string[]) {
    const path = `${repoPath(repo)}/commits/${sha(head)}`;
    const runs = await api.all(path + "/check-runs", "checkRuns");
    const suites = runs.length ? await api.all(path + "/check-suites", "checkSuites") : [];
    const requested = await rerequests?.read(repo, head);
    const groups = new Map<string, CheckRun[]>();
    const seen = new Set<string>();
    const results: CheckRun[] = [];
    let baseSha: string | undefined;
    for (const r of runs) {
      const a = attempt(r);
      const suite = suites.find(s => s.id === a.suite);
      const owner = actor(r.actor);
      ensure(suite && suite.sha === head && a.head === head && suite.baseSha === r.baseSha);
      const producer = actor(suite.actor);
      ensure(owner.id === producer.id && owner.kind === producer.kind);
      const group = identity(owner.kind, owner.id, text(suite.key));
      const key = identity(owner.kind, owner.id, text(suite.key), a.key);
      ensure(!seen.has(key));
      seen.add(key);
      const name = owner.kind === "app" && owner.id === appId && suite.key === "fleetd" && a.key === "train" ? TRAIN_CONTEXT : key;
      const status = text(r.status);
      ensure(["queued", "in_progress", "completed", "rerequested", "failing"].includes(status));
      if (status === "completed") ensure(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale"].includes(text(r.conclusion)));
      const floor = requested?.get(key);
      if (status === "rerequested") {
        const at = Date.parse(date(r.rerequestedAt));
        if (at > (floor ?? 0)) await rerequests?.record(repo, head, key, at);
      } else ensure(r.rerequestedAt === undefined);
      if (r.baseSha && base) {
        baseSha ??= await branchSha(api, repo, base);
      }
      const stale = (floor !== undefined && a.updated <= floor) || (r.baseSha !== undefined && sha(r.baseSha) !== baseSha);
      const run: CheckRun = {
        id: a.updated, name, status: stale || status === "rerequested" ? "queued" : status,
        conclusion: !stale && status === "completed" ? text(r.conclusion) : null,
        app: { slug: owner.id }, head_sha: head, html_url: r.detailsUrl ? text(r.detailsUrl) : undefined,
        started_at: r.startedAt ? date(r.startedAt) : undefined, completed_at: r.completedAt && !stale ? date(r.completedAt) : undefined,
      };
      const token = handle(repo, run.id);
      const prior = handles.get(token);
      handles.set(token, prior === undefined || prior?.id === a.id ? { ...a, name: key } : null);
      results.push(run);
      const members = groups.get(group) ?? [];
      members.push(run);
      groups.set(group, members);
    }
    // Even a temporarily missing run must not turn a re-request into "no CI".
    for (const key of requested?.keys() ?? []) {
      ensure(seen.has(key), "Waiting for a fresh result from Origin for " + key);
    }
    if (base && results.length) {
      // A rule with no runKey requires every current run in the suite. Only emit a rollup for such a rule.
      for (const name of required ?? (await policy(api, repo, base, appId)).config.requiredChecks) {
        const members = groups.get(name);
        if (!members) continue;
        const failed = members.find(isRed);
        const pending = members.find(r => r.status !== "completed");
        const newest = Math.max(...members.map(r => r.id));
        results.push({ ...(failed ?? pending ?? members[0]!), name, id: failed?.id ?? newest });
      }
    }
    return { runs: results, baseSha };
  }

  async function checkRuns(repo: string, head: string, base?: string) {
    return (await readChecks(repo, head, base)).runs;
  }

  return {
    readChecks, checkRuns, allCheckRuns: checkRuns,
    async rerunJob(repo: string, job: number) {
      const known = handles.get(handle(repo, job));
      if (!known?.canRetry || !rerequests) return UNSUPPORTED;
      const path = `${repoPath(repo)}/check-runs/${segment(known.id)}`;
      const run = await api.get(path);
      const a = attempt(run);
      ensure(a.id === known.id && a.head === known.head && a.key === known.key && a.suite === known.suite && a.reporter === known.reporter && a.updated === job);
      if (!a.canRetry || run.status !== "completed") return UNSUPPORTED;
      // A timeout may already have scheduled it. Keep the floor even after a fresh result, since a cancelled
      // attempt can uncover an earlier pass. Only the provider's stamp orders its reports.
      await rerequests.record(repo, a.head, known.name, Math.max(Date.now(), job));
      const answer = row(await api.request("POST", path + "/rerequest", {}));
      ensure(answer.id === a.id && answer.status === "rerequested" && answer.sha === a.head);
      await rerequests.record(repo, a.head, known.name, Date.parse(date(answer.rerequestedAt)));
    },
    async postTrainStatus(repo: string, head: string, description: string) {
      const externalUpdatedAt = new Date().toISOString();
      const data = row(await api.request("POST", repoPath(repo) + "/check-runs", {
        headSha: sha(head), checkSuite: { key: "fleetd", name: "fleetd", externalId: head },
        checkRun: { key: "train", name: TRAIN_CONTEXT, externalId: head, status: "completed", conclusion: "success",
          externalUpdatedAt, output: { title: TRAIN_CONTEXT, summary: description } },
      }));
      ensure(["created", "updated", "unchanged"].includes(text(data.outcome)));
      const suite = row(data.checkSuite), run = row(data.checkRun);
      const a = attempt(run), owner = actor(suite.actor);
      ensure(owner.kind === "app" && (!appId || owner.id === appId) && owner.id === a.reporter && actor(run.actor).kind === "app");
      ensure(a.suite === suite.id && suite.key === "fleetd" && suite.sha === head && a.head === head && a.key === "train");
      ensure(run.status === "completed" && run.conclusion === "success" && a.updated >= Date.parse(externalUpdatedAt));
    },
  };
}
