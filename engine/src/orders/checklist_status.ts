import type { ProjectRef, TodoLink, Workstream } from "fleetd/contracts";
import { projectKey } from "fleetd/hub/approvals/request";
import type { Checklist } from "fleetd/hub/checklist/list";
import { isoMs } from "fleetd/hub/store/time";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import { parsePrUrl, prUrl } from "fleetd/shared/git_host";
import { numberOf, type Tx } from "../area.ts";
import { orderMotion } from "../tasks/tasks.ts";
import { type LinkStatus, planRules } from "./checklist_rules.ts";

type LinkedTask = { id: string; parent: string; ended: boolean; waiting: boolean; pr: string | null; outcome: string | null };
type LinkedPr = { id: string; parent: string | null; ended: boolean; task: string | null; outcome: string | null };

async function changes(tx: Tx, ref: ProjectRef, urls: (string | undefined | null)[]): Promise<LinkedPr[]> {
  const pulls = [...new Set(urls)].flatMap((url) => {
    const parsed = url && parsePrUrl(url);
    return parsed && Number.isSafeInteger(parsed.number) ? [{ url, repo: parsed.repo.toLowerCase(), num: parsed.number }] : [];
  });
  if (!pulls.length) return [];
  return tx<LinkedPr[]>`
    select p.url as id, c.workstream_id as parent, c.data->>'taskId' as task,
      case when c.state = 'merged' then c.data->>'updatedAt' end as outcome,
      c.state = any(string_to_array(${TERMINAL_STATES.join(",")}, ',')) as ended
    from jsonb_to_recordset(${pulls}::jsonb) as p(url text, repo text, num bigint)
    join lateral (select machine_id, project_id, workstream_id, state, data from changes
      where repo = p.repo and pr_number = p.num order by n desc limit 1) c on true
    where c.machine_id = ${ref.machineId} and c.project_id = ${ref.projectId}`;
}

/** A PR's address as fleetd stores it, whichever of its host's pages `url` names, lowercased. */
const stored = (url: string): string => {
  const pr = parsePrUrl(url);
  return (pr ? prUrl(pr.repo, pr.number) : url).toLowerCase();
};

async function waitingPrs(tx: Tx, ref: ProjectRef, links: TodoLink[]): Promise<Set<string>> {
  const urls = links.flatMap(({ pr }) => pr && parsePrUrl(pr) ? [stored(pr)] : []);
  if (!urls.length) return new Set();
  const rows = await tx<{ url: string }[]>`
    with waits as materialized (
      select substr(task_id, 2)::bigint as n, lower(url) as url from ci_waits
      where task_id ~ '^T[0-9]{1,18}$' and lower(url) = any(string_to_array(${urls.join(",")}, ',')))
    select distinct waits.url from waits join tasks t on t.n = waits.n
      join workstreams w on w.machine_id = t.machine_id and w.project_id = t.project_id and 'W' || w.n = t.workstream_id
    where t.machine_id = ${ref.machineId} and t.project_id = ${ref.projectId}
      and t.state not in ('failed', 'cancelled') and w.state = 'open'`;
  return new Set(rows.map((row) => row.url));
}

