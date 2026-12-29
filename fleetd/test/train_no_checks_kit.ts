// The train never sits on a PR: one no CI runs on merges on its review alone, judged from the repo's own workflows and
// rules, and one that gets the `hold` label gives its place to the next at once.
import { afterEach, expect, setDefaultTimeout } from "bun:test";
import { Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
export function setup() {
  afterEach(() => {
    for (const k of kits) k.done();
    kits = [];
  });
  setDefaultTimeout(30_000);
}

export const kit = (...a: ConstructorParameters<typeof Kit>) => {
  const k = new Kit(...a);
  kits.push(k);
  return k;
};

export const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));
export const job = "jobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n";
export const DEPLOY = `on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n${job}`;
export const check = (over: object = {}) => ({ id: 5, name: "check", status: "completed", conclusion: "success", app: { slug: "github-actions" }, html_url: `https://github.com/${REPO}/actions/runs/5/job/5`, ...over });

/** A repo whose only workflow deploys on pushes to main (tasty-desk, 2026-12-22): no check ever reports on a PR. */
export function deployOnly(...a: ConstructorParameters<typeof Kit>): Kit {
  const k = kit(...a);
  k.gh.runs = () => [];
  k.commitMain({ ".github/workflows/edge.yml": DEPLOY });
  return k;
}

/** Steps the train once, with `act` run once PR `n` is in CI: how long the pass went on after it, on the kit's clock. */
export async function duringCi(k: Kit, n: number, act: () => void): Promise<number> {
  let at: number | undefined;
  const watch = k.gh.runs;
  k.gh.runs = (sha) => {
    if (at === undefined && k.change(n).state === "ci") {
      at = k.clock.ms;
      act();
    }
    return watch?.(sha) ?? [];
  };
  await k.train.step(REPO);
  expect(at).toBeDefined();
  return k.clock.ms - at!;
}

// Each case the train once waited out CI's timeout for, with nothing ever to report.

/** PR 2 with `files`, in a repo whose one workflow has `on`, through one pass: on its review alone, with no wait. */
export async function onReviewAlone(k: Kit, on: string, files: Record<string, string>, before: () => void = () => {}): Promise<void> {
  k.gh.runs = () => [];
  k.commitMain({ [CI]: `on: ${on}\n${job}` });
  k.pr(2, "feature/doc", files);
  await k.enqueue(2);
  before();
  const at = k.clock.ms;
  await k.train.step(REPO);
  expect(merges(k)).toEqual(["merge #2"]);
  expect(k.clock.ms - at).toBeLessThan(60_000);
}
export const CI = ".github/workflows/ci.yml";
export const DOC = { "docs/a.md": "doc\n" };

export const ORG = ".github/workflows/org.yml";
export const orgRule = { type: "workflows", parameters: { workflows: [{ repository_id: 123, path: ORG, ref: "refs/heads/main" }] } };
/** Workflow run `id` of the organization's required workflow, as GitHub lists it on a commit. */
export const orgRun = (id: number, more: object = {}) => ({ id, event: "pull_request", workflow_id: 7, path: ORG, workflow_url: `https://api.github.com/repos/${REPO}/actions/required_workflows/7`, status: "completed", conclusion: "success", ...more });

/** PR 2 through one pass, another app's check green on it, in a repo whose base has `rule`: what merged. */
export async function besideAGreenApp(rule: object, more: (k: Kit) => void): Promise<string[]> {
  const k = deployOnly({ ciTimeoutMs: 120_000 });
  k.gh.moreRules = [rule];
  k.gh.runs = () => [check({ name: "unrelated", app: { slug: "other-app" } })];
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  more(k);
  await k.train.step(REPO);
  return merges(k);
}
