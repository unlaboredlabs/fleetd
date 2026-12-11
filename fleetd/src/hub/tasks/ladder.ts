// The routine ladder, behind a bot's cheap-helpers switch (`project_set` cheapHelpers, off by default): a routine job
// (a rebase or conflict fix the train hands a fresh writer, a re-review of a PR whose rebase only conflicted, a job a
// lead names Sonnet for: a rebase, PR text) starts on Sonnet. Its run failing there restarts it once, fresh, on the bot's
// Agents pick. It is one rule in the spawn's model pick (`spawnProfile`) and one in a dead run's end (`died`).
import type { Database } from "bun:sqlite";
import type { AiModel, ProjectRef } from "../../shared/contracts.ts";
import { defaultEffortOf, pinned, shortName } from "../../shared/ai_models.ts";
import { cheapHelpersOn } from "../project_lead/store.ts";
import { profileFor } from "../projects/picks.ts";

/** The ladder's first step. */
export const LADDER_MODEL = "claude-sonnet-5-5";

/**
 * Why the ladder can't start a job on Sonnet in a workspace offering `models` (`offered`): switched off in Settings ›
 * AI (the catalog's default), gone from the endpoint's list, or refused by Claude; else undefined. Turning a bot's
 * switch on is refused with it, so nobody turns on a ladder that would never run.
 */
export function ladderOff(models: readonly AiModel[]): string | undefined {
  const sonnet = models.find((m) => m.id === LADDER_MODEL && m.fast !== true);
  if (sonnet === undefined) return `${shortName(LADDER_MODEL)} is switched off in this workspace: switch it on in Settings › AI first, as cheap helpers start routine jobs on it`;
  if (sonnet.refused !== undefined) return `Claude refused ${sonnet.name}: ${sonnet.refused}`;
  return undefined;
}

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
