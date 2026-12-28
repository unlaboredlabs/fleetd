// A clone while it runs (the hub's `Clones` in hub/projects/add.ts and its start-up `failInterrupted`).
//
// The hub keeps a watcher per add id in memory, which the executor hands each `clone_progress` frame, and at its
// start fails the clones the last process never finished. Here:
// - The clone is a row (`project_clones`) with the progress last told, so the frame is told on whichever instance
//   holds the machine's link, under the row's lock: the same pacing as the hub's, from any instance.
// - The instance that waits for the clone's end holds the lease `clone:<add id>`, renewed with its beat. A job
//   per clone (`projects.clones`, the `projects` loop's) looks every 30 s: a row whose lease ran out is a clone cut
//   off with its instance, and gets its `project.add_failed` as a hub restart gives it.
import { problem } from "fleetd/hub/projects/adding";
import type { CloneProgressData, GitHubRepo, MachineId } from "fleetd/contracts";
import { cutPath, fitFailed } from "fleetd/hub/projects/inspect";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import type { CloneProgressFrame } from "fleetd/shared/sessions";
import { jsPrefix } from "fleetd/shared/text";
import { acquireLease, addJob, append, type JobHandler, type NodeHandler, perInstance, releaseLease, type Service, type Tx } from "../area.ts";
import { cutOff } from "./calls.ts";

/** How long a clone's waiting instance holds it without a beat: then it is taken for cut off. */
export const CLONE_LEASE_SECONDS = 30;
/** How often a clone's job looks whether its instance is still there. */
export const WATCH_SECONDS = 30;
export const WATCH_JOB = "projects.clones";

const leaseOf = (addId: string) => `clone:${addId}`;

/** The clones this instance waits on, as `<team> <add id>`: its beat renews their leases. */
export const waiting = perInstance(() => new Set<string>());

/** Progress events: on each phase change and its 100 %, else every 5 percent at most once a second. */
export function progressDue(last: { atMs: number; phase: string; percent: number } | undefined, phase: string, percent: number, nowMs: number): boolean {
  if (!last) return true;
  return last.phase !== phase || (percent === 100 && last.percent !== 100) || (percent >= Math.min(last.percent + 5, 255) && nowMs - last.atMs >= 1000);
}

/** `project.clone_progress`, as the hub tells it. */
export async function tellProgress(tx: Tx, clock: Clock, clone: { addId: string; machineId: MachineId; repo: GitHubRepo; path: string }, phase: CloneProgressData["phase"], percent?: number, detail?: string): Promise<void> {
  const data: CloneProgressData = {
    addId: clone.addId,
    repo: clone.repo,
    path: cutPath(clone.path, 500),
    phase,
    ...(percent !== undefined ? { percent } : {}),
    ...(detail !== undefined ? { detail: jsPrefix(detail, 120) } : {}),
  };
  const pct = percent !== undefined ? ` ${percent}%` : "";
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "project.clone_progress",
    machineId: clone.machineId,
    summary: jsPrefix(`cloning ${clone.repo} on ${clone.machineId}: ${phase.replaceAll("_", " ")}${pct}`, 200),
    data,
  });
}

/** Starts a clone's row, its lease and its watch, and tells its `starting`. */
export async function begin(tx: Tx, service: Service, clone: { addId: string; machineId: MachineId; repo: GitHubRepo; path: string }): Promise<void> {
  const now = service.clock.now();
  await tx`insert into project_clones (add_id, machine_id, repo, path, started_ms, last_ms, last_phase, last_percent)
    values (${clone.addId}, ${clone.machineId}, ${clone.repo}, ${clone.path}, ${now}, ${now}, 'starting', 0)`;
  await acquireLease(tx, leaseOf(clone.addId), service.instance.id, CLONE_LEASE_SECONDS);
  await addJob(tx, WATCH_JOB, { addId: clone.addId }, WATCH_SECONDS);
  await tellProgress(tx, service.clock, clone, "starting");
}

/**
 * The clone has ended (in the transaction that tells how): its row and lease go. False when the row was gone: its
 * watch took it for cut off and told its end already.
 */
export async function end(tx: Tx, service: Service, addId: string): Promise<boolean> {
  const gone = await tx`delete from project_clones where add_id = ${addId} returning add_id`;
  await releaseLease(tx, leaseOf(addId), service.instance.id);
  return gone.length > 0;
}

type CloneRow = { add_id: string; machine_id: string; repo: string; path: string; last_ms: string; last_phase: string; last_percent: number };

/** A `clone_progress` frame from a machine, on the instance that holds its link. */
export const progress: NodeHandler = async (from, frame, service) => {
  const f = frame as unknown as CloneProgressFrame;
  if (typeof f.addId !== "string" || typeof f.phase !== "string") return;
  await service.db.transaction(from.team, async (tx) => {
    const [row] = await tx<CloneRow[]>`select add_id, machine_id, repo, path, last_ms, last_phase, last_percent from project_clones
      where add_id = ${f.addId} and machine_id = ${from.machine} for update`;
    if (!row) return;
    const now = service.clock.now();
    const pct = Math.min(Math.max(Math.trunc(f.percent ?? 0), 0), 255);
    if (!progressDue({ atMs: Number(row.last_ms), phase: row.last_phase, percent: row.last_percent }, f.phase, pct, now)) return;
    await tx`update project_clones set last_ms = ${now}, last_phase = ${f.phase}, last_percent = ${pct} where add_id = ${row.add_id}`;
    await tellProgress(tx, service.clock, { addId: row.add_id, machineId: row.machine_id, repo: row.repo, path: row.path }, f.phase, f.percent, f.detail);
  });
};

/** Renews the leases of the clones this instance waits on: with its beat. */
export async function renew(service: Service): Promise<void> {
  for (const held of waiting(service)) {
    const [team, addId] = held.split(" ") as [string, string];
    await service.db.transaction(team, (tx) => acquireLease(tx, leaseOf(addId), service.instance.id, CLONE_LEASE_SECONDS)).catch((error) => {
      console.error(`projects: a clone's lease was not renewed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/** The watch: a clone whose instance went away gets its `project.add_failed`, as a hub restart gives it. */
export const watch: JobHandler = async ({ tx, clock, service }, job) => {
  const addId = (job.data as { addId?: unknown }).addId;
  if (typeof addId !== "string") return;
  const [row] = await tx<CloneRow[]>`select add_id, machine_id, repo, path, last_ms, last_phase, last_percent from project_clones where add_id = ${addId} for update`;
  if (!row) return;
  const held = await tx`select 1 from leases where name = ${leaseOf(addId)} and expires_at > now()`;
  if (held.length > 0) {
    await addJob(tx, WATCH_JOB, { addId }, WATCH_SECONDS);
    return;
  }
  await tx`delete from project_clones where add_id = ${addId}`;
  await tx`delete from leases where name = ${leaseOf(addId)}`;
  if (await cutOff(tx, service, addId)) return;
  const data = fitFailed({
    addId,
    repo: row.repo,
    path: row.path,
    problem: problem("clone_failed", `fleetd restarted while cloning ${row.repo}`, "Add it again; a clone that finished on the machine is offered for reuse"),
  });
  await append(tx, clock, { at: isoMs(clock.now()), type: "project.add_failed", machineId: row.machine_id, summary: data.message, data });
};
