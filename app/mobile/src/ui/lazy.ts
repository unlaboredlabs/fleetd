// Defers loading a screen or sheet that the first screen doesn't need (FirstRun, ConnectComputer, FoundRow, NotifyAsk,
// Pairing) until it actually mounts. Because every module is already in Metro's bundle, the require() is synchronous
// and the screen draws on the same frame with no blank flash; startBudget.ts excludes lazyMount loaders from start.
import { createElement, type ComponentType } from "react";

export const lazyMount = <P extends object>(load: () => ComponentType<P>): ComponentType<P> => {
  let Loaded: ComponentType<P> | null = null;
  return function LazyMounted(props: P) {
    if (Loaded === null) Loaded = load();
    return createElement(Loaded, props);
  };
};
