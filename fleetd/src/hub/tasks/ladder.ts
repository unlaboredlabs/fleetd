// The routine ladder, behind a bot's cheap-helpers switch (`project_set` cheapHelpers, off by default): a routine job
// (a rebase or conflict fix the train hands a fresh writer, a re-review of a PR whose rebase only conflicted, a job a
// lead marks routine: a rebase, PR text) starts on Sonnet. Its run failing there restarts it once, fresh, on the bot's
// Agents pick. It is one rule in the spawn's model pick (`spawnProfile`) and one in a dead run's end (`died`).
import type { Database } from "bun:sqlite";
import type { ProjectRef } from "../../shared/contracts.ts";
import { defaultEffortOf, pinned, type ServedModels, unservedReason } from "../../shared/ai_models.ts";
import { cheapHelpersOn } from "../project_lead/store.ts";
import { profileFor } from "../projects/picks.ts";

/** The ladder's first step. */
export const LADDER_MODEL = "claude-sonnet-5-5";

/**
 * The profile a routine spawn of `r` starts on: Sonnet while the bot's switch is on and the workspace's endpoint
 * serves it; else undefined, and it runs on the pick as any spawn.
 */
export function routineProfile(db: Database, r: ProjectRef, served: ServedModels | undefined, at: string): string | undefined {
  if (!cheapHelpersOn(db, r) || unservedReason(LADDER_MODEL, served) !== undefined) return undefined;
  return profileFor(db, pinned({ model: LADDER_MODEL, reasoning: defaultEffortOf(LADDER_MODEL) }), at);
}
