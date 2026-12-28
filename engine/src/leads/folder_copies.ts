// Where a bot's folder copies are kept, and what every writer of them does: a lead on the team's own machine
// (./folders.ts) and one on fleetd's computers write theirs under the same bot, each in a `hosted_copies` row of its
// own.
import { createHash, randomBytes } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { failure, type Service, type Tx } from "../area.ts";
import { objects } from "../artifacts/objects.ts";
import { repos } from "../projects/store.ts";
import { open, seal } from "../vault/team_keys.ts";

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

/** The name of a copy packed at `packedMs`. */
export const genOf = (packedMs: number) => `${packedMs.toString(36)}-${randomBytes(4).toString("hex")}`;

/** One answer of a computer that sends an archive in pieces (`folder_copy`, `history_copy`). */
export type Piece = { offset: number; size: number; sha256: string; dataB64: string; more: boolean };

/** Keeps the archive `first` begins as sealed objects under `at`/f/`gen`, asking `next` for each further piece; how many
 * objects. One that comes otherwise than its first piece said throws, and what was kept of it goes. */
export async function takePieces(service: Service, team: string, at: readonly string[], gen: string, first: Piece, next: (offset: number, sha256: string) => Promise<Piece>): Promise<number> {
  const store = objects(service, team);
  const whole = createHash("sha256");
  let offset = 0;
  let parts = 0;
  try {
    for (let piece = first; ; piece = await next(offset, first.sha256)) {
      const chunk = Buffer.from(piece.dataB64, "base64");
      if (piece.offset !== offset || piece.sha256 !== first.sha256 || offset + chunk.length > first.size || (piece.more && chunk.length === 0)) {
        throw new Error(`the copy changed while it was read (at ${offset} of ${first.size} bytes)`);
      }
      if (chunk.length > 0) {
        whole.update(chunk);
        const zipped = await Bun.zstdCompress(chunk);
        await store.put([...at, "f", gen, String(parts)], await service.db.transaction(team, (tx) => seal({ tx, service }, zipped)));
        parts += 1;
        offset += chunk.length;
      }
      if (!piece.more) break;
    }
    if (offset !== first.size || whole.digest("hex") !== first.sha256) throw new Error(`the copy came cut short (${offset} of ${first.size} bytes)`);
    return parts;
  } catch (error) {
    await store.deleteUnder([...at, "f", gen]).catch(() => 0);
    throw error;
  }
}

/** A kept archive's own bytes, a piece after another. Throws if any piece is missing or unreadable. */
export async function* folderPieces(service: Service, team: string, copy: { at: readonly string[]; gen: string; parts: number }): AsyncGenerator<Uint8Array> {
  const store = objects(service, team);
  for (let i = 0; i < copy.parts; i++) {
    const sealed = await store.get([...copy.at, "f", copy.gen, String(i)]);
    const zipped = sealed && (await service.db.transaction(team, (tx) => open({ tx, service }, sealed)));
    if (!zipped) throw new Error(`folder copy piece ${i + 1} of ${copy.parts} is missing or unreadable`);
    yield await Bun.zstdDecompress(zipped);
  }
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
