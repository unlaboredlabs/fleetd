// Where a bot's folder copies are kept, and what every writer of them does: a lead on the team's own machine
// (./folders.ts) and one on fleetd's computers write theirs under the same bot, each in a `hosted_copies` row of its
// own.
import type { ProjectRef } from "fleetd/contracts";
import { failure, type Service, type Tx } from "../area.ts";
import { objects } from "../artifacts/objects.ts";
import { repos } from "../projects/store.ts";

/** The copies kept: the newest, and the one before should the newest not read. */
export const KEEP = 2;

/** What a lead hears that starts with nothing of its bot's folder, once the computer it was on is gone. */
export const NO_FOLDER =
  "fleetd has no saved copy of the bot's folder: its files are only on the computer it was on before, and you start in an empty folder. Tell the person so before you work on anything that needs them.";

/** Where a bot's folder copies are, in its team's objects. */
export const botAt = (projectId: string) => ["hosted", "b", projectId] as const;

export async function folderPaths(tx: Tx, bot: ProjectRef) {
  return [bot.projectId, ...(await repos.of(tx, bot)).map((repo) => repo.checkout.projectId)].map((id) => botAt(id).join("/"));
}

// packedMs dates the start of an upload. Its generation becomes readable only when the upload commits.
export function folderHeads(tx: Tx, paths: string[]) {
  return tx`(select coalesce(jsonb_object_agg(at, copies #>> '{0,gen}'), '{}'::jsonb) from hosted_copies where at = any(${tx.array(paths, "text")}))`;
}

/** When a copy was packed, from its gen. */
const begun = (gen: string) => Number.parseInt(gen.split("-")[0] ?? "", 36);

/** Every copy's pieces the row doesn't name go: one dropped past KEEP, one cut off halfway. One packed after the
 * newest (another copy under way) stays. A failure is logged only, as `who`'s. */
export async function sweep(service: Service, team: string, at: readonly string[], copies: { gen: string; packedMs: number }[], who = "hosted"): Promise<void> {
  const named = new Set(copies.map((c) => c.gen));
  const newest = copies[0]?.packedMs ?? 0;
  const store = objects(service, team);
  try {
    const gone = new Set<string>();
    for await (const item of store.list([...at, "f"])) {
      const gen = item.path[at.length + 1];
      if (gen !== undefined && !named.has(gen) && !(begun(gen) > newest)) gone.add(gen);
    }
    for (const gen of gone) await store.deleteUnder([...at, "f", gen]);
  } catch (error) {
    console.warn(`${who}: ${team}: older folder copies under ${at.join("/")} weren't removed: ${failure(error)}`);
  }
}
