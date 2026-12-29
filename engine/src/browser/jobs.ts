// The hub's browser loops (hub/browser/loops.ts) as jobs per team: `browser.prune`, the hourly expiry of recordings
// past how long the team keeps them (./store.ts `keptOn`), brought forward by a write past its cap, and
// `browser.outlived`, the minute's end of screens whose task or lead session ended and the word to their
// nodes. The hub also runs the second at once after any event; here a cancelled task's screen ends within the
// minute. The pictures of the Screens page (`thumbs`) are per instance, for its own app sockets (./thumbs.ts).
//
// Each loop is a chain of jobs, one due at a time: a run adds the next. A chain is held by a lease named for its
// loop, its holder the chain's own id, renewed at each run, so a second chain (started while the first one's job was
// retried past its lease) finds the lease another's and ends. A team's first session starts the chains that aren't
// running; a chain with nothing left to do ends, and the next session starts it again.
import { randomUUID } from "node:crypto";
import { acquireLease, addJob, type JobHandler, releaseLease, type Tx } from "../area.ts";
import { objects } from "../artifacts/objects.ts";
import { seams } from "./seams.ts";
import { DIAL_WAIT } from "fleetd/hub/machine_roles/relay_rules";
import { isoMs } from "fleetd/hub/store/time";
import { endIdle, handBackIdle, screensBusy, serveWaits } from "./screens.ts";
import { endLeadBrowsers, endOutlived, LEAD_ENDED_NOTE, OUTLIVED_NOTE, PRUNE, prune, TELL_MS, tellNodes } from "./store.ts";
import { DEAD_SECONDS } from "../liveness.ts";

export { PRUNE };
export const OUTLIVED = "browser.outlived";
export const SCREENS = "browser.screens";
const EVERY: Record<string, number> = { [PRUNE]: 3_600, [OUTLIVED]: 60, [SCREENS]: 60 };
/** A chain's lease outlives a run's lease and its retries. */
const HOLD_SECONDS = 3 * 3_600;

type Chain = { chain: string; pruneAfter?: string };

/** Starts each loop's chain that isn't running for the team. */
export async function loops(tx: Tx): Promise<void> {
  for (const kind of [PRUNE, OUTLIVED, SCREENS]) {
    const chain = randomUUID();
    if (await acquireLease(tx, kind, chain, HOLD_SECONDS)) await addJob(tx, kind, { chain } satisfies Chain, EVERY[kind]);
  }
}

/** A run of the chain `job.data` names: its work, then its next run, unless another chain holds the loop. */
const chained =
  (kind: string, work: (run: Parameters<JobHandler>[0]) => Promise<{ more: boolean; soon?: boolean }>): JobHandler =>
  async (run, job) => {
    const { chain } = job.data as Chain;
    if (!(await acquireLease(run.tx, kind, chain, HOLD_SECONDS))) return;
    const { more, soon } = await work(run);
    if (!more) return void (await releaseLease(run.tx, kind, chain));
    const next: Chain = { chain };
    if (kind === PRUNE && !soon) {
      const [row] = await run.tx<{ due: string }[]>`select (clock_timestamp() + interval '1 minute')::text as due`;
      next.pruneAfter = row!.due;
    }
    await addJob(run.tx, kind, next, soon ? 1 : EVERY[kind]);
  };

export const JOBS: Record<string, JobHandler> = {
  [PRUNE]: chained(PRUNE, async ({ tx, service, team }) => {
    const done = await prune(tx, service, objects(service, team, tx));
    if (done.expired > 0) console.info(`${done.expired} browser recordings expired`);
    // A relay's channel whose agent's side was on an instance that died, or that no runner dialled in time, is no one's.
    await tx`
      delete from browser_relays r where (r.runner_instance is null and r.created_at < now() - make_interval(secs => ${DIAL_WAIT / 1000}))
        or not exists (select 1 from instances i where i.instance_id = r.agent_instance and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS}))`;
    const [row] = await tx<{ n: string }[]>`select count(*) as n from browser_sessions where state in ('recorded', 'uploading', 'live')`;
    return { more: done.more || Number(row?.n ?? 0) > 0, soon: done.more };
  }),
  [OUTLIVED]: chained(OUTLIVED, async ({ tx, clock, service, team }) => {
    await endLeadBrowsers(tx, service);
    await endOutlived(tx, service, seams(service));
    // Screens a person took over and left, each minute while any is live, as this loop runs then: the screens' own loop
    // runs only once something starts it, and a screen left from before it did is still found here instead of staying
    // open indefinitely.
    void handBackIdle(service, team).catch((e) => console.warn(`screens left taken over not handed back: ${(e as Error).message}`));
    await tellNodes(tx, clock, team, seams(service));
    // Running while a screen is live, or one it ended may still have a node to tell.
    const [row] = await tx<{ n: string }[]>`
      select count(*) as n from browser_sessions where state = 'live'
        or (state = 'lost' and data ->> 'note' in (${OUTLIVED_NOTE}, ${LEAD_ENDED_NOTE}) and data ->> 'endedAt' >= ${isoMs(clock.now() - TELL_MS)})`;
    return { more: Number(row?.n ?? 0) > 0 };
  }),
  // People's waits for a slot, their screens idle past IDLE_MS (the hub's screens.run), and agents' screens they took
  // over and left: while any is there.
  [SCREENS]: chained(SCREENS, async ({ tx, clock, service, team }) => {
    // Its work opens transactions of its own and waits on machines: it runs beside the job's, which holds the chain.
    void serveWaits(service, team).catch((e) => console.warn(`people's waits for screens not served: ${(e as Error).message}`));
    void endIdle(service, team).catch((e) => console.warn(`idle screens not ended: ${(e as Error).message}`));
    void handBackIdle(service, team).catch((e) => console.warn(`screens left taken over not handed back: ${(e as Error).message}`));
    return { more: await screensBusy(tx, clock.now()) };
  }),
};
