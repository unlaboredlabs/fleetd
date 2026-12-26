// Which status sources are live (the hub's status/fresh.ts and the follower in its status/index.ts): the `status`
// loop. Another area expects a source with its cadence (`expect`), touches it on every good answer (`touch`) and
// tells of a failure (`fail`, which keeps the reason and flips nothing). A source is stale once `asOf + staleAfter`
// passes untouched.
//
// What the hub leans on that an instance doesn't have: the registry in memory and one follower that sleeps until the
// next deadline. Here each source is a row in `status_sources` and the follower is the job
// `status.fresh`, due at the team's next deadline: it flips each source past it, with a `source.stale` event in the
// same transaction. A touch that brings a stale source back appends `source.fresh` in the toucher's transaction, as
// the hub's touch wakes its follower at once. A deadline moved earlier pulls the job's due time with it.
//
// The words are the hub's own: the package's `Fresh` (fleetd/hub/status/sources) is filled from the rows for each
// read, so a reason ("GitHub not reached for 4m: …", "not checked since the workspace started") reads as on a self-hosted workspace.
import { Fresh, type Stale } from "fleetd/hub/status/sources";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { addJob, append, type Run, type Tx } from "../area.ts";

export const FRESH_KIND = "status.fresh";
const HOUR_MS = 3_600_000;

type Row = { source: string; stale_after_ms: string; expected_ms: string; as_of_ms: string | null; last_error: string | null; stale_since_ms: string | null };

/** The rows as the hub's registry, at `now`: what reads its views. */
function registry(rows: Row[]): Fresh {
  const fresh = new Fresh();
  for (const r of rows) {
    fresh.expect(r.source, Number(r.stale_after_ms), Number(r.expected_ms));
    if (r.as_of_ms !== null) fresh.touch(r.source, Number(r.as_of_ms));
    if (r.last_error !== null) fresh.fail(r.source, r.last_error);
  }
  return fresh;
}

const rows = (tx: Tx) => tx<Row[]>`select source, stale_after_ms, expected_ms, as_of_ms, last_error, stale_since_ms from status_sources order by source`;
/** The same, locked until the transaction ends: a touch waits for the follower's pass and reads what it left. */
const locked = (tx: Tx) => tx<Row[]>`select source, stale_after_ms, expected_ms, as_of_ms, last_error, stale_since_ms from status_sources order by source for update`;

/** The job's due time: at the team's next deadline, made when there is none, and pulled earlier when this one is. */
async function due(tx: Tx, clock: Clock, deadlineMs: number): Promise<void> {
  const seconds = Math.max(0, (deadlineMs - clock.now()) / 1000);
  const moved = await tx`update jobs set due_at = least(due_at, now() + make_interval(secs => ${seconds})) where kind = ${FRESH_KIND} returning 1`;
  if (moved.length === 0) await addJob(tx, FRESH_KIND, {}, seconds);
}

/** Registers `source` with its cadence. Until its first touch it reads stale: "not checked since the workspace started". */
export async function expect(tx: Tx, source: string, staleAfterMs: number, nowMs: number): Promise<void> {
  await tx`insert into status_sources (source, stale_after_ms, expected_ms) values (${source}, ${staleAfterMs}, ${nowMs})
    on conflict (team_id, source) do update set stale_after_ms = excluded.stale_after_ms`;
}

/** A good answer at `atMs`. A stale source, or one never touched, turns fresh at once with `source.fresh`. */
export async function touch(tx: Tx, clock: Clock, source: string, atMs: number): Promise<void> {
  const [before] = await tx<Row[]>`select source, stale_after_ms, expected_ms, as_of_ms, last_error, stale_since_ms from status_sources where source = ${source} for update`;
  if (!before) return;
  const asOf = before.as_of_ms === null ? atMs : Math.max(Number(before.as_of_ms), atMs);
  await tx`update status_sources set as_of_ms = ${asOf}, last_error = null, stale_since_ms = null where source = ${source}`;
  // "Not checked since the hub started" ends at the first touch: a flip like any other.
  const from = before.as_of_ms === null ? Number(before.expected_ms) : before.stale_since_ms === null ? undefined : Number(before.stale_since_ms);
  if (from !== undefined) {
    const staleMs = Math.max(0, atMs - from);
    await append(tx, clock, { at: isoMs(clock.now()), type: "source.fresh", summary: `${source} live again`, data: { source, staleMs } });
  }
  await due(tx, clock, asOf + Number(before.stale_after_ms));
}

/** A failed call: the reason shows once the source goes stale. Flips nothing by itself. */
export async function fail(tx: Tx, source: string, reason: string): Promise<void> {
  await tx`update status_sources set last_error = ${[...reason].slice(0, 160).join("")} where source = ${source}`;
}

/** A source's state as a status row shows it, at `nowMs`: its staleness with a reason whose age is now's. */
export async function view(tx: Tx, nowMs: number): Promise<(source: string) => Stale | undefined> {
  const found = await rows(tx);
  const fresh = registry(found);
  // Every source past its deadline flips in this copy, so its reason reads with now's age, as the hub's view does.
  fresh.check(nowMs);
  const flipped = new Set(found.filter((r) => r.stale_since_ms !== null).map((r) => r.source));
  const touched = new Set(found.filter((r) => r.as_of_ms !== null).map((r) => r.source));
  return (source) => {
    const stale = fresh.view(source, nowMs)?.stale;
    // Stale once the job flipped it (a source past its deadline and not flipped yet still reads fresh, as on the hub
    // until its follower runs), or never touched since it was expected.
    return stale && (flipped.has(source) || !touched.has(source)) ? stale : undefined;
  };
}

/**
 * The follower's pass (job `status.fresh`): every source whose deadline passed flips stale with `source.stale`; then
 * the job is due again at the next deadline, or in an hour when there is none. A second job of the kind (two
 * writers added one each) is removed here.
 */
export async function follow({ tx, clock }: Run, job: { jobId: string }): Promise<void> {
  // The rows first: a touch under way commits before this reads them (its due time then pulls this job, which goes,
  // and the next deadline below counts its touch), and one after waits for this pass and pulls the job it adds.
  const found = await locked(tx);
  await tx`delete from jobs where kind = ${FRESH_KIND} and job_id <> ${job.jobId}`;
  const now = clock.now();
  const flips = registry(found).check(now);
  let next: number | undefined;
  for (const r of found) {
    if (r.as_of_ms === null || r.stale_since_ms !== null) continue;
    const asOf = Number(r.as_of_ms);
    const deadline = asOf + Number(r.stale_after_ms);
    if (now - asOf <= Number(r.stale_after_ms)) {
      next = next === undefined ? deadline : Math.min(next, deadline);
      continue;
    }
    const flip = flips.find((f) => f.source === r.source && f.kind === "stale");
    const why = flip?.kind === "stale" ? flip.reason : `${r.source} silent`;
    await tx`update status_sources set stale_since_ms = ${asOf} where source = ${r.source}`;
    await append(tx, clock, { at: isoMs(now), type: "source.stale", summary: `${r.source} stale: ${why}`, data: { source: r.source, sinceMs: asOf, reason: why } });
  }
  await addJob(tx, FRESH_KIND, {}, Math.max(0, Math.min(HOUR_MS, (next ?? now + HOUR_MS) - now)) / 1000);
}
