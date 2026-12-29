// Where the real Claude Code may run for this check: on GitHub's own runners and nowhere else. Its owner allowed
// that one place (29 December 2026: "Yes, in those checks only"), against a stand-in model, with no account and no
// key. On any other computer, a runner of our own included, ./run.ts refuses before it fetches or starts anything.
// This imports nothing, so the refusal can't depend on what a computer has.
type Env = Record<string, string | undefined>;

/** The rows that run on GitHub's own runners only. */
export const GITHUB_ONLY = ["claude"];

/** Whether this is a job on one of GitHub's own runners: GitHub sets both, the second only there. */
export const onGithub = (env: Env): boolean => env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted";

/** Why the rows `names` may not run here, when they may not. */
export function refusal(names: string[], env: Env = process.env): string | undefined {
  const kept = names.filter((name) => GITHUB_ONLY.includes(name));
  if (!kept.length || onGithub(env)) return undefined;
  const others = names.filter((name) => !GITHUB_ONLY.includes(name));
  return [
    `refused: ${kept.join(", ")} runs in this check on GitHub's own runners only, and this is not one. Nothing was fetched or started.`,
    "Push, and read the run of the workflow Machine image on GitHub.",
    ...(others.length ? [`The other programs run here when they are named: run.ts <folder of the built image> ${others.join(" ")}`] : []),
  ].join("\n");
}
