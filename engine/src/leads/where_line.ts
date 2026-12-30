// Where the team's agents run, as of now, in one line of the lead's state (every wake, every start) and of each
// message a person sends it: fleetd's computers with the plan's at-once limit or why none start, the team's own
// machines as they are, the team's pick between them, and the bot's agents that wait in line for a computer. They
// change between turns, so each turn reads them fresh. An agent in line starts by itself, so this line alone says it
// without waking the lead repeatedly, except for a long wait, told once.
import type { Machine, ProjectRef } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { ownMachinesOnly } from "../machines/own.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { computersAllowed, computerStarts, providedOn } from "../plugs.ts";
import { type AgentLine, type AgentsOn, heldNow, pickOf } from "../plugs/tasks.ts";
import { computerTierLabel } from "../plugs/words.ts";

/** How many of the team's machines the line names; the rest are counted. */
const NAMED = 8;

const PICK_WORDS: Record<AgentsOn, string> = {
  own_only: "Your machines only",
  own_first: "Your machines first, then fleetd's computers",
  hosted_only: "fleetd's computers only",
};

function machineWords(m: Machine, runsAgents: boolean): string {
  const notes = [m.status === "degraded" && m.degradedReason ? `${m.status}: ${m.degradedReason}` : m.status];
  if (m.agentsMac) notes.push("the agents' Mac, no agents");
  else if (!runsAgents) notes.push("no agents");
  return `${m.name} (${notes.join(", ")})`;
}

/** The bot's agents in line for one of fleetd's computers, longest waiting first: all in one part, with the first's reason and time. */
function waitWords(waiting: { id: string; line: string }[]): string | undefined {
  const [first] = waiting;
  if (!first) return undefined;
  const n = waiting.length;
  const ids = waiting.slice(0, NAMED).map((w) => w.id).join(", ") + (n > NAMED ? ` and ${n - NAMED} more` : "");
  return `${n} of your agents (${ids}) ${n === 1 ? "waits" : "wait"} in line for one of fleetd's computers, ${n === 1 ? "starts by itself and doesn't" : "start by themselves and don't"} fail for it${n === 1 ? "" : " (`agents` says when each does)"}. ${first.id}: ${first.line}`;
}

/** The line: `where agents run now: …`. */
export async function whereLine(tx: Tx, nowMs: number, r: ProjectRef): Promise<string> {
  const [provided, rows, own, pinned, waiting] = await together(
    providedOn(tx),
    tx<{ data: Machine }[]>`select data from machines where machine_id <> ${RUNNER_ID} order by machine_id`,
    ownRunners(tx),
    ownMachinesOnly(tx, r),
    tx<{ id: string; line: string }[]>`
      select 'T' || t.n as id, s.line from tasks t join ${computerStarts(tx)} s on s.session_id = t.thread_id
      where t.machine_id = ${r.machineId} and t.project_id = ${r.projectId} and t.state = 'running'
        and t.data -> 'threadRef' ->> 'machineId' = ${RUNNER_ID} and s.capacity_ms is not null and s.line is not null
      order by s.first_ms, t.n`,
  );
  const parts: string[] = [];
  const line: AgentLine = { bot: r };
  const pick = provided && !pinned && own.length > 0 ? await pickOf(tx, line) : undefined;
  const home = rows.find(({ data }) => data.machineId === r.machineId)?.data;
  const local = pinned || line.placement === "local";
  const programs = line.programs?.length ? new Intl.ListFormat("en").format(line.programs) : undefined;
  if (provided && !local && line.placement !== "own_only") {
    const held = await heldNow(tx, nowMs);
    if (held) parts.push(programs ? `${programs} agents wait for fleetd's computers (${held.reason})` : `fleetd's computers start no agent now (${held.reason})`);
    else {
      const { atOnce, tier } = await computersAllowed(tx, nowMs);
      const label = computerTierLabel(tier);
      const start = programs ? `${programs} agents start on ` : line.placement === "hosted_default" ? "agents start on " : "";
      parts.push(`${start}fleetd's computers, up to ${atOnce} agents at once${label ? ` on the workspace's ${label}` : ""}`);
    }
  }
  const machines = rows.map((row) => machineWords(row.data, own.includes(row.data.machineId)));
  const more = machines.length > NAMED ? ` and ${machines.length - NAMED} more` : "";
  parts.push(`the workspace's machines: ${machines.length === 0 ? "none" : machines.slice(0, NAMED).join(", ") + more}`);
  if (provided && local) {
    if (!home) parts.push("this bot's machine was removed");
    else if (pick === "hosted_only") parts.push(`no agent can start by default because it needs ${home.name} and the workspace is set to "${PICK_WORDS[pick]}"`);
    else parts.push(own.includes(r.machineId) ? `agents run only on ${home.name}` : `agents wait for ${home.name}`);
  } else if (line.placement === "hosted_default") {
    if (programs && pick) parts.push(`other agents go to ${PICK_WORDS[pick]}`);
    parts.push(`placement "own" runs on ${home?.name ?? r.machineId}`);
  } else if (pick) parts.push(`agents go to ${PICK_WORDS[pick]}`);
  const waits = waitWords(waiting);
  if (waits !== undefined) parts.push(waits);
  return `where agents run now: ${parts.join("; ")}`;
}
