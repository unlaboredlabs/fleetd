/**
 * Lightweight shared scroll activity tracker for VirtualList instances so heavy deferred work (Shiki code/diff
 * highlighting) can wait until scrolling settles without importing VirtualList or TanStack Virtual.
 */
let scrollingLists = 0;
const idleListeners = new Set<() => void>();

export const setListScrolling = (was: boolean, now: boolean): boolean => {
  if (was === now) return now;
  if (now) scrollingLists++;
  else {
    scrollingLists = Math.max(0, scrollingLists - 1);
    if (scrollingLists === 0 && idleListeners.size > 0) {
      const fns = [...idleListeners];
      idleListeners.clear();
      for (const fn of fns) fn();
    }
  }
  return now;
};

export const isListScrolling = (): boolean => scrollingLists > 0;

export const onScrollIdle = (fn: () => void): (() => void) => {
  if (scrollingLists === 0) {
    fn();
    return () => {};
  }
  idleListeners.add(fn);
  return () => {
    idleListeners.delete(fn);
  };
};
