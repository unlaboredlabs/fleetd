// Running a red check again where the host runs no single job: the whole workflow run behind it, or its reporter asked
// for it again, as the host's facts say (host_rules.ts `rerunAs`). Each check once per head, whatever it failed for. What
// was asked for is kept before the request goes out, so after a restart, or an answer that never came, an earlier result
// still doesn't count. A check that can't be asked for again stays as it is, and its failure goes to the PR's writer.
import type { CheckRun } from "./checks.ts";
import { limitReset } from "./budget.ts";
import { GhError } from "./github.ts";
import { hostApi, supported } from "./host_api.ts";
import { pastRerun, rerunAs, rerunFloor } from "./host_rules.ts";
import { noRerun, type Reran } from "./next_rules.ts";
import type { Train } from "./service.ts";

/** The host said no, and nothing runs again: its own refusal, not a limit, a timeout or no answer. */
function refused(error: unknown): boolean {
  if (!(error instanceof GhError)) return false;
  const status = error.answer?.status;
  return status === undefined ? error.kind === "failed" && error.message.startsWith("the repo's git host can't ") : status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** Those of `red`, checks of one head, the host won't run again: it said so, or they can't be traced to what it could run. */
export function wontRerun(t: Train, repo: string, red: CheckRun[]): CheckRun[] {
  return red.filter((r) => r.head_sha != null && t.records.askedAgain(repo, r.head_sha.toLowerCase(), "refused").get(r.name) === r.id);
}

/** Keeps `floors`, the checks on `sha` that `ask` runs again, before it asks; forgotten only when the host said no. */
export async function keeping(t: Train, repo: string, sha: string, floors: Map<string, number>, ask: () => Promise<void>): Promise<void> {
  t.records.putAsked(repo, sha, floors, t.nowMs());
  try {
    await ask();
  } catch (error) {
    if (refused(error)) t.records.dropAsked(repo, sha, floors);
    throw error;
  }
}

/** Asks for each of `red`, finished checks of one head, once more; `runs`: every check there as last read. */
export async function askAgain(t: Train, repo: string, red: CheckRun[], runs: CheckRun[]): Promise<Reran> {
  const out = noRerun();
  const now = t.nowMs();
  // The host's no to a result stands: it is asked once.
  const wont = wontRerun(t, repo, red);
  const never = (sha: string, checks: CheckRun[]) => t.records.putAsked(repo, sha, checks.map((r) => [r.name, r.id] as const), now, "refused");
  const running = new Set(runs.filter((r) => r.status !== "completed").map((r) => runOf(repo, r)));
  const wanted = new Map<string, { sha: string; run?: number; check?: number; floors: Map<string, number> }>();
  for (const r of red) {
    const as = rerunAs(repo, r);
    const sha = r.head_sha?.toLowerCase();
    if (as === undefined || as.kind === "job" || !sha || wont.includes(r)) {
      if (as === undefined && sha) never(sha, [r]);
      out.unknown = true;
      continue;
    }
    const floor = t.records.askedAgain(repo, sha).get(r.name);
    if (floor !== undefined) {
      if (pastRerun(repo, r, floor)) out.spent = true;
      else out.pending = true;
    } else if (as.kind === "run") {
      if (running.has(as.run)) out.busy = true;
      else {
        // The whole run goes again, so its checks that passed count anew too.
        const beside = runs.filter((x) => runOf(repo, x) === as.run);
        wanted.set(`run ${as.run}`, { sha, run: as.run, floors: new Map([...beside, r].map((x) => [x.name, rerunFloor(repo, x, now)])) });
      }
    } else {
      const ask = wanted.get(`check ${as.check}`) ?? { sha, check: as.check, floors: new Map<string, number>() };
      ask.floors.set(r.name, rerunFloor(repo, r, now));
      wanted.set(`check ${as.check}`, ask);
    }
  }
  // One that stays red whatever the others do: nothing is run again for it.
  if (out.unknown || out.spent) return out;
  for (const [what, { sha, run, check, floors }] of wanted) {
    try {
      await keeping(t, repo, sha, floors, async () => {
        if (run !== undefined) supported(await hostApi(t, repo).rerunRun(repo, run), "run a finished run again");
        else supported(await hostApi(t, repo).rerunJob(repo, check!), "run one check again");
      });
      console.info(`train: asked for ${[...floors.keys()].join(", ")} again: ${repo} ${what}`);
      out.now = true;
    } catch (error) {
      if (refused(error) && limitReset(error) === undefined) never(sha, red.filter((r) => floors.has(r.name)));
      const message = (error as Error).message;
      t.warnHourly([`train: not run again (${repo} ${what})`], message, `train: ${repo} ${what} not run again: ${message}`);
      out.unknown = true;
    }
  }
  return out;
}

function runOf(repo: string, r: CheckRun): number | undefined {
  const as = rerunAs(repo, r);
  return as?.kind === "run" ? as.run : undefined;
}
