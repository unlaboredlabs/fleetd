// The routine ladder, behind a bot's cheap-helpers switch (`project_set` cheapHelpers, off by default): a routine job
// (a rebase or conflict fix the train hands a fresh writer, a re-review of a PR whose rebase only conflicted, a job a
// lead names Sonnet for: a rebase, PR text) starts on Sonnet. Its run failing there restarts it once, fresh, on Opus
// (cheap_rules `CLIMB_MODEL`). It is one rule in the spawn's model pick (`spawnProfile`) and one in a dead run's end (`died`).
import type { Database } from "bun:sqlite";
import type { AiModel, ProjectRef } from "../../shared/contracts.ts";
import { defaultEffortOf, pinned } from "../../shared/ai_models.ts";
import { cheapHelpersOn } from "../project_lead/store.ts";
import { profileFor } from "../projects/picks.ts";
import { LADDER_MODEL, ladderOff } from "./cheap_rules.ts";

/** Whether a lead's spawn is routine: a job other than a review it names Sonnet for while the bot's switch is on. */
export const ledRoutine = (db: Database, r: ProjectRef, ask: { kind?: string; model?: string }): boolean =>
  ask.kind !== "review" && ask.model === LADDER_MODEL && cheapHelpersOn(db, r);

/**
 * The profile a routine spawn of `r` starts on: Sonnet while the bot's switch is on and the workspace offers it; else
 * undefined, and it runs on the pick as any spawn (Sonnet switched off since the switch went on: logged).
 */
export function routineProfile(db: Database, r: ProjectRef, models: readonly AiModel[], at: string): string | undefined {
  if (!cheapHelpersOn(db, r)) return undefined;
  const off = ladderOff(models);
  if (off !== undefined) {
    console.warn(`tasks: ${r.projectId}'s routine job runs on its Agents pick: ${off}`);
    return undefined;
  }
  return profileFor(db, pinned({ model: LADDER_MODEL, reasoning: defaultEffortOf(LADDER_MODEL) }), at);
}
