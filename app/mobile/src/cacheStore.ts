// The hub's cache (cache.ts) on disk: one small JSON file in the app's caches, read once as the session starts and
// written a moment after what it keeps changes, at once when the app goes behind. A file that can't be read starts
// from nothing; Disconnect deletes it. Beside it, the pictures' previews the chats show, one small file each, so a
// chat opened again shows its pictures without reading them from the hub; iOS may clear them when space runs short.
// And the avatar's bar button picture as last drawn (ui/MeImage.tsx), so the app starts with it rather than drawing it
// again on the main thread as the first screen comes up.
import { Directory, File, Paths } from "expo-file-system";
import { waitingIn, withoutHubs } from "./cache";
import type { AttachmentGetOutput } from "./desktop";
import type { CacheStore, PreviewRef, PreviewStore } from "./session";

const file = (): File => new File(Paths.cache, "hub.json");

/** What the file holds, once read or written: each save starts from it (session.ts). Undefined: not read yet. */
let held: unknown;
export const diskCache: CacheStore = {
  load: () => {
    if (held !== undefined) return held;
    try {
      const f = file();
      return (held = f.exists ? (JSON.parse(f.textSync()) as unknown) : null);
    } catch {
      return null;
    }
  },
  save: (cached) => {
    held = cached;
    void file()
      .write(JSON.stringify(cached))
      .catch(() => undefined);
  },
};

const meFile = (): File => new File(Paths.cache, "me.json");

/** The avatar's picture as last drawn, by what it was drawn from (`key`). */
export interface MeImageDrawn {
  readonly key: string;
  readonly uri: string;
}

export const diskMeImage = {
  load: (): MeImageDrawn | undefined => {
    try {
      const f = meFile();
      if (!f.exists) return undefined;
      const kept = JSON.parse(f.textSync()) as Partial<MeImageDrawn> | null;
      return typeof kept?.key === "string" && typeof kept.uri === "string" ? { key: kept.key, uri: kept.uri } : undefined;
    } catch {
      return undefined;
    }
  },
  save: (drawn: MeImageDrawn): void => {
    void meFile()
      .write(JSON.stringify(drawn))
      .catch(() => undefined);
  },
};

const previews = (): Directory => new Directory(Paths.cache, "previews");
let previewsDirReady = false;
const ensurePreviewsDir = (): Directory => {
  const d = previews();
  if (!previewsDirReady) {
    d.create({ intermediates: true, idempotent: true });
    previewsDirReady = true;
  }
  return d;
};

/** A hub's address as a short file-safe name: attachment ids are each hub's own. */
const hubName = (hub: string): string => {
  let h = 5381;
  for (let i = 0; i < hub.length; i++) h = ((h * 33) ^ hub.charCodeAt(i)) >>> 0;
  return h.toString(36);
};

const safeId = (hub: string, attachmentId: string): string => `${hubName(hub)}-${attachmentId.replace(/[^A-Za-z0-9]/gu, "")}`;
const extOf = (mime: string): string => (mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "jpg");

const legacyPreviewFile = (hub: string, attachmentId: string): File => new File(previews(), `${safeId(hub, attachmentId)}.json`);
const metaFile = (hub: string, attachmentId: string): File => new File(previews(), `${safeId(hub, attachmentId)}.meta.json`);
const imageFile = (hub: string, attachmentId: string, ext: string): File => new File(previews(), `${safeId(hub, attachmentId)}.${ext}`);

interface StoredPreviewMeta {
  readonly mime: string;
  readonly name: string;
  readonly preview?: boolean | undefined;
  readonly ext: string;
}

export const diskPreviews: PreviewStore = {
  load: (hub, attachmentId) => {
    try {
      const f = legacyPreviewFile(hub, attachmentId);
      return f.exists ? (JSON.parse(f.textSync()) as AttachmentGetOutput) : null;
    } catch {
      return null;
    }
  },
  save: (hub, attachmentId, preview) => {
    try {
      ensurePreviewsDir();
      void legacyPreviewFile(hub, attachmentId)
        .write(JSON.stringify(preview))
        .catch(() => undefined);
    } catch {
      // Not kept: it is read from the hub next time.
    }
  },
  loadUri: (hub, attachmentId): PreviewRef | null => {
    try {
      const m = metaFile(hub, attachmentId);
      if (m.exists) {
        const meta = JSON.parse(m.textSync()) as Partial<StoredPreviewMeta>;
        if (typeof meta.mime === "string" && typeof meta.name === "string" && typeof meta.ext === "string") {
          const img = imageFile(hub, attachmentId, meta.ext);
          if (img.exists) return { attachmentId, uri: img.uri, mime: meta.mime, name: meta.name, ...(meta.preview === true ? { preview: true } : {}) };
        }
      }
      // Migrate a legacy .json preview into a binary file once so Image renders via file:// with zero base64 in JS heap.
      const legacy = legacyPreviewFile(hub, attachmentId);
      if (legacy.exists) {
        const parsed = JSON.parse(legacy.textSync()) as AttachmentGetOutput;
        const saved = diskPreviews.saveUri?.(hub, attachmentId, parsed) ?? null;
        try {
          legacy.delete();
        } catch {
          // Best-effort cleanup.
        }
        return saved;
      }
      return null;
    } catch {
      return null;
    }
  },
  saveUri: (hub, attachmentId, preview): PreviewRef | null => {
    try {
      ensurePreviewsDir();
      const ext = extOf(preview.mime);
      const img = imageFile(hub, attachmentId, ext);
      img.writeSync(preview.dataB64, { encoding: "base64" });
      const meta: StoredPreviewMeta = { mime: preview.mime, name: preview.name, ext, ...(preview.preview === true ? { preview: true } : {}) };
      void metaFile(hub, attachmentId)
        .write(JSON.stringify(meta))
        .catch(() => undefined);
      return { attachmentId, uri: img.uri, mime: preview.mime, name: preview.name, ...(preview.preview === true ? { preview: true } : {}) };
    } catch {
      return null;
    }
  },
};

/** Deletes `hubs`' picture previews, and only theirs: the hub still shown keeps its own (fleetd cloud's sign-out). */
export const forgetPreviews = (hubs: readonly string[]): void => {
  if (hubs.length === 0) return;
  try {
    const d = previews();
    if (!d.exists) return;
    const prefixes = hubs.map((h) => `${hubName(h)}-`);
    for (const entry of d.list()) if (entry instanceof File && prefixes.some((p) => entry.name.startsWith(p))) entry.delete();
  } catch {
    // Left for iOS to clear when space runs short.
  }
};

/** Deletes all of it; `waiting`: but the messages waiting to go, each its writer's alone (someone else signed in). */
export const forgetCache = (waiting = false): void => {
  previewsDirReady = false;
  const kept = waiting ? waitingIn(diskCache.load()) : undefined;
  held = kept ?? null;
  try {
    for (const f of [file(), meFile()]) if (f.exists) f.delete();
    const d = previews();
    if (d.exists) d.delete();
    if (kept !== undefined) file().writeSync(JSON.stringify(kept));
  } catch {
    // Nothing kept, or nothing to keep it from.
  }
};

/** Disconnected from `gone`, or signed out of them: nothing of theirs stays; the `left` workspaces keep their own. */
export const forgetHubs = (gone: readonly string[], left: number): void => {
  if (left === 0) return forgetCache();
  forgetPreviews(gone);
  diskCache.save(withoutHubs(diskCache.load(), gone));
};
