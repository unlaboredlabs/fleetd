// The lead calls about tasks this area answers (the hub's hub/tasks/calls.ts): `task_spawn`, a writer's `helper_start`, `task_cancel`, which is
// `stop_agent`, and the ones that read or wait (./calls/): the lead's `agents` (`task_list`) and a task's own
// `ask_lead`, `brief_read` and `wait_ci`. The leads area's dispatcher has decoded the call, found the caller's project
// and checked its policy; the handler acts on that project alone, in transactions of its own, and answers without
// `op`. `task_message` is the steers' (src/leads/steer.ts).
import { createHash } from "node:crypto";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { sortedJson } from "fleetd/hub/mcp/rpc";
import { ToolError } from "fleetd/shared/errors";
import { failure, type Service } from "../area.ts";
import { TASK_READ_CALLS } from "./calls/index.ts";
import { stop } from "./cancel.ts";
import { startHelper } from "./helpers.ts";
import { ledRoutine } from "./ladder.ts";
import { type SpawnInput, recentSpawn, spawn, spawnedNext } from "./spawn.ts";

export type LeadCall = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

export const LEAD_CALLS: Readonly<Record<string, LeadCall>> = {
  ...TASK_READ_CALLS,
  task_spawn: async (service, team, caller, call) => {
    if ("split" in call && call.split !== undefined && call.split !== null) {
      throw new ToolError("invalid", "Resubmit both parts in one prompt with all paths and leave out split.");
    }
    const { op: _op, ...input } = call;
    const asked = input as unknown as SpawnInput;
    asked.spawnKey = createHash("sha256").update(sortedJson(call)).digest("hex");
    // A lead's job on Sonnet is routine while the bot's switch is on (./ladder.ts): a failed run there moves up.
    const previous = await service.db.transaction(team, async (tx) => {
      const recent = await recentSpawn(tx, service.clock, caller.projectRef, asked);
      if (!recent && (await ledRoutine(tx, caller.projectRef, asked))) asked.routine = true;
      return recent;
    });
    const spawned = previous ?? (await spawn(service, team, caller.projectRef, asked, caller));
    if (spawned.reused) return { task: spawned.task, next: `Identical spawn within five minutes: reused ${spawned.task.taskId}, no new agent started.` };
    // The task is spawned: a read that fails now costs its lead the note, not the answer, which it would spawn again for.
    // A review asked to run on something else runs on the bot's Agents pick all the same: its lead is told.
    const named = asked.kind === "review" && (asked.model !== undefined || asked.reasoning !== undefined || asked.profile !== undefined);
    const next = await spawnedNext(service, team, spawned, named).catch((error: unknown) => {
      console.warn(`tasks: a spawn's note not read (${spawned.task.taskId}): ${failure(error)}`);
      return spawned.note;
    });
    return { task: spawned.task, ...(next !== undefined ? { next } : {}) };
  },
  // A writer's helper, while its bot's cheap helpers are on (./helpers.ts).
  helper_start: async (service, team, caller, call) => await startHelper(service, team, caller, String(call.question)),
  // An ended task whose agent still ran says what its stop ended (./cancel.ts `stop`).
  task_cancel: async (service, team, caller, call) =>
    await stop(service, team, { projectRef: caller.projectRef, by: caller.by }, String(call.taskId), typeof call.reason === "string" ? call.reason : undefined),
};
