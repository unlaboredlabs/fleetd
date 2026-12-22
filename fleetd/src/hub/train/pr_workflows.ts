// Whether a repo's workflow files run on a PR, by their `on:` as GitHub reads it: a repo whose only workflow deploys
// on pushes to main has no CI for its PRs, and one whose files can't be told for sure is taken to have some.
import { obj, on, parseYaml } from "./next_rules.ts";

/** A PR as its workflows' triggers see it: `head` its branch, `paths` the files it changes (undefined: not read). */
export type PrShape = { base: string; head: string; paths?: string[] };

/** Events that never start a run for a PR's commits: a schedule, a person's own act, a release, another run's end. */
const NOT_ON_PRS = new Set([
  "branch_protection_rule", "check_run", "check_suite", "delete", "discussion", "discussion_comment", "fork", "gollum", "issue_comment", "issues", "label",
  "merge_group", "milestone", "page_build", "public", "pull_request_review", "pull_request_review_comment", "registry_package", "release",
  "repository_dispatch", "schedule", "status", "watch", "workflow_call", "workflow_dispatch", "workflow_run",
]);
/** What happens to a PR only as it leaves the train. */
const PR_LEAVES = ["closed", "converted_to_draft"];
/** GitHub filters by path on a diff's first files only, so a longer one is never taken as filtered out. */
const PATHS_MAX = 300;

/** A GitHub filter pattern (`*`, `**`, `?`, `+`, `[…]`) as a RegExp; undefined when it isn't one. */
function pattern(glob: string): RegExp | undefined {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (glob.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?" || c === "+") out += c;
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) return undefined;
      out += glob.slice(i, end + 1);
      i = end;
    } else {
      const literal = c === "\\" ? glob[++i] : c;
      if (literal === undefined) return undefined;
      out += literal.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`^${out}$`);
  } catch {
    return undefined;
  }
}

/** Whether `name` passes a list of patterns, where a later `!` one takes back what an earlier one matched; undefined: can't tell. */
function passes(name: string, globs: string[]): boolean | undefined {
  if (globs.every((g) => g.startsWith("!"))) return undefined;
  let matched = false;
  for (const glob of globs) {
    const not = glob.startsWith("!");
    const re = pattern(not ? glob.slice(1) : glob);
    if (!re) return undefined;
    if (re.test(name)) matched = !not;
  }
  return matched;
}

/** A filter's patterns; undefined when it has a shape GitHub wouldn't take. */
function globs(v: unknown): string[] | undefined {
  if (typeof v === "string") return [v];
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
}

/** Whether an event's `branches` or `branches-ignore` leaves `branch` out for sure. */
function leavesOutBranch(filter: Record<string, unknown>, branch: string): boolean {
  if ("branches" in filter) {
    const list = globs(filter.branches);
    return list !== undefined && passes(branch, list) === false;
  }
  if (!("branches-ignore" in filter)) return false;
  const list = globs(filter["branches-ignore"]);
  return list !== undefined && passes(branch, list) === true;
}

/** Whether a PR event's `paths` or `paths-ignore` leaves the PR's files out for sure; "paths" when they decide and aren't read. */
function leavesOutPaths(filter: Record<string, unknown>, paths: string[] | undefined): boolean | "paths" {
  const key = "paths" in filter ? "paths" : "paths-ignore";
  if (!(key in filter)) return false;
  const list = globs(filter[key]);
  if (list === undefined) return false;
  if (paths === undefined) return "paths";
  if (paths.length === 0 || paths.length > PATHS_MAX) return false;
  return paths.every((p) => passes(p, list) === (key === "paths-ignore"));
}

/** Whether the event `name`, with its filters, starts a run for the PR's commits. */
function starts(name: string, raw: unknown, pr: PrShape): boolean | "paths" {
  if (NOT_ON_PRS.has(name)) return false;
  const filter = obj(raw) ?? {};
  if (name === "push") {
    // A push of tags alone, or of branches the PR's own isn't one of.
    const tagsOnly = ["tags", "tags-ignore"].some((k) => k in filter) && !["branches", "branches-ignore"].some((k) => k in filter);
    return !tagsOnly && !leavesOutBranch(filter, pr.head);
  }
  if (name !== "pull_request" && name !== "pull_request_target") return true;
  const types = globs(filter.types);
  if (types?.every((t) => PR_LEAVES.includes(t)) || leavesOutBranch(filter, pr.base)) return false;
  const out = leavesOutPaths(filter, pr.paths);
  return out === "paths" ? out : !out;
}

/**
 * Whether any of a repo's workflow files (path, text) runs on the PR `pr`; "paths" when only the files the PR changes
 * decide it and `pr.paths` has none. No is certain: a file that doesn't parse, an event or a filter fleetd doesn't
 * know counts as one that runs.
 */
export function runsOnPr(files: [string, string][], pr: PrShape): boolean | "paths" {
  let out: false | "paths" = false;
  for (const [, text] of files) {
    const yaml = parseYaml(text);
    if (yaml === null) continue;
    const doc = obj(yaml);
    if (!doc) return true;
    const jobs = obj(doc.jobs);
    if (doc.jobs == null || (jobs && Object.keys(jobs).length === 0)) continue;
    const events = on(doc);
    const list: [string, unknown][] | undefined =
      typeof events === "string" ? [[events, undefined]] : Array.isArray(events) ? events.map((e) => [String(e), undefined]) : obj(events) && Object.entries(obj(events)!);
    if (!list) return true;
    for (const [name, filter] of list) {
      const s = starts(name, filter, pr);
      if (s === true) return true;
      if (s === "paths") out = "paths";
    }
  }
  return out;
}

/** `runsOnPr`, reading the files the PR changes (`changed`) only when they decide it. */
export async function prHasWorkflow(files: [string, string][], pr: PrShape, changed: () => Promise<{ path: string; previousPath?: string }[] | undefined>): Promise<boolean> {
  const runs = runsOnPr(files, pr);
  if (runs !== "paths") return runs;
  const list = await changed();
  return !list || runsOnPr(files, { ...pr, paths: list.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path])) }) !== false;
}
