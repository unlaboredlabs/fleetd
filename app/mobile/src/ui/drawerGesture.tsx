// UI-thread gesture coordination between the swipe-aside drawer and inner controls (composer, horizontally scrolled
// tables). Kept free of native gesture/reanimated imports so Composer and Markdown stay lightweight and testable in Node.
import { createContext, useContext, type ComponentType, type ReactNode } from "react";

export interface DrawerActions {
  readonly open: () => void;
  readonly close: () => void;
  readonly isOpen: () => boolean;
  /** Subscribes to logical open-state changes without causing React re-renders of the chat thread. */
  readonly subscribeOpen: (listener: (open: boolean) => void) => () => void;
  /** Guard wrapper rendered by DrawerLayout to claim horizontal drags inside inner controls. */
  readonly Block: ComponentType<{ active: boolean; children: ReactNode }>;
}

/** Stable actions: consumers never re-render when the drawer opens or closes. */
export const DrawerActionsContext = createContext<DrawerActions | null>(null);

/** Narrow open-state context: only screens that pause mark-as-read while the drawer is open subscribe. */
export const DrawerOpenContext = createContext<boolean>(false);

export const useDrawerActions = (): DrawerActions | null => useContext(DrawerActionsContext);
export const useDrawerOpen = (): boolean => useContext(DrawerOpenContext);

/**
 * Prevents the swipe-aside drawer from taking over a touch that started inside `children` while `active` is true.
 * Delegates to DrawerLayout's UI-thread Manual gesture guard so taps, scrolling, typing, and native text selection are
 * never delayed or stolen.
 */
export function DrawerBlock({ active, children }: { active: boolean; children: ReactNode }) {
  const actions = useContext(DrawerActionsContext);
  if (actions === null) return <>{children}</>;
  const Guard = actions.Block;
  return <Guard active={active}>{children}</Guard>;
}
