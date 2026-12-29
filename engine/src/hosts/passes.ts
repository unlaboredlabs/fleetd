// The hosts area's jobs: the hub's `host_tokens` and `host_apps` loops, as rows any instance takes.
//
// - `hosts.tick`: the team's minute, due only while the team has something to go on with (an order's token out, a
//   disconnect begun, a cut token the host may still take: ./rows.ts `ticking`). It adds its next, then runs one pass
//   in the background under a lease, one per team across instances and holding no transaction: the orders' tokens
//   renewed with half their life left (./order_tokens.ts), each disconnect's next step (./disconnect.ts), and the cut
//   tokens ended at the host (./tokens.ts). Every part is safe to run again, and each hand-over, mint and step has its
//   own lease, so an instance that stops in the middle loses nothing and no token is made or handed twice.
// - `hosts.refresh`: asks the host what the team's installation is now, with fleetd's own key (./disconnect.ts
//   `refresh`). Queued by a webhook's installation event and by a mint the host refused as uninstalled; never two for
//   one host at once.
import { randomUUID } from "node:crypto";
import { APP_HOSTS, type AppHost } from "fleetd/hub/host_apps/rules";
import { scrubbed } from "fleetd/hub/host_tokens/rules";
import { acquireLease, addJob, type AnyJob, type Job, outsideJob, releaseLease, type Run, type Service } from "../area.ts";
import { background } from "../github/sessions.ts";
import type { Deps } from "./deps.ts";
import { continueDisconnects, refresh } from "./disconnect.ts";
import { renew } from "./order_tokens.ts";
import { ensureTick, TICK_JOB, TICK_SECONDS, ticking } from "./rows.ts";
import { endCut } from "./tokens.ts";

const TICK_LEASE = "hosts.tick";
/** Longer than a pass that goes well; one that outlasts it shares its parts' own leases with the next. */
const TICK_LEASE_SECONDS = 2 * TICK_SECONDS;

const isHost = (v: unknown): v is AppHost => typeof v === "string" && (APP_HOSTS as readonly string[]).includes(v);

/** `hosts.tick`: the next is due in a minute while the team has something to go on with, and this one's pass runs in the background. */
export const tickJob =
  (deps: Deps) =>
  async ({ tx, team, service }: Run, job: Job): Promise<void> => {
    if (Object.keys(deps.apps).length === 0 || !(await ticking(tx, service.clock.now()))) return;
    // The next one, unless another of the kind already waits: two chains (two adds that raced) become one.
    const others = await tx`select 1 from jobs where kind = ${TICK_JOB} and job_id <> ${job.jobId}::uuid limit 1`;
    if (others.length === 0) await addJob(tx, TICK_JOB, {}, TICK_SECONDS);
    background(service, `${team}/hosts.tick`, () => tick(deps, service, team));
  };

/** One pass under the lease, holding no transaction: none when another pass holds it. */
export async function tick(deps: Deps, service: Service, team: string): Promise<void> {
  const holder = randomUUID();
  if (!(await service.db.transaction(team, (tx) => acquireLease(tx, TICK_LEASE, holder, TICK_LEASE_SECONDS)))) return;
  const warn = (what: string) => (error: unknown) => console.warn(`git hosts: team ${team}: ${what}: ${scrubbed(String((error as Error).message ?? error))}`);
  try {
    await renew(deps, service, team).catch(warn("the orders' tokens not checked"));
    await continueDisconnects(deps, service, team).catch(warn("a disconnect not carried on"));
    for (const host of Object.keys(deps.apps) as AppHost[]) await endCut(deps, service, team, host).catch(warn("cut tokens not ended"));
  } finally {
    await service.db
      .transaction(team, async (tx) => {
        await releaseLease(tx, TICK_LEASE, holder);
        // Two jobs that ran at once each left the next to the other: the pass puts one back.
        await ensureTick(tx, service.clock.now());
      })
      .catch(() => {});
  }
}

/** `hosts.refresh` `{ host }`. A host that doesn't answer is a failed try, asked again after the frame's wait. */
export const refreshJob = (deps: Deps): AnyJob =>
  outsideJob(
    async ({ service, team }, job) => {
      const host = (job.data as { host?: unknown } | null)?.host;
      if (!isHost(host)) return;
      await refresh(deps, service, team, host);
      await service.db.transaction(team, (tx) => ensureTick(tx, service.clock.now()));
    },
    { key: (job) => `hosts.refresh:${String((job.data as { host?: unknown } | null)?.host)}` },
  );
