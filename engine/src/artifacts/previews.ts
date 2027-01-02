// A picture's preview (attachment_get's maxSide), made once and kept: what a chat bubble shows, at the side the app
// asks for (the desktop's 720, the phone's 1024). Shrinking reads the whole file from the store and decodes it,
// a few at a time per instance (the hub's TURNS): done again at every view, a chat of several pictures would show its
// last one late.
//
// So a picture's chat previews (UPLOAD_SIDES) are made as soon as it is stored, after its put has answered
// (`prepare`), and any other kept side on its first view; each is kept in the store beside the file,
// `previews/<sha256>/<side>` (its bytes are the file's and the side's alone, so it never changes), with no one
// waiting on the write. A view while one is being made waits for it rather than making its own. Each later view reads that small object, and the instance keeps the newest ones in memory (MEMORY_BYTES), so a
// picture shown again is its row's check and nothing else. A file that is its own best preview (already that small,
// or not smaller shrunk: the hub's `shrink`) is remembered as such in memory only, so its decode isn't tried again.
// A preview goes with its file (`dropFile`), one still being written too (`keep`), and counts toward no team's storage;
// so only the sides the apps ask for are kept in the store (KEPT_SIDES), at most three small objects a file, and any
// other side a caller asks for is shrunk for its answer and held in memory alone.
import type { AttachmentMime, KnownAttachmentMime } from "fleetd/contracts";
import { shrink, TURNS } from "fleetd/hub/intake/preview";
import type { Service } from "../area.ts";
import { forCaller } from "../seeing.ts";
import { type ObjectPath, type Objects, objects, putThen } from "./objects.ts";

/** The previews an instance keeps in memory, by their bytes: a few thousand of a chat's pictures. */
export const MEMORY_BYTES = 48 * 1024 * 1024;

/**
 * The sides kept in the store: fleetd's PREVIEW_SIDE (desktop 720, phone 1024) and the desktop's file view (twice
 * the desktop's). attachment_get takes any side from 64 to 4096; only the apps' own sides are kept, so a file has at
 * most three small previews.
 */
export const KEPT_SIDES: ReadonlySet<number> = new Set([720, 1024, 1440]);

/** The sides made as soon as a picture is stored: the chat's, on the desktop and the phone (PREVIEW_SIDE). */
const UPLOAD_SIDES = [720, 1024] as const;

export type Preview = { bytes: Uint8Array; mime: KnownAttachmentMime };

const previewsOf = (sha256: string): ObjectPath => ["previews", sha256];
export const previewPath = (sha256: string, side: number): ObjectPath => ["previews", sha256, String(side)];

/** A file's object and its previews: gone with it, by their rows, as `drop` does. */
export async function dropFile(store: Objects, path: ObjectPath, sha256: string): Promise<void> {
  await store.drop(path);
  await store.dropUnder(previewsOf(sha256));
}

/** The newest previews by team, file and side, oldest dropped first past MEMORY_BYTES; null: the file is its own. */
const kept = new Map<string, Preview | null>();
let keptBytes = 0;
/** Previews being made, so a chat asking for one picture twice at once makes it once. */
const making = new Map<string, Promise<Preview | undefined>>();

function remember(key: string, value: Preview | null): void {
  const old = kept.get(key);
  if (old) keptBytes -= old.bytes.length;
  kept.delete(key);
  kept.set(key, value);
  if (value) keptBytes += value.bytes.length;
  for (const [k, v] of kept) {
    if (keptBytes <= MEMORY_BYTES) break;
    kept.delete(k);
    if (v) keptBytes -= v.bytes.length;
  }
}

const isPng = (b: Uint8Array) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

/**
 * The preview of the file `sha256` (of type `mime`, stored at `path`) at `side`: undefined when the file itself is the
 * better answer. `whole` reads the file, for the one view that makes the preview.
 */
export async function preview(service: Service, team: string, file: { sha256: string; mime: AttachmentMime }, side: number, whole: () => Promise<Uint8Array>): Promise<Preview | undefined> {
  const key = `${team}/${file.sha256}/${side}`;
  const held = kept.get(key);
  if (held !== undefined) {
    remember(key, held);
    return held ?? undefined;
  }
  const already = making.get(key);
  if (already) return already;
  const made = (async () => {
    const stays = KEPT_SIDES.has(side);
    const stored = stays ? await objects(service, team).get(previewPath(file.sha256, side)) : undefined;
    if (stored) {
      const got: Preview = { bytes: stored, mime: isPng(stored) ? "image/png" : "image/jpeg" };
      remember(key, got);
      return got;
    }
    const shrunk = await TURNS.run(async () => shrink(await whole(), file.mime, side));
    remember(key, shrunk ?? null);
    if (shrunk && stays) void keep(service, team, file.sha256, side, shrunk);
    return shrunk;
  })();
  making.set(key, made);
  try {
    return await made;
  } finally {
    making.delete(key);
  }
}

/** The file went while its preview was being written: the preview goes too (`putThen` deletes what it wrote). */
class FileGone extends Error {}

/**
 * Writes a preview to the store once the answer is on its way; a failed write only logs. Its row goes in only while an
 * attachment still holds the file, read under a lock a delete of that row waits for (and that waits for one under
 * way): a delete that came first leaves no row to keep it, and one after finds the preview's row and drops it with the
 * file (`dropFile`). Previews count toward no team's storage (./objects.ts), so none is refused for room.
 * Only what the asker sees: the file is one the asker just read.
 */
export function keep(service: Service, team: string, sha256: string, side: number, p: Preview): Promise<void> {
  return forCaller(() =>
    putThen(service, team, [{ path: previewPath(sha256, side), data: p.bytes, type: p.mime, same: true }], async (tx) => {
      const [held] = await tx`select 1 from attachments where sha256 = ${sha256} limit 1 for share`;
      if (!held) throw new FileGone();
    }).catch((error) => {
      if (error instanceof FileGone) return;
      console.warn(`attachments: a preview wasn't kept: ${error instanceof Error ? error.message : String(error)}`);
    }),
  );
}

/**
 * Makes a picture's chat previews (UPLOAD_SIDES) once it is stored, off the put's answer, so its first view is a kept
 * preview like any later one. `whole` reads the file, once for both; one at a time, the desktop's first, so a person's
 * other pictures being shown wait behind at most one. A failure only logs: the first view makes what is missing.
 */
export function prepare(service: Service, team: string, file: { sha256: string; mime: AttachmentMime }, whole: () => Promise<Uint8Array>): Promise<void> {
  let read: Promise<Uint8Array> | undefined;
  const once = () => (read ??= whole());
  return forCaller(async () => {
    try {
      for (const side of UPLOAD_SIDES) await preview(service, team, file, side, once);
    } catch (error) {
      console.warn(`attachments: a picture's previews weren't made at upload: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
