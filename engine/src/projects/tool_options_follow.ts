// What a session's start says of its tool's flags and variables (the hub's hub/tool_options/follow.ts), on fleetd's
// computers and the team's own alike: the machine's stream brings it on the session's summary.
import type { ProjectRef } from "fleetd/contracts";
import { afterStart } from "fleetd/hub/tool_options/rules";
import type { ToolOptionsStart } from "fleetd/shared/tool_options";
import { afterCommit, bySystem, type Service, type Tx, viewing } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { spreadSecrets } from "../vault/secret_spread.ts";
import { optionsChanged, putSealedOn, toolOption } from "./tool_options.ts";

type On = { service: Service; team: string };

/** The bot whose lead or agent runs as the thread. */
export async function botOf(tx: Tx, machineId: string, threadId: string): Promise<ProjectRef | undefined> {
  const [row] = await tx<{ machine_id: string; project_id: string }[]>`
    select machine_id, project_id from (
      (select 1 as prio, t.data -> 'projectRef' ->> 'machineId' as machine_id, t.data -> 'projectRef' ->> 'projectId' as project_id
       from tasks t where t.thread_id = ${threadId} and coalesce(t.data -> 'threadRef' ->> 'machineId', t.machine_id) = ${machineId} order by t.n desc limit 1)
      union all
      (select 2 as prio, t.data -> 'projectRef' ->> 'machineId' as machine_id, t.data -> 'projectRef' ->> 'projectId' as project_id
       from task_threads p join tasks t on t.team_id = p.team_id and t.n = p.n where p.machine_id = ${machineId} and p.thread_id = ${threadId} limit 1)
      union all
      (select 3 as prio, machine_id, project_id from leads where coalesce(thread_machine, machine_id) = ${machineId} and thread_id = ${threadId} limit 1)
    ) found order by prio limit 1`;
  return row && { machineId: row.machine_id, projectId: row.project_id };
}

/** A flag or variable the tool no longer takes is kept for Settings and said once in the bot's chat; a value the machine
 * lost is brought to it again. */
export async function noteStart({ service, team }: On, tx: Tx, thread: { machineId: string; threadId: string }, start: ToolOptionsStart): Promise<void> {
  const { machineId, threadId } = thread;
  const row = await toolOption(tx, start.tool, true);
  if (row === undefined) return;
  let lost = false;
  if (Date.parse(start.at) > Date.parse(row.updatedAt)) {
    for (const name of start.missing) {
      const on = row.sealedOn[name] ?? [];
      if (!on.some((x) => x.machineId === machineId)) continue;
      await putSealedOn(tx, row, name, on.filter((x) => x.machineId !== machineId));
      lost = true;
    }
  }
  if (lost) afterCommit(tx, () => void viewing(bySystem("a tool's keys go to every computer that runs it"), () => spreadSecrets({ service, team })));
  const after = afterStart(row, machineId, start);
  if (after === undefined) return;
  await tx`update tool_options set starts = ${JSON.stringify(after.starts)} where tool = ${row.tool}`;
  if (after.news) await optionsChanged(tx, service.clock, row.tool, after.line ?? "What a coding tool takes of its flags and variables changed");
  const bot = after.line === undefined ? undefined : await botOf(tx, machineId, threadId);
  if (bot !== undefined) await recordActivity(tx, service.clock, bot, { kind: "connection", tone: "warning", label: after.line! });
}
