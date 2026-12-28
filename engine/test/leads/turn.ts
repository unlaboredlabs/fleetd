// The sender's durable run input and the matching runner snapshot for tests of individual lead handlers.
import type { ProjectRef } from "fleetd/contracts";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { check, startsSettled } from "../../src/leads/follow.ts";
import { bindRun, type Origin } from "../../src/leads/requester.ts";
import type { TestDb } from "../harness.ts";

export async function caughtUp(tx: Tx, machine: string): Promise<void> {
  await tx`insert into machine_links (machine_id, connection_id, link_id, live_link, caught_up, seen_ms)
    values (${machine}, gen_random_uuid(), 1, 1, '{}', 0)
    on conflict (team_id, machine_id) do update set live_link = machine_links.link_id, caught_up = '{}'`;
}

export async function turn(tx: Tx, r: ProjectRef, threadId: string, origin: Origin): Promise<void> {
  await caughtUp(tx, r.machineId);
  const runId = crypto.randomUUID();
  await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${r.machineId}, ${r.projectId}, ${threadId}, '', 1) on conflict do nothing`;
  const tracked = { runId, activeRunId: runId, activeRunStarting: false, turnRunIds: [runId], turnInputsComplete: true };
  await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data, tracked)
    values (${r.machineId}, ${r.projectId}, ${threadId}, '', '{"status":"running"}', ${tracked}::jsonb)
    on conflict (team_id, machine_id, thread_id) do update set tracked = excluded.tracked`;
  await bindRun(tx, r, { machineId: r.machineId, threadId }, runId, origin);
}

/** Checks lead followers and runs `rounds` of due `leads.*` jobs across `instances`, waiting for started runs to settle. */
export async function settleLeadChecks(
  db: TestDb,
  instances: Instance[],
  teamId: string,
  opts: { rounds?: number; retries?: boolean; scopeTeam?: boolean } = {},
): Promise<void> {
  const { rounds = 3, retries = false, scopeTeam = false } = opts;
  await Promise.all(instances.map((i) => check(i.service, teamId)));
  for (let i = 0; i < rounds; i++) {
    if (scopeTeam) {
      await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${teamId} and kind like 'leads.%' and (${retries} or kind <> 'leads.start_retry')`;
    } else {
      await db.admin`update jobs set due_at = now() - interval '1 second' where kind like 'leads.%' and (${retries} or kind <> 'leads.start_retry')`;
    }
    await Promise.all(instances.map((inst) => inst.jobs()));
    await Promise.all(instances.map((inst) => startsSettled(inst.service)));
  }
}

/** Runs `leads.*` (and `extraLike` / `extraKind`) jobs for `teamId` on `instances` until none remain. */
export async function settleLeadJobs(
  db: TestDb,
  instances: Instance[],
  teamId: string,
  extra: "tasks.queue%" | "chat.%",
): Promise<void> {
  for (let round = 0; round < 20; round++) {
    await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${teamId} and (kind like 'leads.%' or kind like ${extra}) and due_at > now()`;
    await Promise.all(instances.map((i) => i.jobs()));
    const [due] = await db.admin<{ n: number }[]>`select count(*)::int as n from jobs where team_id = ${teamId} and (kind like 'leads.%' or kind like ${extra})`;
    if (due?.n === 0) return;
  }
  throw new Error("the jobs never finished");
}
