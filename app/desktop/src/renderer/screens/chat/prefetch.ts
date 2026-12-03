// Reading chats ahead of their opening, so a chat's first frame already holds its messages rather than a blank stage
// a read long. The sidebar's top chats are read once the app has shown its first chat (useWarmChats); any other, as
// its row is pointed at (and rested on for a moment, so a pointer passing over the list reads nothing) or pressed: by
// the click, the page is on its way or already here. One read per chat and connection, as opening it reads
// (chat-layer.ts's prefetch); a chat read already reads nothing.
import { useEffect, useMemo, useRef } from "react";
import { refOf } from "../../src/data/chat-layer";
import type { DataLayer } from "../../src/data/queries";
import { useData, useDataLayer } from "../../src/data/react";
import type { ProjectKey } from "../../src/data/store";
import { afterShown } from "../../ui";

/** sessions/hub.ts's FEATURE, by name: importing it drew the screens' code into the first load. */
const SCREENS = "browser_sessions";

/**
 * Reads `key`'s chat ahead, and its screens (browser_sessions), whose cards stand among its messages: read only as it
 * opens, a card came in a read later and pushed the messages around it.
 */
export function readAhead(layer: DataLayer, key: ProjectKey): void {
  layer.chat.prefetch(key);
  const s = layer.store.getState();
  if (!s.fresh || s.hub.phase !== "live" || !s.features.includes(SCREENS)) return;
  const { machineId, projectId } = refOf(key);
  layer.queryClient.query(layer.toolQuery("browser_sessions", { projectRef: { machineId, projectId } })).catch(() => undefined);
}

/** How long the pointer rests on a row before its chat is read: a pointer on its way past reads nothing. */
export const PREFETCH_REST_MS = 80;

export interface PrefetchHandlers {
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
  readonly onPointerDown: () => void;
}

/** The handlers that read `key`'s chat ahead of its opening, for its row's button. */
export function useChatPrefetch(): (key: ProjectKey) => PrefetchHandlers {
  const layer = useDataLayer();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useMemo(() => {
    const cancel = () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    };
    return (key: ProjectKey) => ({
      onPointerEnter: () => {
        cancel();
        timer.current = setTimeout(() => readAhead(layer, key), PREFETCH_REST_MS);
      },
      onPointerLeave: cancel,
      onPointerDown: () => {
        cancel();
        readAhead(layer, key);
      },
    });
  }, [layer]);
}

/**
 * How many of the sidebar's chats, from its top, are read ahead once the first chat has shown: about a sidebar's
 * screenful, each one read of its latest page per connection (a chat read already reads nothing).
 */
export const WARM_CHATS = 12;

/**
 * Reads the latest page of the first WARM_CHATS of `keys` (the sidebar's order), one per idle moment, once the app
 * has shown what it opened on and the hub is live; again for a chat that comes up into them.
 */
export function useWarmChats(keys: readonly ProjectKey[]): void {
  const layer = useDataLayer();
  const live = useData((d) => d.fresh && d.hub.phase === "live");
  const top = keys.slice(0, WARM_CHATS).join("\n");
  useEffect(() => {
    if (!live || top === "") return;
    const todo = top.split("\n");
    let stopped = false;
    const next = () => {
      const key = todo.shift();
      if (stopped || key === undefined) return;
      readAhead(layer, key);
      afterShown(next);
    };
    afterShown(next);
    return () => {
      stopped = true;
    };
  }, [layer, live, top]);
}
