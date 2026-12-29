// The routine ladder (the hub's tasks/ladder.ts), behind a bot's cheap-helpers switch (`project_set` cheapHelpers, off
// by default): a routine job (a job a lead names Sonnet for: a
// rebase, a conflict fix, PR text) starts on Sonnet. Its run failing there restarts it once, fresh, on Opus, one step
// up. One rule in the spawn's model pick (./spawn.ts) and one in a dead run's end (./follow.ts
// `died`). The models and why they can't run are the hub's own (`fleetd/hub/tasks/cheap_rules`).
import type { AiModel, ProjectRef } from "fleetd/contracts";
import { CLIMB_MODEL, LADDER_MODEL, ladderOff, modelOff } from "fleetd/hub/tasks/cheap_rules";
import { defaultEffortOf, pinned } from "fleetd/shared/ai_models";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { offered, profileFor } from "../projects/picks.ts";
import { profiles } from "../projects/profiles.ts";
import { cheapHelpersOn } from "../projects/store.ts";

/** Whether a lead's spawn is routine: a job other than a review it names Sonnet for while the bot's switch is on. */
export const ledRoutine = async (tx: Tx, r: ProjectRef, ask: { kind?: string; model?: string }): Promise<boolean> =>
  ask.kind !== "review" && ask.model === LADDER_MODEL && (await cheapHelpersOn(tx, r));

/**
 * The profile a routine spawn of `r` starts on: Sonnet while the bot's switch is on and the workspace offers it
 * (`models`, else read now); else undefined, and it runs on the pick as any spawn (Sonnet switched off since: logged).
 */
export async function routineProfile(tx: Tx, clock: Clock, r: ProjectRef, models?: readonly AiModel[]): Promise<string | undefined> {
  if (!(await cheapHelpersOn(tx, r))) return undefined;
  const off = ladderOff(models ?? (await offered(tx)));
  if (off !== undefined) {
    console.warn(`tasks: ${r.projectId}'s routine job runs on its Agents pick: ${off}`);
    return undefined;
  }
  return await profileFor(tx, clock, pinned({ model: LADDER_MODEL, reasoning: defaultEffortOf(LADDER_MODEL) }));
}

/**
 * The ladder's next step for a routine task of `r` on `profile` (the hub's `climbProfile`), while its switch is on and
 * the task runs on Sonnet: Opus, whatever the bot's Agents pick is, so a failed job never stays on Sonnet or moves
 * down to Haiku (bare or routed). Undefined otherwise, or when Opus is switched off (logged).
 */
export async function climbProfile(tx: Tx, clock: Clock, r: ProjectRef, profile: string | undefined): Promise<string | undefined> {
  // Off, a bot's tasks end as they always have, whatever model a lead named.
  if (profile === undefined || !(await cheapHelpersOn(tx, r))) return undefined;
  if ((await profiles.byName(tx, profile))?.model !== LADDER_MODEL) return undefined;
  const off = modelOff(await offered(tx), CLIMB_MODEL, "the ladder moves a failed routine job up to it");
  if (off !== undefined) {
    console.warn(`tasks: ${r.projectId}'s routine job ends failed: ${off}`);
    return undefined;
  }
  return await profileFor(tx, clock, pinned({ model: CLIMB_MODEL, reasoning: defaultEffortOf(CLIMB_MODEL) }));
}
