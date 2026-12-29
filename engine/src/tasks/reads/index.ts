// Reading tasks, threads and a project's state (the hub's executor/tools.ts and agents/tools.ts): fleetd_status
// (./status.ts), project_get (./project.ts) and agents_list (./agents.ts), each one transaction as the team over
// the rows the executor's store keeps (src/tasks/executor/store.ts); ./sources.ts is what they read of other areas.
// What a session said (thread_tail, actions_list, agent_work: ./session.ts) is asked of the instance following it.
import { type Area, outside } from "../../area.ts";
import { agentsList } from "./agents.ts";
import { projectGet } from "./project.ts";
import { actionsList, agentWork, threadTail } from "./session.ts";
import { SOURCES, type Sources } from "./sources.ts";
import { fleetdStatus } from "./status.ts";

export { SOURCES, type Sources };

/** What src/tasks/area.ts spreads into the tasks area: the tools. */
export function reads(sources: Sources = SOURCES): Required<Pick<Area, "tools">> {
  return {
    tools: {
      fleetd_status: (call) => fleetdStatus(call, sources),
      project_get: (call, input) => projectGet(call, input, sources),
      agents_list: (call, input) => agentsList(call, input, sources),
      thread_tail: outside(threadTail),
      actions_list: outside(actionsList),
      agent_work: outside(agentWork),
    },
  };
}
