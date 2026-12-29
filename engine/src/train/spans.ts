// The check runs the train decided a head on, as `ci.check` spans (the hub's `Train.checkSpans`): the Time page's CI
// lane, and what the Factory's CI figures are folded from once the change lands (src/status/metrics/pipeline_store.ts).
// The change's state spans are folded from its events instead (src/status/time/project.ts).
//
// What differs from the hub: written in a transaction of their own once GitHub's read decided the head, so the step's
// writes never wait on the spans' writer lock; a read that decides it again finds them closed and changes nothing. No
// `ci.queue` spans: the hub times those from its own push, which this train doesn't keep.
import type { Change, SpanExtra } from "fleetd/contracts";
import { parseMs } from "fleetd/hub/store/time";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { Tx } from "../area.ts";
import { writeHub } from "../status/time/ingest.ts";
import type { Flaky } from "./reruns.ts";

const OK = ["success", "neutral", "skipped"];

/** One `ci.check` span per check run of `sha` that started; a check in `flaky` failed and passed on the train's re-run. */
export async function checkSpans(tx: Tx, change: Change, sha: string, runs: CheckRun[], nowMs: number, flaky: Flaky[] = []): Promise<void> {
  const ids = {
    machineId: change.projectRef.machineId,
    projectId: change.projectRef.projectId,
    workstreamId: change.workstreamId,
    ...(change.taskId === undefined ? {} : { taskId: change.taskId }),
  };
  const key = (r: CheckRun) => `check/${change.changeId}/${sha}/${r.name}`;
  // A head decided again (green, waiting on a review) finds its spans closed: no write, and no wait on the lock.
  const keys = runs.map(key);
  const closed = new Set((await tx<{ src_key: string }[]>`select src_key from time_spans where src = 'h' and src_key = any (${tx.array(keys, "text")}::text[]) and end_ms is not null`).map((r) => r.src_key));
  for (const r of runs) {
    if (closed.has(key(r))) continue;
    const startMs = r.started_at ? parseMs(r.started_at) : undefined;
    if (startMs === undefined) continue;
    const end = r.completed_at ? parseMs(r.completed_at) : undefined;
    const status = end === undefined ? "incomplete" : OK.includes(r.conclusion ?? "") ? "ok" : r.conclusion === "cancelled" ? "cancelled" : "failed";
    const extra = {
      check: r.name.slice(0, 200),
      ...(r.html_url ? { url: r.html_url.slice(0, 500) } : {}),
      ...(flaky.some((f) => f.check === r.name) ? { reran: true } : {}),
    } as SpanExtra;
    await writeHub(tx, {
      src: "h",
      srcKey: key(r),
      kind: "ci.check",
      startMs,
      endMs: Math.max(end ?? nowMs, startMs),
      ids,
      lane: `change:${change.repo}#${change.prNumber}/ci`,
      label: r.name,
      status,
      extra,
    });
  }
}
