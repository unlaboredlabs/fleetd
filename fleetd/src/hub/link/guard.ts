// The disk guard. A machine short of disk where its worktrees live (below the
// node's `minFreeBytes`) takes no new agents until it is back clear of the floor by a margin. Agents already running
// keep going. Load and memory never hold new agents back (D336). The node reports the figures with its heartbeat.
import type { NodeLoad } from "../../shared/node_link.ts";

/** A paused machine resumes only 10% clear of the floor, so a reading at the edge doesn't flap. */
const MARGIN = 0.1;

/** Why new agents wait on the machine ("14 GB free"), or undefined. `paused`: they already do. */
export function why(load: NodeLoad, paused: boolean): string | undefined {
  for (const disk of [load.disk, load.disk?.other]) {
    if (!disk) continue;
    const resume = disk.minFreeBytes + Math.ceil(disk.minFreeBytes * MARGIN);
    if (disk.freeBytes >= (paused ? resume : disk.minFreeBytes)) continue;
    if (!disk.volume) return `${(disk.freeBytes / 1e9).toFixed(0)} GB free`;
    const name = disk.volume === "worktrees" ? "worktree volume" : "node home";
    return `${name} has ${Math.floor(disk.freeBytes / 1e8) / 10} GB free (resume at ${Math.ceil(resume / 1e8) / 10} GB)`;
  }
  return undefined;
}

/** The line the project's status, the doctor and a waiting agent show. */
export const pausedText = (why: string, machine: string) => `Paused new agents: ${why} on ${machine}`;
