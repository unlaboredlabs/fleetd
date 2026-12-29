// The team's GitHub access cut off (./handed.ts `cut`: fleetd's App removed from the team, or its installation deleted,
// suspended or losing repositories on GitHub): every token cut is revoked at GitHub, wherever it was minted, so a copy
// of one works nowhere; then the orders' agents get what they still may have (./sessions.ts `sweep`: none where the
// App reaches their repository no more, a new token where it still does). Leads' computers have theirs removed by their
// holders.
//
// The tool that removes the App revokes at once (`revokeCut`); the job `github.revoke` does it for the webhook and a
// read that found the installation gone, and tries again every RETRY_SECONDS what GitHub didn't revoke, until each
// is revoked or has ended.
import { addJob, type Job, type Run, type Service, soonKind } from "../area.ts";
import { type Deps, revokeOne } from "./app.ts";
import { cutTokens, forget, REVOKE_JOB } from "./handed.ts";
import { background, sweep } from "./sessions.ts";

export { REVOKE_JOB } from "./handed.ts";

// Started on the commit that cuts: a cut token is revoked within moments wherever it was cut.
soonKind(REVOKE_JOB);

/** A revoke GitHub didn't take is tried again after this. */
export const RETRY_SECONDS = 60;

/** Revokes the team's cut tokens at GitHub, each row going once its token is. The number GitHub didn't revoke. */
export async function revokeCut(deps: Deps, service: Service, team: string): Promise<number> {
  if (!deps.app) return 0;
  let left = 0;
  for (const t of await cutTokens(deps.sealing, service, team)) {
    if (await revokeOne(deps, service, t.kind, t.token)) await service.db.transaction(team, (tx) => forget(tx, t.key));
    else left++;
  }
  if (left > 0) console.warn(`github: team ${team}: ${left} cut token${left === 1 ? "" : "s"} not revoked at GitHub yet; tried again in ${RETRY_SECONDS} s`);
  return left;
}

/**
 * `github.revoke`: the team's cut tokens revoked, then the orders' agents swept, in the background holding no
 * transaction; again in RETRY_SECONDS while some are left.
 */
export const revokeJob =
  (deps: Deps) =>
  async ({ team, service }: Run, job: Job): Promise<void> => {
    background(service, `${team}/revoke`, async () => {
      let left = 0;
      try {
        left = await revokeCut(deps, service, team);
      } catch (error) {
        left = 1;
        console.warn(`github: team ${team}: cut tokens not revoked yet: ${(error as Error).message}`);
      }
      await sweep(deps, service, team).catch((error: unknown) => console.warn(`github: team ${team}: the orders' tokens not swept after a cut: ${(error as Error).message}`));
      if (left > 0) {
        await service.db
          .transaction(team, async (tx) => {
            const waiting = await tx`select 1 from jobs where kind = ${REVOKE_JOB} and job_id <> ${job.jobId}::uuid limit 1`;
            if (waiting.length === 0) await addJob(tx, REVOKE_JOB, {}, RETRY_SECONDS);
          })
          .catch(() => {});
      }
    });
  };
