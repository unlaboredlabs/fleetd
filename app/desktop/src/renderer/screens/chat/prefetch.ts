// A chat's latest page, read as its sidebar row is pointed at (and rested on for a moment, so a pointer passing over
// the list reads nothing) or pressed: by the click, the page is on its way or already here. One read per chat and
// connection, as opening it reads (chat-layer.ts's prefetch); a chat read already reads nothing.
import { useEffect, useMemo, useRef } from "react";
import { useDataLayer } from "../../src/data/react";
import type { ProjectKey } from "../../src/data/store";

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
        timer.current = setTimeout(() => layer.chat.prefetch(key), PREFETCH_REST_MS);
      },
      onPointerLeave: cancel,
      onPointerDown: () => {
        cancel();
        layer.chat.prefetch(key);
      },
    });
  }, [layer]);
}
