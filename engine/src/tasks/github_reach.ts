// The word to a machine's agents when git there stops reaching GitHub, and when it reaches it again (the hub's
// hub/tasks/index.ts `githubReach`, which its landing scanner calls through `work(hub).onGithubReach`).
//
// What the hub keeps in memory, and where it is here:
// - Which machines the scanner last found down (hub/work's `down`, and the link's own set), so the agents hear each
//   change once. Here one column of the machine's link row, changed under that row's lock (src/link/rows.ts
//   `githubReached`): of two instances whose scans find the same, one sees it flip, and that one tells the agents.
// - Nothing of the notice itself: one try per agent, a failure logged, on the hub and here. An instance that dies
//   between the flip and the notice leaves the agents untold, as a hub that stops there does.
import type { Task } from "fleetd/contracts";
import { requestId } from "fleetd/hub/tasks/launch";
import { GITHUB_BACK, GITHUB_DOWN } from "fleetd/hub/tasks/render";
import { failure, type Service, type Tx } from "../area.ts";
import { send } from "./executor/sessions.ts";

/** The team's running tasks on the machine, oldest first (the hub's `TaskRecords.runningOn`). */
async function runningOn(tx: Tx, machineId: string): Promise<Task[]> {
  return (await tx<{ data: Task }[]>`select data from tasks where machine_id = ${machineId} and state = 'running' order by n`).map((row) => row.data);
}

/** Whether an agent of the team runs on the machine now. */
export async function runsOn(tx: Tx, machineId: string): Promise<boolean> {
  return (await tx`select 1 from tasks where machine_id = ${machineId} and state = 'running' limit 1`).length > 0;
}

/**
 * Tells each agent running on the machine that git there can't reach GitHub now, or (`reached`) that it can again.
 * Waits on the machine, so the caller holds no transaction.
 */
export async function githubReach(service: Service, team: string, machineId: string, reached: boolean): Promise<void> {
  const [text, part] = reached ? [GITHUB_BACK, "github-back"] : [GITHUB_DOWN, "github-down"];
  const at = String(service.clock.now());
  const running = await service.db.transaction(team, (tx) => runningOn(tx, machineId));
  // All at once, each one try of the node's read time: a notice is best-effort, and the scan awaits them.
  await Promise.all(
    running.map(async (task) => {
      const thread = task.threadRef;
      if (!thread || thread.machineId !== machineId) return;
      try {
        await send(service, team, thread, text, requestId(task, [part, at]), { patient: false });
      } catch (error) {
        console.warn(`the GitHub notice not delivered (${task.taskId}): ${failure(error)}`);
      }
    }),
  );
}
