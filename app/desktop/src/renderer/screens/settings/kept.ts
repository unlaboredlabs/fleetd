// What you typed in Settings and haven't saved, kept while the window is open: leaving its page, or opening another one,
// never loses it, and it is there again on the way back. One store per workspace; a reload waits for it (src/held.ts).
import { useCallback, useMemo, useState } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { mergeLines } from "../../../shared/mergeLines";
import { useDataLayer } from "../../src/data/react";
import { selectProjects } from "../../src/data/selectors";
import { holdOnReload } from "../../src/held";
import type { Draft } from "./editor";

type Kept = Readonly<Record<string, unknown>>;
type Store = StoreApi<Kept>;

/** `all` with `to` under `key`, or nothing there when it is null; itself when that changes nothing. */
function put(all: Kept, key: string, to: unknown): Kept {
  if ((all[key] ?? null) === to) return all;
  const { [key]: _was, ...rest } = all;
  return to === null ? rest : { ...rest, [key]: to };
}

/** The bot a key is over ("memory/<machine>/<project>/MEMORY.md"). Your own memory's and workspace-wide keys have a part
 *  less ("memory/user/MEMORY.md"): their "user" and "hub" may be a machine's name too. */
const BOT = /^[^/]+\/([^/]+)\/([^/]+)\/[^/]+$/u;

const stores = new WeakMap<object, Store>();

function useKeptStore(): Store {
  const layer = useDataLayer();
  let store = stores.get(layer);
  if (store === undefined) {
    const made: Store = createStore(() => ({}));
    stores.set(layer, made);
    // Not for what is over a bot that was removed: there is nothing left to save it to, nor a page to drop it on.
    holdOnReload(() => {
      const bots = selectProjects(layer.store.getState());
      return Object.keys(made.getState()).some((key) => {
        const [, machineId, projectId] = BOT.exec(key) ?? [];
        return bots === undefined || projectId === undefined || bots.some((b) => b.machineId === machineId && b.projectId === projectId);
      });
    });
    store = made;
  }
  return store;
}

/** What is kept under `key`, null for nothing, and how to change it (from what it is then) or drop it (null). */
export function useKept<T>(key: string): [T | null, (next: (now: T | null) => T | null) => void] {
  const store = useKeptStore();
  const value = useStore(store, (all) => (all[key] ?? null) as T | null);
  const set = useCallback(
    (next: (now: T | null) => T | null) =>
      store.setState((all) => put(all, key, next((all[key] ?? null) as T | null)), true),
    [store, key],
  );
  return [value, set];
}

/** What is kept under any key, read and changed as it is then, for a page that edits one of many (a prompt). */
export function useKeptAll<T>(): { get: (key: string) => T | null; set: (key: string, to: T | null) => void } {
  const store = useKeptStore();
  return useMemo(
    () => ({
      get: (key) => (store.getState()[key] ?? null) as T | null,
      set: (key, to) => store.setState((all) => put(all, key, to), true),
    }),
    [store],
  );
}

/** Whether anything is kept under a key that starts with `prefix`. */
export function useUnsaved(): (prefix: string) => boolean {
  const all = useStore(useKeptStore());
  return (prefix) => Object.keys(all).some((key) => key.startsWith(prefix));
}

/** Every key something is kept under. */
export const useKeptKeys = (): ReadonlyArray<string> => Object.keys(useStore(useKeptStore()));

/** What a list's row says while its page holds what you haven't saved. */
export const NOT_SAVED = { word: "not saved", tone: "warning" } as const;

/** A field over `saved`, the hub's text: what you typed, kept under `key` until it is saved or dropped. */
export function useKeptText(key: string, saved: string) {
  const [kept, setKept] = useKept<Draft>(key);
  // What was just written, shown until the hub's text is read again.
  const [wrote, setWrote] = useState<{ text: string; over: string } | null>(null);
  const base = wrote?.over === saved ? wrote.text : saved;
  const draft: Draft = kept ?? { from: base, text: base };
  return {
    draft,
    dirty: kept !== null,
    type: (text: string) => setKept((k) => ((k?.from ?? base) === text ? null : { from: k?.from ?? base, text })),
    discard: () => setKept(() => null),
    /** `text` is saved: anything typed since stays, over it. */
    settle: (text: string) => {
      setWrote({ text, over: saved });
      setKept((k) => (k === null || k.text === text ? null : { from: text, text: k.text }));
    },
    /** The hub's text is `now`, changed since `draft` was opened: what you typed stays, with those changes in it. Answers
     *  whether anything is left to save. */
    join: (now: string): boolean => {
      setWrote({ text: now, over: saved });
      setKept((k) => {
        const text = k === null ? now : mergeLines(k.from, k.text, now);
        return text === now ? null : { from: now, text };
      });
      return kept !== null && mergeLines(kept.from, kept.text, now) !== now;
    },
  };
}
