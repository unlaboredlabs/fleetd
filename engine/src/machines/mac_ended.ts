// Ended tasks' folders on a Mac (the hub's hub/mac_tool `tellEnded`, a check of its 5-minute sweep): each online Mac
// that lends its `mac` tool, the agents' Mac or a Mac that runs agents (`own_mac`), is told the tasks that ended in
// the last ENDED_DAYS (`node_action` mac_ended), and their folders there go (node/mac_tool `ended`), so a finished
// task's checkout and build output don't sit on the Mac's disk for days. Sent again each time, so a Mac that was
// offline, restarted or just used by a task that went on catches up at the next. The Mac can also report tasks
// whose folders or programs it still has. We check each one by ID, however long ago it ended.
//
// The hub's sweep is a timer of its one process. Here it is the job `MAC_ENDED`, a chain per team (../tasks/sweep/
// every.ts) while the team has such a Mac, its next run due a period later. A Mac holds a task's folder only once an
// agent sent it a step, so each `mac_send` starts the chain when none runs (`keepTelling`). It holds no transaction
// while a Mac answers, and one Mac that doesn't answer is logged and passed over, as the hub passes it over.
import { isoMs } from "fleetd/hub/store/time";
import { CAP_OWN_MAC } from "fleetd/shared/screens_wire";
import { failure, type Job, outsideJob, type Service, type Tx } from "../area.ts";
import { links, machineLink } from "../link/area.ts";
import { computerBoxes, computerSessions } from "../plugs.ts";
import { lockEnded } from "../tasks/follow.ts";
import { HELPER_ANSWER } from "../tasks/helper_answer.ts";
import { retryDue } from "../tasks/tasks.ts";
import * as every from "../tasks/sweep/every.ts";

export const MAC_ENDED = "machines.mac_ended";
/** How far back the Macs are told (the hub's mac_tool ENDED_DAYS, no export of the package). */
export const ENDED_DAYS = 7;
/** How often the Macs are told (the hub's SWEEP_EVERY_MS). */
const EVERY_SECONDS = 300;
/** How long a Mac may take removing them: a folder with a big build in it takes a while (the hub's ENDED_WAIT). */
const ENDED_WAIT_SEC = 120;
const checked = { t: "node_action", id: "", action: "mac_ended", waitsChecked: true } as const;

/** The team's Macs that lend their tool, online or not: the agents' Mac, and each machine whose node lists `own_mac`. */
async function lenders(tx: Tx): Promise<{ machineId: string; offline: boolean }[]> {
  return (
    await tx<{ machine_id: string; offline: boolean }[]>`
      select m.machine_id, coalesce(m.data ->> 'status', '') = 'offline' as offline from machines m
      where coalesce((m.data ->> 'agentsMac')::boolean, false)
        or exists (select 1 from machine_links l where l.machine_id = m.machine_id and l.capabilities ? ${CAP_OWN_MAC})
      order by m.machine_id`
  ).map((row) => ({ machineId: row.machine_id, offline: row.offline }));
}

/** The team has a Mac that lends its tool: what the loop looks at. */
export const hasLender = async (tx: Tx) => (await lenders(tx)).length > 0;

/** The Macs to tell now (online, linked) and the tasks that ended since `since`, as the hub's `TaskRecords.endedSince`. */
export async function toTell(tx: Tx, since: string, nowMs: number): Promise<{ macs: string[]; tasks: string[] }> {
  const macs: string[] = [];
  for (const m of await lenders(tx)) if (!m.offline && (await machineLink(tx, m.machineId))?.linked === true) macs.push(m.machineId);
  return { macs, tasks: macs.length === 0 ? [] : await eligible(tx, since, nowMs) };
}

async function eligible(tx: Tx, since: string, nowMs: number, taskId?: string): Promise<string[]> {
  const now = isoMs(nowMs);
  return (await tx<{ n: string }[]>`
    select n from tasks where state in ('done', 'failed', 'cancelled') and ended_at > ${since}
      ${taskId === undefined ? tx`` : tx`and n = ${taskId.slice(1)}`}
      and wake_due_ms is null and monitor_wakes = '[]'
      and not (state = 'done' and (asked_ms is not null or 'T' || n in (select task_id from ci_waits)
        or 'T' || n in (select data->>'helperOf' from tasks where state in ('queued', 'running', 'idle') and data->>'helperOf' is not null)
        or 'T' || n in (select h.data->>'helperOf' from tasks h where h.data->>'helperOf' is not null
          and h.n = any(array(select substring(data->>'task' from '^T([0-9]+)$')::bigint from jobs where kind = ${HELPER_ANSWER}))
          and exists (select 1 from jobs where kind = ${HELPER_ANSWER} and data->>'task' = 'T' || h.n and data->>'at' = h.ended_at))))
      and not (state in ('done', 'failed') and thread_id is not null and (
        n in (select t.n from threads th join tasks t on t.thread_id = th.thread_id and t.data->'threadRef'->>'machineId' = th.machine_id
          where th.data->>'watchingUntil' is not null or th.data->>'status' in ('running', 'waiting')
             or (th.data->>'backgroundUntil' is not null and th.data->>'backgroundUntil' > ${now}))
        or thread_id in (select s.session_id from ${computerSessions(tx)} s join ${computerBoxes(tx)} b on b.team_id = s.team_id and b.session_id = s.session_id
          where s.state = 'live')))
    order by n`).map((row) => `T${row.n}`);
}

