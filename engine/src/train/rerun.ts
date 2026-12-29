// Running a red check again where the host runs no single job (the hub's train/rerun.ts, which the package doesn't
// export): the whole workflow run behind it, or its reporter asked for it again, as the host's facts say
// (fleetd/hub/train/host_rules `rerunAs`). Each check once per head, whatever it failed for. What is asked for is kept
// (./asked.ts) before the request goes out, so on another instance, after a restart, or with an answer that never came,
// it isn't asked twice and an earlier result still doesn't count. A check that can't be asked for again stays as it is,
// and its failure goes to the PR's writer.
import type { CheckRun } from "fleetd/hub/train/checks";
import { pastRerun, rerunAs, rerunFloor } from "fleetd/hub/train/host_rules";
import { GhError } from "fleetd/hub/train/host_types";
import { noRerun, type Reran } from "fleetd/hub/train/next_rules";
import type { Service, Tx } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import { askedAgain, dropAsked, putAsked, recording } from "./asked.ts";
import type { TrainGithub } from "./host.ts";
import { lock } from "./locks.ts";

type Floors = ReadonlyMap<string, number>;

/** The host said no, and nothing runs again: its own refusal, not a limit, a timeout or no answer. */
function refused(error: unknown): boolean {
  if (error instanceof GhError) {
    // GitCafe's client says the status on the error itself, not as its answer.
    const status = error.answer?.status ?? (error as { status?: number }).status;
    if (status !== undefined) return status >= 400 && status < 500 && status !== 408 && status !== 429;
    if (error.kind !== "failed") return false;
  }
  // `supported`: there is no way to ask.
  return error instanceof Error && error.message.startsWith("the repo's git host can't ");
}

/** Those of `red`, checks of one head, the host won't run again: it said so, or they can't be traced to what it could run. */
export async function wontRerun(tx: Tx, repo: string, red: CheckRun[]): Promise<CheckRun[]> {
  const bySha = new Map<string, Map<string, number>>();
  for (const r of red) {
    const sha = r.head_sha?.toLowerCase();
    if (sha && !bySha.has(sha)) bySha.set(sha, await askedAgain(tx, repo, sha, "refused"));
  }
  return red.filter((r) => r.head_sha != null && bySha.get(r.head_sha.toLowerCase())?.get(r.name) === r.id);
}

/**
 * Keeps `floors`, the checks on `sha` that `ask` runs again, before it asks; forgotten only when the host said no. False
 * when one of `names` was asked for meanwhile, by another instance: nothing is asked then.
 */
export async function keeping(service: Service, team: string, repo: string, sha: string, floors: Floors, names: Iterable<string>, ask: () => Promise<void>): Promise<boolean> {
  const first = await service.db.transaction(team, async (tx) => {
    await lock(tx, `asked:${repo.toLowerCase()}@${sha.toLowerCase()}`);
    const before = await askedAgain(tx, repo, sha);
    for (const name of names) if (before.has(name)) return false;
    await putAsked(tx, repo, sha, floors, service.clock.now());
    return true;
  });
  if (!first) return false;
  const own: [string, number][] = [];
  try {
    await recording(own, ask);
  } catch (error) {
    if (refused(error)) {
      await service.db.transaction(team, async (tx) => {
        await dropAsked(tx, repo, sha, floors);
        await dropAsked(tx, repo, sha, own, "rerequested");
      });
    }
    throw error;
  }
  return true;
}

const runOf = (repo: string, r: CheckRun): number | undefined => {
  const as = rerunAs(repo, r);
  return as?.kind === "run" ? as.run : undefined;
};

/** Asks for each of `red`, finished checks of one head, once more; `runs`: every check there as last read. */
export async function askAgain(github: Pick<TrainGithub, "rerunRun" | "rerunJob">, service: Service, team: string, repo: string, red: CheckRun[], runs: CheckRun[], warn: (key: string, line: string) => void): Promise<Reran> {
  const out = noRerun();
  const now = service.clock.now();
  const never = (sha: string, checks: CheckRun[]) => service.db.transaction(team, (tx) => putAsked(tx, repo, sha, checks.map((r) => [r.name, r.id] as const), now, "refused"));
  // The host's no to a result stands: it is asked once.
  const wont = await service.db.transaction(team, (tx) => wontRerun(tx, repo, red));
  const running = new Set(runs.filter((r) => r.status !== "completed").map((r) => runOf(repo, r)));
  const wanted = new Map<string, { sha: string; run?: number; check?: number; floors: Map<string, number>; red: CheckRun[] }>();
  for (const r of red) {
    const as = rerunAs(repo, r);
    const sha = r.head_sha?.toLowerCase();
    if (as === undefined || as.kind === "job" || !sha || wont.includes(r)) {
      if (as === undefined && sha) await never(sha, [r]);
      out.unknown = true;
      continue;
    }
    const floor = (await service.db.transaction(team, (tx) => askedAgain(tx, repo, sha))).get(r.name);
    if (floor !== undefined) {
      if (pastRerun(repo, r, floor)) out.spent = true;
      else out.pending = true;
    } else if (as.kind === "run") {
      if (running.has(as.run)) {
        out.busy = true;
        continue;
      }
      const ask = wanted.get(`run ${as.run}`) ?? { sha, run: as.run, floors: new Map<string, number>(), red: [] };
      // The whole run goes again, so its checks that passed count anew too.
      for (const x of [...runs.filter((x) => runOf(repo, x) === as.run), r]) ask.floors.set(x.name, rerunFloor(repo, x, now));
      ask.red.push(r);
      wanted.set(`run ${as.run}`, ask);
    } else {
      const ask = wanted.get(`check ${as.check}`) ?? { sha, check: as.check, floors: new Map<string, number>(), red: [] };
      ask.floors.set(r.name, rerunFloor(repo, r, now));
      ask.red.push(r);
      wanted.set(`check ${as.check}`, ask);
    }
  }
  // One that stays red whatever the others do: nothing is run again for it.
  if (out.unknown || out.spent) return out;
  for (const [what, { sha, run, check, floors, red: of }] of wanted) {
    try {
      const asked = await keeping(service, team, repo, sha, floors, of.map((r) => r.name), async () => {
        if (run !== undefined) supported(await github.rerunRun(service, team, repo, run), "run a finished run again");
        else supported(await github.rerunJob(service, team, repo, check!), "run one check again");
      });
      if (!asked) {
        out.pending = true;
        continue;
      }
      console.info(`train: asked for ${[...floors.keys()].join(", ")} again: ${repo} ${what}`);
      out.now = true;
    } catch (error) {
      if (refused(error)) await never(sha, of);
      warn(`not run again ${repo} ${what}`, `train: ${repo} ${what} not run again: ${(error as Error).message}`);
      out.unknown = true;
    }
  }
  return out;
}
