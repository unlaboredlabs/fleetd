import type { MergeMethod } from "../../hub/train/host_types.ts";
import { type Api, bool, ensure, list, name, number, one, query, root, row, rows } from "./api.ts";

// Evaluate on the actual target branch. A permission to bypass rules isn't a
// permission fleetd can use, even when it comes from an inherited org rule.
export async function rules(api: Api, repo: string, branch: string) {
  const page = await api.get(query(root(repo) + "/rulesets/evaluate", { branch: name(branch) }));
  ensure(page.branch === branch && page.context === "pull_request");
  let bypass = bool(page.bypassed);
  let approvals = 0,
    dismissStale = false,
    strict = false;
  let methods: MergeMethod[] = ["squash", "rebase", "merge"];
  const names = new Set<string>();
  const required = new Map<string, Set<string | undefined>>();
  function requireCheck(context: unknown, app?: unknown) {
    const title = name(context);
    if (!required.has(title)) required.set(title, new Set());
    required.get(title)!.add(app === undefined ? undefined : name(app));
  }
  for (const r of rows(page.rules)) {
    if (one(r.enforcement, "active", "evaluate") !== "active") continue;
    names.add(name(r.rulesetName));
    bypass ||= bool(r.bypassed);
    const p = row(r.parameters);
    switch (name(r.ruleType)) {
      case "require_status_checks":
        strict ||= bool(p.strict);
        if (p.contexts !== undefined) for (const c of list(p.contexts)) requireCheck(c);
        if (p.checks !== undefined) for (const c of rows(p.checks)) requireCheck(c.context, c.appId);
        ensure(p.contexts !== undefined || p.checks !== undefined);
        break;
      case "require_pull_request":
        approvals = Math.max(approvals, number(p.min_approvals));
        dismissStale ||= bool(p.dismiss_stale_reviews);
        break;
      case "require_linear_history":
        methods = methods.filter((m) => m !== "merge");
        break;
      case "require_merge_strategy": {
        const allowed = list(p.allowed_strategies);
        methods = methods.filter((m) => allowed.includes(m));
        break;
      }
      case "require_signatures":
      case "restrict_pushes":
      case "restrict_deletions":
      case "restrict_force_pushes":
      case "restrict_creations":
      case "require_deployments":
      case "restrict_file_paths":
        break; // Enforced by GitCafe at publication.
      default:
        ensure(false, "unknown branch rule");
    }
  }
  return { required, methods, approvals, dismissStale, strict, bypass, names: [...names] };
}
