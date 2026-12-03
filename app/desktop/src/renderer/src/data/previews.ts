// Chat pictures' previews (attachment_get with maxSide, `preview: true`), kept on this computer so a chat shows its
// pictures at once, after a restart too. The one exception to the disk cache's rule of no file contents (cache.ts):
// only a preview, never a file itself, and only what this person saw. A preview of one file at one side never changes,
// so a kept one is never read again. Kept in IndexedDB (the desktop app's profile, or the browser's for the web app),
// each under the hub and the person it was read as, at most PREVIEWS_MAX_BYTES: past that, the least recently shown
// go first. Forget or another hub paired (queries.ts) and sign-out on the web (web/cache.ts) clear every one.
import type { AttachmentGetOutput } from "../../../shared/contracts";

/** How much the kept previews may take: about a thousand screenshots' worth. */
export const PREVIEWS_MAX_BYTES = 50 * 1024 * 1024;
/** Past the cap, the oldest go until this much is left, so the next few keep nothing out. */
const EVICT_TO = 0.8;

export interface KeptPreview {
  readonly key: string;
  readonly output: AttachmentGetOutput;
  /** Its dataB64's length, what it takes. */
  readonly size: number;
  /** When it was last shown (epoch ms). */
  readonly used: number;
}

/** Where previews are kept: IndexedDB in the app, a map in tests. */
export interface PreviewDisk {
  get(key: string): Promise<KeptPreview | undefined>;
  put(row: KeptPreview): Promise<void>;
  /** Every row's key, size and last use. */
  list(): Promise<ReadonlyArray<Pick<KeptPreview, "key" | "size" | "used">>>;
  remove(keys: readonly string[]): Promise<void>;
  clear(): Promise<void>;
}

export interface Previews {
  read(key: string): Promise<AttachmentGetOutput | undefined>;
  keep(key: string, output: AttachmentGetOutput): Promise<void>;
  clear(): Promise<void>;
}

/** Previews on `disk`; every failure of it reads as nothing kept, never as the picture failing. */
export const createPreviews = (disk: PreviewDisk, max = PREVIEWS_MAX_BYTES, now: () => number = Date.now): Previews => {
  /** What the rows take, once listed. */
  let total: number | undefined;
  const evict = async () => {
    const rows = [...(await disk.list())].sort((a, b) => a.used - b.used);
    let left = rows.reduce((n, r) => n + r.size, 0);
    const gone: string[] = [];
    for (const r of rows) {
      if (left <= max * EVICT_TO) break;
      gone.push(r.key);
      left -= r.size;
    }
    if (gone.length > 0) await disk.remove(gone);
    total = left;
  };
  return {
    read: async (key) => {
      try {
        const row = await disk.get(key);
        if (row === undefined) return undefined;
        void disk.put({ ...row, used: now() }).catch(() => undefined);
        return row.output;
      } catch {
        return undefined;
      }
    },
    keep: async (key, output) => {
      if (output.preview !== true) return;
      const size = output.dataB64.length;
      if (size > max * (1 - EVICT_TO)) return;
      try {
        total ??= (await disk.list()).reduce((n, r) => n + r.size, 0);
        await disk.put({ key, output, size, used: now() });
        total += size;
        if (total > max) await evict();
      } catch {
        total = undefined;
      }
    },
    clear: async () => {
      total = 0;
      await disk.clear().catch(() => undefined);
    },
  };
};

const DB = "fleetd-previews";
/** The runtime's IndexedDB: none in some test environments, and in a browser that keeps none. */
const runtimeIdb = (): IDBFactory | undefined => (globalThis as { indexedDB?: IDBFactory }).indexedDB;
const STORE = "previews";

const done = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB failed"));
  });

const finished = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB aborted"));
  });

/** IndexedDB's previews, or undefined where there is none. */
export const indexedDbDisk = (idb: IDBFactory | undefined = runtimeIdb()): PreviewDisk | undefined => {
  if (idb === undefined) return undefined;
  let opening: Promise<IDBDatabase> | undefined;
  const db = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "key" });
      req.onsuccess = () => {
        const opened = req.result;
        // Another window deleting the database (a sign-out there) closes this one: open it again next time.
        opened.onversionchange = () => {
          opened.close();
          opening = undefined;
        };
        resolve(opened);
      };
      req.onerror = () => {
        opening = undefined;
        reject(req.error ?? new Error("IndexedDB failed"));
      };
    }));
  const store = async (mode: IDBTransactionMode) => (await db()).transaction(STORE, mode);
  return {
    get: async (key) => (await done((await store("readonly")).objectStore(STORE).get(key))) as KeptPreview | undefined,
    put: async (row) => {
      const tx = await store("readwrite");
      tx.objectStore(STORE).put(row);
      await finished(tx);
    },
    list: async () => {
      const tx = await store("readonly");
      const out: Pick<KeptPreview, "key" | "size" | "used">[] = [];
      await new Promise<void>((resolve, reject) => {
        const req = tx.objectStore(STORE).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor === null) return resolve();
          const { key, size, used } = cursor.value as KeptPreview;
          out.push({ key, size, used });
          cursor.continue();
        };
        req.onerror = () => reject(req.error ?? new Error("IndexedDB failed"));
      });
      return out;
    },
    remove: async (keys) => {
      const tx = await store("readwrite");
      for (const key of keys) tx.objectStore(STORE).delete(key);
      await finished(tx);
    },
    clear: async () => {
      const tx = await store("readwrite");
      tx.objectStore(STORE).clear();
      await finished(tx);
    },
  };
};

const noDisk: Previews = { read: () => Promise.resolve(undefined), keep: () => Promise.resolve(), clear: () => Promise.resolve() };

let shared: Previews | undefined;
/** This window's previews: one store for every hub's layer. */
export const previews = (): Previews => {
  if (shared !== undefined) return shared;
  const disk = indexedDbDisk();
  shared = disk === undefined ? noDisk : createPreviews(disk);
  return shared;
};

/**
 * Every kept preview gone, in every window of this browser or app: the web app's sign-out, which may reload the page
 * at once, so the database itself is deleted (the browser finishes that after the page goes).
 */
export const clearPreviews = (idb: IDBFactory | undefined = runtimeIdb()): void => {
  if (idb === undefined) return;
  try {
    idb.deleteDatabase(DB);
  } catch {
    // A browser that keeps no IndexedDB kept no previews.
  }
};

/** A preview's key: the hub and person it was read as, then the file and the side. */
export const previewKey = (scope: string, projectKey: string, attachmentId: string, side: number): string =>
  `${scope}\n${projectKey}\n${attachmentId}\n${String(side)}`;
