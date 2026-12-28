// The daily check-in (the hub's hub/watchers/checkin.ts and checkin_facts.ts): a watcher of kind `checkin`, one per
// bot and off until a person switches it on in the bot's settings. Once a day, at 09:00 in the zone it was switched on
// in, the service reads what may wait in the bot (open orders that stalled, requests that wait on a person, follow-ups
// the lead promised in the chat); a day with none, or with the same ones as the last look, starts no session and
// posts nothing (./watchers.ts). Otherwise a session with no tools turns them into at most one offer, which goes in the
// chat as a lead message with buttons. It only offers: nothing starts until the person taps a button, their own
// message to the lead (`offerTapped` ties it to the offer). What it reads, says and checks is the hub's
// (fleetd/hub/watchers/checkin), imported; here are its reads of the team's rows.
import type { ChatMessage, ProjectRef, Task } from "fleetd/contracts";
import { type CheckInFacts, PROMISE_MS, promises, STALL_MS, WAIT_MS } from "fleetd/hub/watchers/checkin";
import { postedByHub } from "fleetd/hub/chat/rules";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Tx } from "../area.ts";
import { openRequests } from "../chat/requests.ts";
import { workstreamsList } from "../orders/workstreams.ts";

/** Orders, requests and messages read, at most: the newest. */
const READ = 50;

/**
 * Whether anything of an order is still in flight (the hub's automations `inFlight`): an agent of it (not a reviewer)
 * queued, running or idle, a done one waiting on CI or a merge or on a Monitor of its own, an approval or secret
 * request of it open, or a PR of it on the train.
 */
async function inFlight(tx: Tx, now: number, r: ProjectRef, w: string): Promise<boolean> {
  const [m, p] = [r.machineId, r.projectId];
  const [row] = await tx<{ busy: boolean }[]>`select (
      exists (select 1 from tasks where machine_id = ${m} and project_id = ${p} and workstream_id = ${w}
        and state in ('queued', 'running', 'idle') and ('T' || n) not in (select task_id from review_tasks))
      or exists (select 1 from ci_waits c join tasks t on ('T' || t.n) = c.task_id where t.machine_id = ${m} and t.project_id = ${p} and t.workstream_id = ${w})
      or exists (select 1 from tasks t join threads th on th.machine_id = t.data #>> '{threadRef,machineId}' and th.thread_id = t.thread_id
        where t.machine_id = ${m} and t.project_id = ${p} and t.workstream_id = ${w} and t.state = 'done' and th.data ->> 'watchingUntil' > ${isoMs(now)})
      or exists (select 1 from requests where project_key = ${`${m}/${p}`} and state in ('open', 'approved') and data ->> 'workstreamId' = ${w})
      or exists (select 1 from changes where machine_id = ${m} and project_id = ${p} and workstream_id = ${w}
        and state not in ('merged', 'refused', 'abandoned'))
    ) as busy`;
  return row?.busy === true;
}

/** The newest time anything of the order changed: the order itself, or one of its agents starting or ending. */
async function lastMoved(tx: Tx, r: ProjectRef, w: { workstreamId: string; updatedAt: string; createdAt: string }): Promise<number> {
  let ms = parseMs(w.updatedAt) ?? parseMs(w.createdAt) ?? 0;
  const tasks = await tx<{ data: Task }[]>`select data from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and workstream_id = ${w.workstreamId} order by n desc limit 20`;
  for (const { data: t } of tasks) for (const at of [t.createdAt, t.startedAt, t.endedAt]) ms = Math.max(ms, at === undefined ? 0 : (parseMs(at) ?? 0));
  return ms;
}

/** What the check-in reads in the bot: its stalled orders, requests waiting on a person, the lead's promises, the orders closed lately. */
export async function checkInFacts(tx: Tx, now: number, r: ProjectRef): Promise<CheckInFacts> {
  const stalled: CheckInFacts["stalled"] = [];
  for (const w of await workstreamsList(tx, { projectRef: r, state: "open", limit: READ })) {
    if (await inFlight(tx, now, r, w.workstreamId)) continue;
    const moved = await lastMoved(tx, r, w);
    if (now - moved >= STALL_MS) stalled.push({ id: w.workstreamId, title: w.title, since: isoMs(moved) });
  }
  const waiting = (await openRequests(tx, READ, r)).flatMap((q) => {
    const at = parseMs(q.createdAt);
    return at === undefined || now - at < WAIT_MS ? [] : [{ id: q.requestId, kind: q.kind, text: q.text, at: q.createdAt }];
  });
  const said = await tx<{ data: ChatMessage; source: string | null }[]>`select data, source from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 0 and created_ms >= ${now - PROMISE_MS}
      and data ->> 'author' = 'lead' order by seq desc limit ${READ}`;
  const promised = said
    .flatMap(({ data: m, source }) => {
      if (postedByHub(source) || m.state !== "final" || m.history !== undefined || !promises(m.text ?? "")) return [];
      return [{ id: m.messageId, text: m.text ?? "", at: m.createdAt }];
    })
    .reverse();
  const closed = (await workstreamsList(tx, { projectRef: r, state: "done", limit: READ })).filter((w) => (parseMs(w.updatedAt) ?? 0) >= now - PROMISE_MS).map((w) => w.title);
  return { stalled, waiting, promised, closed };
}
