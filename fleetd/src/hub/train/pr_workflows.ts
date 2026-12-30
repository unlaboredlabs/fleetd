// Whether a repo's workflow files run on a PR, by their `on:` as GitHub reads it: a repo whose only workflow deploys
// on pushes to main has no CI for its PRs, and one whose files can't be told for sure is taken to have some.
import { obj, on, parseYaml } from "./next_rules.ts";

/** What of a PR decides whether a workflow runs on it, read from GitHub only when it does (`Reads`). */
export type PrFacts = {
  /** The files the PR changes. */
  paths?: string[];
  /** Every file that the push of its head may have changed (`headPush`): the base's too, where a rebase brought them. */
  pushed?: string[];
  /** The `pull_request` activities it had at this head: `opened` or `synchronize`, and what people did to it since. */
  acts?: Set<string>;
};
/** A PR as its workflows' triggers see it: `head` its branch; a fact left out isn't read. */
export type PrShape = { base: string; head: string } & PrFacts;
/** Reads one fact of the PR; undefined when GitHub doesn't tell it for sure. */
export type Reads = { [K in keyof PrFacts]-?: () => Promise<PrFacts[K]> };
/**
 * The repo's workflow files (path, text) on the PR's head and on its base; `current`: whether the head has all of the
 * base in it, so its files are the ones GitHub reads for `pull_request`.
 */
export type Copies = { head: [string, string][]; base: [string, string][]; current: () => Promise<boolean> };

/** Events that never start a run for a PR's commits: a schedule, a person's own act, a release, another run's end. */
const NOT_ON_PRS = new Set([
  "branch_protection_rule", "check_run", "check_suite", "delete", "discussion", "discussion_comment", "fork", "gollum", "issue_comment", "issues", "label",
  "merge_group", "milestone", "page_build", "public", "pull_request_review", "pull_request_review_comment", "registry_package", "release",
  "repository_dispatch", "schedule", "status", "watch", "workflow_call", "workflow_dispatch", "workflow_run",
]);
const PR_EVENTS = ["pull_request", "pull_request_target"];
/** What happens to a PR only as it leaves the train. */
const PR_LEAVES = ["closed", "converted_to_draft"];
/** The activities a `pull_request` trigger with no `types` starts on. */
const DEFAULT_TYPES = ["opened", "synchronize", "reopened"];
/** The activities `acts` tells of: those of a new head, and those GitHub lists as the PR's events by the same name. */
export const PR_ACTS = new Set([
  "opened", "synchronize", "reopened", "ready_for_review", "labeled", "unlabeled", "assigned", "unassigned", "milestoned", "demilestoned",
  "review_requested", "review_request_removed", "locked", "unlocked",
]);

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

/**
 * Whether an event's `paths` or `paths-ignore` leaves the files out for sure; undefined when they decide and aren't
 * read. No file at all starts nothing. GitHub looks at the first 300 only: when none of them all passes, none of those does.
 */
function leavesOutPaths(filter: Record<string, unknown>, paths: string[] | undefined): boolean | undefined {
  const key = "paths" in filter ? "paths" : "paths-ignore";
  if (!(key in filter)) return false;
  const list = globs(filter[key]);
  if (list === undefined) return false;
  if (paths === undefined) return undefined;
  return paths.every((p) => passes(p, list) === (key === "paths-ignore"));
}

/** Whether the event `name`, with its filters, starts a run for the PR's commits; the fact that decides it when it isn't read. */
function starts(name: string, raw: unknown, pr: PrShape): boolean | keyof PrFacts {
  if (NOT_ON_PRS.has(name)) return false;
  const filter = obj(raw) ?? {};
  if (name === "push") {
    // A push of tags alone, or of branches the PR's own isn't one of.
    const tagsOnly = ["tags", "tags-ignore"].some((k) => k in filter) && !["branches", "branches-ignore"].some((k) => k in filter);
    if (tagsOnly || leavesOutBranch(filter, pr.head)) return false;
    const out = leavesOutPaths(filter, pr.pushed);
    return out === undefined ? "pushed" : !out;
  }
  if (!PR_EVENTS.includes(name)) return true;
  if (leavesOutBranch(filter, pr.base)) return false;
  const types = (globs(filter.types) ?? DEFAULT_TYPES).filter((t) => !PR_LEAVES.includes(t));
  if (types.length === 0) return false;
  // Each head comes with one of the two; another activity alone is asked about.
  const everyHead = types.includes("opened") && types.includes("synchronize");
  if (!everyHead && types.every((t) => PR_ACTS.has(t))) {
    if (pr.acts === undefined) return "acts";
    if (!types.some((t) => pr.acts!.has(t))) return false;
  }
  const out = leavesOutPaths(filter, pr.paths);
  return out === undefined ? "paths" : !out;
}

