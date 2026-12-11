// The files this window is opening or saving, by workspace and file: what a card shows while one comes (how much of
// it, and Cancel), kept outside the card so one scrolled away and back still shows it, and a second click never starts
// it again. Main counts the bytes (main/files.ts) and says so at most every tenth of a second.
import { useSyncExternalStore } from "react";
import type { HubId } from "../../../shared/hubs";

export type Transfer = {
  /** The name main knows it by, for its progress and Cancel. */
  readonly id: string;
  readonly what: "open" | "save";
  /** The bytes come, of `total`; a share of 1 when the workspace sends the file in pieces. Undefined until any came. */
  readonly done: number | undefined;
  readonly total: number;
};

const byFile = new Map<string, Transfer>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const keyOf = (hub: HubId, attachmentId: string) => `${hub}\u0000${attachmentId}`;

/** The file's transfer under way in this window, if any. */
export const useTransfer = (hub: HubId, attachmentId: string): Transfer | undefined =>
  useSyncExternalStore(subscribe, () => byFile.get(keyOf(hub, attachmentId)));

/**
 * Runs `run` as the file's transfer, named so its progress reaches the card: undefined, and nothing run, when one is
 * already under way.
 */
export const runTransfer = async <T>(hub: HubId, attachmentId: string, what: Transfer["what"], run: (id: string) => Promise<T>): Promise<T | undefined> => {
  const key = keyOf(hub, attachmentId);
  if (byFile.has(key)) return undefined;
  const id = crypto.randomUUID();
  byFile.set(key, { id, what, done: undefined, total: 0 });
  changed();
  const stop = window.fleetd.files.progress(id, (done, total) => {
    const was = byFile.get(key);
    if (was?.id !== id) return;
    byFile.set(key, { ...was, done, total });
    changed();
  });
  try {
    return await run(id);
  } finally {
    stop();
    if (byFile.get(key)?.id === id) byFile.delete(key);
    changed();
  }
};

/** Stops a transfer: it answers `cancelled`, leaving nothing behind. */
export const cancelTransfer = (transfer: Transfer): Promise<void> => window.fleetd.files.cancel(transfer.id).catch(() => undefined);

/**
 * What a card says of a transfer, against the file's size when the workspace sent it in pieces: "4.1 of 20.3 MB", or
 * a percent when its size isn't known. Undefined before any byte came.
 */
export const transferWords = (t: Transfer, bytes: number | undefined): string | undefined => {
  if (t.done === undefined) return undefined;
  const total = t.total === 1 && bytes !== undefined ? bytes : t.total;
  const done = t.total === 1 ? t.done * (bytes ?? 0) : t.done;
  if (total <= 1) return `${String(Math.round(t.done * 100))}%`;
  return `${sizeOf(done, total)} of ${sizeOf(total, total)} ${total < 1_048_576 ? "KB" : "MB"}`;
};

/** A size in the unit its total is said in: "4.1" of "20.3" MB, "100" of "300" KB. */
const sizeOf = (n: number, total: number): string => (total < 1_048_576 ? String(Math.floor(n / 1024)) : (n / 1_048_576).toFixed(1));

/** The share come, 0 to 1, for the bar. */
export const transferShare = (t: Transfer): number => (t.done === undefined || t.total <= 0 ? 0 : Math.min(1, Math.max(0, t.done / t.total)));
