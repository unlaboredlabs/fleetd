// CI's jobs that pass or fail as a whole: what each one's result depends on, and how a run's jobs ended.
//
// Such a job isn't traced: it holds for the folders under `paths`, for every file outside them that their sources name
// (closure.ts), and for the workflows and actions, Bun's version and the runner's image. It runs in a checkout with nothing else
// in it (only.ts), so one that needs a file nobody named fails. Its result is kept under one hash of
// all that, and main takes it over from the pull request it merged as it takes a test's (adopt.ts).
import { createHash } from "node:crypto";
import type { Api } from "./adopt.ts";
import type { Inputs, Tree } from "./record.ts";

export type Job = {
  /** Its checks' names, a matrix's all together, without the check that only reports them: a cancelled part turns that one red. */
  names: RegExp;
  /** The folders and files it starts from; `<folder>/` for that folder's names alone, `*` for the whole tree. */
  paths: string[];
  /** Sources in there that it never runs: a file only these name isn't one of its own. */
  idle?: string[];
  /** Main's does more than a pull request's, so main takes over only its own passes, and a pull request none: it runs the job
   * exactly when it changes one of its files, on every push, as people install what it built from the newest commit (screen_open). */
  own?: boolean;
};

/** Every job reads the workflows, and has its checkout made ready by the code here (only.ts): a change there runs them all. */
const ALWAYS = [".github", ".gitattributes", ".gitignore", "fleetd/scripts/reuse"];

const DESKTOP = ["app/desktop"];

/** The parts the Linux screens keep their passes by. Each has the same tests for the same files (.github/desktop-screens.mjs),
 * and a desktop-only pull request runs it as two halves, K/8 and K+4/8. */
export const SCREENS = [1, 2, 3, 4];

export const JOBS: Record<string, Job> = {
  // It checks every tracked file for a person's name.
  site: { names: /^site$/, paths: ["*"] },
  "fleetd-build": { names: /^fleetd build$/, paths: ["fleetd", "engine", ".fleetd", ".github/release", "docs/site/src/content/docs", "app/desktop/src/shared", "app/desktop/fixtures/setup", "app/desktop/", "app/desktop/src/", "app/", "/"] },
  "fleetd-binary": { names: /^fleetd binary$/, paths: ["fleetd", "tests/lab", ".fleetd", "app/desktop/src/shared", "app/desktop/", "app/desktop/src/", "app/", "tests/", "/"] },
  desktop: { names: /^desktop-parts \(.*\)$/, paths: DESKTOP },
  "desktop-packaged": { names: /^desktop-packaged$/, paths: DESKTOP },
  "desktop-budgets": { names: /^desktop-budgets \(.*\)$/, paths: DESKTOP },
  // The Linux screens of a pull request (desktop-qa.yml), which main takes over in that workflow's own run.
  // Each part for itself: GitHub gives out two images for days while a new one comes in, and all four were seldom on one.
  // The specs its Playwright project leaves out shoot the site's pictures by hand, all over the repository.
  ...Object.fromEntries(SCREENS.map((part) => [
    `screens-${part}`,
    { names: new RegExp(`^screens / qa \\(ubuntu-latest, (?:${part}/4|(?:${part}|${part + 4})/8)\\)$`), paths: DESKTOP, idle: ["app/desktop/qa/showcase.spec.ts", "app/desktop/qa/site.spec.ts"] },
  ])),
  "desktop-mac-layout": { names: /^desktop \(mac layout\)$/, paths: DESKTOP },
  mobile: { names: /^mobile$/, paths: ["app/mobile"] },
  // Main's builds for both kinds of processor and fills the compile caches, a pull request's for one.
  android: { names: /^mobile \(android\)$/, paths: ["app/mobile", "LICENSE", "README.md", "/"], own: true },
};

/** The files outside `folders` that theirs name, but for the sources `idle`: closure.ts's `outside`. */
export type Outside = (folders: string[], idle?: string[]) => string[];

/** All that `job` depends on in a tree, as record.ts names inputs. */
export function inputs(job: Job, outside: Outside): Inputs {
  const named = job.paths.includes("*") ? [] : outside(job.paths.filter((path) => !path.endsWith("/")), job.idle);
  return [...ALWAYS, ...job.paths, ...named].map((path) => (path === "*" || path.endsWith("/") ? path : `${path}/**`));
}

/** What `job`'s result is kept under: one word for all it depends on in `tree`. */
export function key(id: string, job: Job, setting: string, tree: Tree, main: boolean, outside: Outside): string {
  return createHash("sha256").update([id, setting, tree.hash(inputs(job, outside)), job.own && main ? "main" : ""].join("\0")).digest("hex").slice(0, 40);
}

type Ran = { name: string; status: string; conclusion: string | null };

/**
 * How the jobs `asked` names ended in run `run`, by their keys: true for one all of whose checks passed at the first try.
 * The nightly run starts them as ci.yml's own (fresh.yml), so there each has `fresh / ` before its name.
 * One still running, cancelled or skipped says nothing, nor does one a second try turned green.
 */
export async function ended(api: Api, run: number, asked: Record<string, string>): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (Object.keys(asked).length === 0) return out;
  const answer = await api(`/actions/runs/${run}/attempts/1/jobs?per_page=100`);
  if (!answer.ok) throw new Error(`run ${run}'s jobs: ${answer.status}`);
  const { jobs, total_count } = (await answer.json()) as { jobs: Ran[]; total_count: number };
  if (total_count > jobs.length) return out;
  for (const [id, at] of Object.entries(asked)) {
    const ran = jobs.filter((job) => JOBS[id]?.names.test(job.name.replace(/^fresh \/ /, "")));
    if (ran.length > 0 && ran.every((job) => job.conclusion === "success")) out.set(at, true);
    else if (ran.some((job) => job.conclusion === "failure" || job.conclusion === "timed_out")) out.set(at, false);
  }
  return out;
}