export async function linkStatus(tx: Tx, ref: ProjectRef, list: Checklist, nowMs: number): Promise<LinkStatus & { outcome(link: TodoLink): string | undefined }> {
  const links = list.items.flatMap(({ state, link }) => state !== "done" && link ? [link] : []);
  const now = isoMs(nowMs);
  const prs = new Map<string, LinkedPr>();
  for (const row of await changes(tx, ref, links.map((link) => link.pr))) prs.set(row.id, row);
  const taskIds = links.flatMap((link) => [link.taskId, prs.get(link.pr ?? "")?.task])
    .map((id) => numberOf("T", id ?? "")).filter((id) => id !== undefined);
  const tasks = new Map<string, LinkedTask>();
  if (taskIds.length) {
    const rows = await tx<LinkedTask[]>`
      select 'T' || t.n as id, t.workstream_id as parent, t.state in ('done', 'failed', 'cancelled') as ended,
        case when t.state in ('done', 'failed') then t.ended_at end as outcome,
        coalesce(t.data->'result'->>'prUrl', t.data->>'pr') as pr,
        t.state = 'done' and (exists (select 1 from ci_waits where task_id = 'T' || t.n)
          or exists (select 1 from task_questions where task_id = 'T' || t.n)
          or exists (select 1 from threads th where th.machine_id = t.data->'threadRef'->>'machineId'
            and th.thread_id = t.thread_id and th.data->>'watchingUntil' > ${now})) as waiting
      from unnest(string_to_array(${[...new Set(taskIds)].join(",")}, ',')::bigint[]) as wanted(num)
      cross join lateral (select n, state, data, ended_at, thread_id, workstream_id, machine_id, project_id from tasks where n = wanted.num offset 0) t
      where t.machine_id = ${ref.machineId} and t.project_id = ${ref.projectId}`;
    for (const row of rows) tasks.set(row.id, row);
    const reported = rows.map((row) => row.pr).filter((url) => url && !prs.has(url));
    for (const row of await changes(tx, ref, reported)) prs.set(row.id, row);
  }

  const explicit = new Set(links.map((link) => link.workstreamId));
  const orderIds = [...explicit, ...Array.from(tasks.values(), (task) => task.parent), ...Array.from(prs.values(), (pr) => pr.parent)]
    .map((id) => numberOf("W", id ?? "")).filter((id) => id !== undefined);
  const closed = new Set<string>();
  const completed = new Map<string, Workstream>();
  const decisions = new Set<string>();
  const open = new Set<string>();
  const questions = new Set<string>();
  if (orderIds.length) {
    const orders = await tx<{ id: string; state: string; completed: Workstream | null; waiting: boolean; question: boolean }[]>`
      with asked as materialized (
        select distinct task_id, case when pg_input_is_valid(substr(task_id, 2), 'bigint') then substr(task_id, 2)::bigint end as num from task_questions
      ), questioned as materialized (
        select t.workstream_id from asked cross join lateral (
          select n, machine_id, project_id, workstream_id, state from tasks where n = asked.num offset 0
        ) t where t.machine_id = ${ref.machineId} and t.project_id = ${ref.projectId} and t.state = 'done' and asked.task_id = 'T' || t.n
      )
      select 'W' || w.n as id, w.state, case when w.state = 'done' then w.data end as completed,
        exists (select 1 from requests where project_key = ${projectKey(ref)}
        and state = 'open' and data->>'workstreamId' = 'W' || w.n) as waiting,
        w.state = 'open' and exists (select 1 from questioned where workstream_id = 'W' || w.n) as question
      from unnest(string_to_array(${[...new Set(orderIds)].join(",")}, ',')::bigint[]) as wanted(num)
      cross join lateral (select n, machine_id, project_id, state, data from workstreams where n = wanted.num offset 0) w
      where w.machine_id = ${ref.machineId} and w.project_id = ${ref.projectId}`;
    for (const order of orders) {
      if (order.waiting) decisions.add(order.id);
      if (order.question) questions.add(order.id);
      if (order.completed) completed.set(order.id, order.completed);
      if (order.state === "open") open.add(order.id);
      else closed.add(order.id);
    }
  }
  const tracked = planRules?.presentChecklist ? [...open, ...completed.keys()] : [...open];
  const motion = await orderMotion(tx, ref, tracked.filter((id) => explicit.has(id)), now);
  const busy = new Set(motion.filter((order) => order.busy).map((order) => order.workstreamId));
  const dependencies = await waitingPrs(tx, ref, links);
  const onTrain = (url: string) => prs.get(url)?.ended === false;
  const waiting = (id?: string | null) => {
    const task = tasks.get(id ?? "");
    return !!task && (!task.ended || (task.waiting && open.has(task.parent)) || decisions.has(task.parent) || onTrain(task.pr ?? ""));
  };
  return {
    order: (id) => busy.has(id),
    orderRecord: (id) => busy.has(id) ? undefined : completed.get(id),
    task: (id) => tasks.get(id)?.ended === false,
    pr: onTrain,
    closed: (id) => closed.has(id),
    outcome: (link) => {
      const task = tasks.get(link.taskId ?? "");
      const pr = prs.get(link.pr ?? task?.pr ?? "");
      if ([link.workstreamId, task?.parent, pr?.parent].some((id) => id && !completed.has(id) && !open.has(id))) return;
      if ((link.taskId && !task?.outcome) || (link.pr && !pr?.outcome)) return;
      const latest = task?.outcome && pr?.outcome && task.outcome > pr.outcome ? task.outcome : pr?.outcome ?? task?.outcome;
      return completed.get(link.workstreamId ?? "")?.updatedAt ?? latest ?? undefined;
    },
    ended: (link) => tasks.get(link.taskId ?? "")?.ended === true || prs.get(link.pr ?? "")?.ended === true,
    belongs: (link, id) => tasks.get(link.taskId ?? "")?.parent === id || prs.get(link.pr ?? "")?.parent === id,
    waiting: (link) => {
      const pr = prs.get(link.pr ?? "");
      if (questions.has(link.workstreamId ?? "") || dependencies.has(stored(link.pr ?? ""))) return true;
      return decisions.has(link.workstreamId ?? "") || decisions.has(pr?.parent ?? "") || waiting(link.taskId) || waiting(pr?.task);
    },
  };
}