type Removal = { task_id: string; version: string };

async function release(service: Service, team: string, machineId: string, pending: Removal): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const removed = await tx`delete from mac_removals where machine_id = ${machineId} and task_id = ${pending.task_id}
      and xmin::text = ${pending.version} returning 1`;
    if (removed.length) await retryDue(tx);
  });
}

export async function drainMacEnds(service: Service, team: string, machineId: string): Promise<boolean> {
  const [pending] = await service.db.transaction(team, (tx) => tx<Removal[]>`
    select task_id, xmin::text as version from mac_removals where machine_id = ${machineId}`);
  if (!pending) return false;
  const reply = await links(service).request(team, machineId, { ...checked, tasks: [] }, { waitSec: ENDED_WAIT_SEC });
  if (reply.ok === true && Array.isArray(reply.readyTasks) && reply.readyTasks.length === 0) await release(service, team, machineId, pending);
  return true;
}

async function confirmEnd(service: Service, team: string, machineId: string, taskId: string): Promise<void> {
  const pending = await service.db.transaction(team, async (tx) => {
    const [mac] = await tx<{ link_id: string }[]>`select l.link_id from machines m join machine_links l using (team_id, machine_id)
      where m.machine_id = ${machineId} and l.connection_id is not null for key share of m`;
    if (!mac || !(await lockEnded(tx, taskId))) return;
    if (!(await eligible(tx, "", service.clock.now(), taskId)).length) return;
    const [row] = await tx<Removal[]>`insert into mac_removals (machine_id, task_id)
      select ${machineId}, ${taskId} where not exists (select 1 from leases where name = ${`start:${taskId}`} and expires_at >= now())
      on conflict do nothing returning task_id, xmin::text as version`;
    return row && { ...row, linkId: Number(mac.link_id) };
  });
  if (!pending) return;
  const confirm = { ...checked, tasks: [taskId], confirmed: true } as const;
  const reply = await links(service).request(team, machineId, confirm, { waitSec: ENDED_WAIT_SEC, linkId: pending.linkId });
  await release(service, team, machineId, pending);
  if (reply.ok !== true) throw new Error(String(reply.message));
}

/** `MAC_ENDED`: tells each online Mac the tasks that ended, then the chain's next run. */
export const macEndedJob = outsideJob(
  async ({ team, service }, job: Job) => {
    const nowMs = service.clock.now();
    const since = isoMs(nowMs - ENDED_DAYS * 86_400_000);
    const told = await service.db.transaction(team, async (tx) => ((await every.holds(tx, MAC_ENDED, job)) ? await toTell(tx, since, nowMs) : undefined));
    if (!told) return;
    // Even an empty offer asks about leftovers. Only the drain handshake needs an empty reply.
    const frame = { ...checked, tasks: told.tasks, leftBehind: true };
    await Promise.all(
      told.macs.map(async (machineId) => {
        try {
          if (await drainMacEnds(service, team, machineId)) return;
          const reply = await links(service).request(team, machineId, frame, { waitSec: ENDED_WAIT_SEC });
          if (reply.ok !== true || !Array.isArray(reply.readyTasks)) return;
          for (const taskId of new Set(reply.readyTasks)) {
            if (typeof taskId !== "string" || !/^T[1-9]\d*$/.test(taskId)) continue;
            await confirmEnd(service, team, machineId, taskId);
          }
        } catch (error) {
          console.info(`ended tasks' folders not sent to ${machineId}: ${failure(error)}`);
        }
      }),
    );
    await service.db.transaction(team, async (tx) => {
      if (await hasLender(tx)) await every.next(tx, MAC_ENDED, job, EVERY_SECONDS, {});
      else await every.end(tx, MAC_ENDED, job);
    });
  },
  { key: () => MAC_ENDED },
);

/** Starts the team's chain unless one runs, its first run a period from now: for each step sent to a Mac. */
export const keepTelling = async (tx: Tx): Promise<void> => void (await every.start(tx, MAC_ENDED, EVERY_SECONDS));
