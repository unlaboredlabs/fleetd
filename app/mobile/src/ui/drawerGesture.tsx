// UI-thread gesture coordination between the swipe-aside drawer and inner controls (composer, horizontally scrolled
// tables). Kept free of native gesture/reanimated imports so Composer and Markdown stay lightweight and testable in Node.
import { createContext, useContext, type ComponentType, type ReactNode } from "react";

export interface DrawerActions {
  readonly open: () => void;
  readonly close: () => void;
  readonly isOpen: () => boolean;
  /** True while the drawer sheet is away from rest (dragging, open, or animating shut). */
  readonly isActive: () => boolean;
  /** Subscribes to logical open-state changes without causing React re-renders of the chat thread. */
  readonly subscribeOpen: (listener: (open: boolean, leaving: boolean) => void) => () => void;
  /** Subscribes to active-motion state changes without causing React re-renders of the chat thread. */
  readonly subscribeActive: (listener: (active: boolean) => void) => () => void;
  /** Guard wrapper rendered by DrawerLayout to claim horizontal drags inside inner controls. */
  readonly Block: ComponentType<{ active: boolean; nativeScroll?: boolean; children: ReactNode }>;
}

/** Stable actions: consumers never re-render when the drawer opens or closes. */
export const DrawerActionsContext = createContext<DrawerActions | null>(null);

/** Narrow open-state context: true while the drawer is logically open. */
export const DrawerOpenContext = createContext<boolean>(false);

/** True whenever the narrow drawer sheet is away from rest (dragging, open, or animating shut). */
export const DrawerActiveContext = createContext<boolean>(false);

/** Quiet list background tone when rendered behind the sliding chat sheet; undefined for full-width and side-by-side lists. */
export const DrawerListGroundContext = createContext<string | undefined>(undefined);

export const useDrawerActions = (): DrawerActions | null => useContext(DrawerActionsContext);
export const useDrawerOpen = (): boolean => useContext(DrawerOpenContext);
export const useDrawerActive = (): boolean => useContext(DrawerActiveContext);
export const useDrawerListGround = (): string | undefined => useContext(DrawerListGroundContext);

/**
 * Prevents the swipe-aside drawer from taking over a touch that started inside `children` while `active` is true.
 * Delegates to DrawerLayout's UI-thread Manual gesture guard so taps, scrolling, typing, and native text selection are
 * never delayed or stolen.
 */
export function DrawerBlock({ active, nativeScroll = false, children }: { active: boolean; nativeScroll?: boolean; children: ReactNode }) {
  const actions = useContext(DrawerActionsContext);
  if (actions === null) return <>{children}</>;
  const Guard = actions.Block;
  return <Guard active={active} nativeScroll={nativeScroll}>{children}</Guard>;
}