/**
 * Whether any of a repo's workflow files (path, text) runs on the PR `pr`, for the events `reads` takes; the fact that
 * decides it when `pr` has none. No is certain: a file that doesn't parse, an event or a filter fleetd doesn't know
 * counts as one that runs.
 */
export function runsOnPr(files: [string, string][], pr: PrShape, reads: (event: string) => boolean = () => true): boolean | keyof PrFacts {
  let out: false | keyof PrFacts = false;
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
      if (!reads(name)) continue;
      const s = starts(name, filter, pr);
      if (s === true) return true;
      if (s !== false) out = s;
    }
  }
  return out;
}

/**
 * A job can read the PR's labels on synchronize without running again on labeled. Keep the label before the update
 * when any workflow can do that, including through an external reusable workflow, or the merged workflows are unknown.
 */
export function needsPrLabels(workflows: [string, string][], changes: { path: string }[] | undefined, pr?: PrShape): boolean {
  if (!changes || changes.some(({ path }) => path === "origin.ci.ts" || path.startsWith(".github/workflows/"))) return true;
  const files = new Map(workflows);
  const paths = new Set<string>();
  for (const [path, text] of workflows) {
    // Origin supplies TypeScript. Leave any reference to labels for the ordinary post-review update.
    if (path === "origin.ci.ts") {
      if (/label/i.test(text)) return true;
    } else if (!pr || runsOnPr([[path, text]], pr)) paths.add(path);
  }
  // A Set visits local workflows added during iteration once, even when they call one another.
  for (const path of paths) {
    const text = files.get(path);
    if (text === undefined) return true;
    const doc = obj(parseYaml(text));
    const jobs = obj(doc?.jobs);
    if (!jobs) return true;
    for (const job of Object.values(jobs)) {
      const uses = obj(job)?.uses;
      if (uses === undefined) continue;
      if (typeof uses !== "string" || !uses.startsWith("./.github/workflows/")) return true;
      paths.add(uses.slice(2));
    }
    // Subscribing to "labeled" alone reads no labels. Keep everything else, including env and workflow_call defaults.
    for (const event of Object.values(obj(on(doc)) ?? {})) {
      const trigger = obj(event);
      if (trigger && Array.isArray(trigger.types)) delete trigger.types;
    }
    const body = JSON.stringify(doc);
    if (/label|gh\s+pr\s+(?:view|list)\b/i.test(body)) return true;
    // Read decoded YAML scalars, including folded expressions. Normalize literal indexes and treat dynamic ones as unknown.
    const source = body.replace(/\\[nrt]|\s/g, "").replace(/\['(\w+)'\]/g, ".$1");
    // Scripts can pass the whole event to other code without naming a label in the workflow.
    if (/actions\/github-script@|context\??(?:\.payload|\[)|github[._]event_path/i.test(source)
      || /toJSON\(\(*github(?:\)|\.event\b)/i.test(source)
      || /github(?:\[|\.event\b(?:\.[\w*-]+)*(?:\.labels?\b|\[))/i.test(source.replace(/[()]/g, ""))) return true;
  }
  return false;
}

/**
 * Whether a workflow of `copies` runs on `pr`, each event by the copy GitHub reads for it: a push by the head's, a
 * `pull_request` by the head merged into the base, a `pull_request_target` by the base's, and any other by either. Reads
 * a fact only when it decides; one GitHub doesn't tell for sure counts as a run.
 */
export async function prHasWorkflow(copies: Copies, pr: PrShape, read: Reads): Promise<boolean> {
  const shape = { ...pr };
  const runs = async (files: [string, string][], events: (event: string) => boolean): Promise<boolean> => {
    for (;;) {
      const r = runsOnPr(files, shape, events);
      if (typeof r === "boolean") return r;
      const fact = await read[r]();
      if (fact === undefined) return true;
      Object.assign(shape, { [r]: fact });
    }
  };
  if (await runs(copies.head, (e) => e !== "pull_request_target")) return true;
  if (await runs(copies.base, (e) => e !== "push" && e !== "pull_request")) return true;
  return (await runs(copies.base, (e) => e === "pull_request")) && !(await copies.current());
}
