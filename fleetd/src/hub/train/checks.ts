// A check run and a commit status as GitHub reports them on a head, and the workflow run and job behind a check
// (github.ts reads them).

export type CheckRun = {
  id: number;
  name: string;
  /** The workflow run behind it, by the id `runJobs` and `rerunRun` take, where its page doesn't say. */
  run_id?: number;
  status: string;
  conclusion?: string | null;
  html_url?: string | null;
  /** A native job whose log has an opaque id distinct from the check's. */
  job_id?: string;
  /** GitHub's own stamps, whole seconds. */
  started_at?: string | null;
  completed_at?: string | null;
  head_sha?: string | null;
  /** Asked for again, its new result not in yet: waited for, whichever checks the train waits on (host_rules.ts). */
  asked_again?: true;
  /** With `asked_again`: how its result from before the request ended. */
  was?: string;
  /** The repo's `.fleetd/train.json` lists it under `mustPass`: only success passes it (`mustPassed` in rules.ts). */
  must_pass?: true;
  /** The GitHub App that made it: `github-actions` for a workflow's job, Pages' and Dependabot's too. */
  app?: { slug?: string | null } | null;
};

/** The workflow run that reported it: the host's word, else from its page (`.../actions/runs/<id>/job/<job>`). */
export function workflowRun(run: CheckRun): number | undefined {
  if (run.run_id !== undefined) return run.run_id;
  const url = run.html_url ?? "";
  const at = url.indexOf("/actions/runs/");
  if (at < 0) return undefined;
  const id = url.slice(at + "/actions/runs/".length).split("/")[0] ?? "";
  return /^\d+$/.test(id) ? Number(id) : undefined;
}

/** The Actions job behind it, from its page (`.../job/<job>`). */
export function jobOf(run: CheckRun): number | undefined {
  const url = run.html_url ?? "";
  const at = url.indexOf("/job/");
  if (at < 0) return undefined;
  const id = url.slice(at + 5).split(/[/?#]/)[0] ?? "";
  return /^\d+$/.test(id) ? Number(id) : undefined;
}

/** What the host's `jobLog` takes for the job behind it: its own id for it, else the Actions job of its page. */
export const logOf = (run: CheckRun): string | number | undefined => run.job_id ?? jobOf(run);

/** A commit status on a head, as GitHub's combined status lists it. */
export type CommitStatus = { context: string; state: string; target_url?: string | null; created_at?: string | null; updated_at?: string | null };

/**
 * What GitHub's every run of `run`'s check on its head (`attempts`, `filter=all`) says of its job: `failed`, how many of
 * its attempts in `run`'s workflow run failed (`run` too when it did; cancelled ones don't count); `newer`, whether an
 * attempt newer than `run` is listed, a re-run already under way.
 */
export function jobAttempts(run: CheckRun, attempts: CheckRun[]): { failed: number; newer: boolean } {
  const w = workflowRun(run);
  const mine = attempts.filter((a) => a.name === run.name && w !== undefined && workflowRun(a) === w);
  if (!mine.some((a) => a.id === run.id)) mine.push(run);
  const failed = mine.filter((a) => a.status === "completed" && !["success", "neutral", "skipped", "cancelled"].includes(a.conclusion ?? "")).length;
  return { failed, newer: mine.some((a) => a.id > run.id) };
}
