import {
  cloneElement,
  Suspense,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { preloadable, preloadWhenIdle, type Preloadable } from "../lib/idle";
import type * as Panel from "./ContextMenuPanel";

/*
 * A right-click menu on one element, drawn as the dropdown menus are. It opens from the keyboard too: Shift+F10 or
 * the Menu key on the element or anything focused inside it. With text selected inside it, Copy selection comes
 * first, copying only what is selected inside it. A text field inside it keeps the native edit menu (main's
 * editMenu.ts), and an inner element's own menu (a link in a message) opens instead of its container's, never with it.
 */

const FIELD = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
const TRIGGER = "[data-context-menu]:not([data-disabled])";

/** The event came from a text field inside the trigger, not the trigger itself. */
const fromField = (e: SyntheticEvent): boolean => e.target !== e.currentTarget && e.target instanceof Element && e.target.closest(FIELD) !== null;

/** The event began inside an inner element's own menu, which opens instead. */
const forInner = (e: SyntheticEvent): boolean => e.target instanceof Element && e.target.closest(TRIGGER) !== e.currentTarget;

/** The text selected within `el`, or "" when none of it is: a selection reaching past `el` is cut at its edges. */
const selectionIn = (el: Element | null): string => {
  const sel = window.getSelection();
  if (el === null || sel === null || sel.isCollapsed) return "";
  const parts: string[] = [];
  let cut = false;
  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    if (!range.intersectsNode(el)) continue;
    const inside = document.createRange();
    inside.selectNodeContents(el);
    if (range.compareBoundaryPoints(Range.START_TO_START, inside) > 0) inside.setStart(range.startContainer, range.startOffset);
    else cut ||= range.compareBoundaryPoints(Range.START_TO_START, inside) < 0;
    if (range.compareBoundaryPoints(Range.END_TO_END, inside) < 0) inside.setEnd(range.endContainer, range.endOffset);
    else cut ||= range.compareBoundaryPoints(Range.END_TO_END, inside) > 0;
    parts.push(inside.toString());
  }
  // All of it inside: the selection's own text, which keeps the line breaks between blocks that a range's drops.
  return cut ? parts.join("\n").trim() : parts.length > 0 ? sel.toString() : "";
};

const opensMenu = (e: KeyboardEvent): boolean => e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");

const menuPoint = (target: HTMLElement): { readonly x: number; readonly y: number } => {
  // A trigger with no box of its own (display: contents) opens at its first element's.
  const box = target.getClientRects().length === 0 ? (target.firstElementChild ?? target) : target;
  const r = box.getBoundingClientRect();
  return { x: r.left + 8, y: r.top + Math.min(r.height, 24) };
};

/** A text field's right-click never reaches the trigger, so Chromium's own edit menu shows. */
const onContextMenuCapture = (e: SyntheticEvent) => {
  if (fromField(e)) e.stopPropagation();
};

export interface ContextMenuProps {
  /** The element the menu is on: one element that takes a ref and spreads its props (a row, a link, a button). */
  children: ReactElement;
  /** Its items: ContextMenuItem, ContextMenuCopy, ContextMenuSub and ContextMenuSeparator. */
  menu: () => ReactNode;
  disabled?: boolean;
}

type ChildProps = Record<string, unknown> & {
  onPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove?: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp?: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel?: (e: ReactPointerEvent<HTMLElement>) => void;
  onContextMenu?: (e: ReactMouseEvent<HTMLElement>) => void;
  onContextMenuCapture?: (e: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
};

export interface OpenSession {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly selected: string;
  readonly trigger: HTMLElement;
  readonly returnFocus: HTMLElement | null;
}

let nextSessionId = 1;
/** As long as a phone's own hold. */
const LONG_PRESS_MS = 500;
const longPresses = new WeakMap<EventTarget, { timer: number; x: number; y: number }>();

const cancelLongPressOn = (target: EventTarget): void => {
  const lp = longPresses.get(target);
  if (lp === undefined) return;
  window.clearTimeout(lp.timer);
  longPresses.delete(target);
};

/** The menu's own parts, Radix's: they draw only inside an open menu, which loads them first (ContextMenuPanel.tsx). */
const panel = () => import("./ContextMenuPanel");
export const ContextMenuItem: Preloadable<ComponentProps<typeof Panel.ContextMenuItem>> = preloadable(() => panel().then((m) => m.ContextMenuItem));
export const ContextMenuCopy: Preloadable<ComponentProps<typeof Panel.ContextMenuCopy>> = preloadable(() => panel().then((m) => m.ContextMenuCopy));
/** Items of which one is the choice now (ContextMenuRadioItem), ticked. */
export const ContextMenuRadioGroup: Preloadable<ComponentProps<typeof Panel.ContextMenuRadioGroup>> = preloadable(() => panel().then((m) => m.ContextMenuRadioGroup));
export const ContextMenuRadioItem: Preloadable<ComponentProps<typeof Panel.ContextMenuRadioItem>> = preloadable(() => panel().then((m) => m.ContextMenuRadioItem));
/** An item that opens more items beside it (the sidebar's Move to section). */
export const ContextMenuSub: Preloadable<ComponentProps<typeof Panel.ContextMenuSub>> = preloadable(() => panel().then((m) => m.ContextMenuSub));
export const ContextMenuSeparator: Preloadable<ComponentProps<typeof Panel.ContextMenuSeparator>> = preloadable(() => panel().then((m) => m.ContextMenuSeparator));
const PortalMenu = preloadable(() =>
  Promise.all([ContextMenuItem, ContextMenuCopy, ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuSub, ContextMenuSeparator].map((p) => p.preload()))
    .then(panel)
    .then((m) => m.PortalMenu),
);
preloadWhenIdle(PortalMenu);
/** Loads the menu and its items now (a test that opens one at once). */
export const preloadContextMenu = (): Promise<void> => PortalMenu.preload().then(() => undefined);

export function ContextMenu({ children, menu, disabled }: ContextMenuProps) {
  const [session, setSession] = useState<OpenSession | null>(null);
  if (disabled && session !== null) setSession(null);

  const openAt = (el: HTMLElement, x: number, y: number) => {
    cancelLongPressOn(el);
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const selected = selectionIn(el);
    setSession({ id: nextSessionId++, x, y, selected, trigger: el, returnFocus });
  };

  const child = children as ReactElement<ChildProps>;
  const orig = child.props;
  const triggerEl = cloneElement(child, {
    "data-context-menu": "",
    ...(disabled ? { "data-disabled": "" } : {}),
    onContextMenuCapture: (e: ReactMouseEvent<HTMLElement>) => {
      orig.onContextMenuCapture?.(e);
      if (!disabled) onContextMenuCapture(e);
    },
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      orig.onPointerDown?.(e);
      if (disabled || e.pointerType === "mouse" || fromField(e) || forInner(e)) return;
      const target = e.currentTarget;
      cancelLongPressOn(target);
      const x = e.clientX;
      const y = e.clientY;
      longPresses.set(target, {
        x,
        y,
        timer: window.setTimeout(() => {
          longPresses.delete(target);
          if (!target.isConnected) return;
          // The finger lifting is the end of the hold, not a press on what it held; one the system takes away never lifts.
          const over = new AbortController();
          const lifted = (end: TouchEvent) => {
            if (end.type === "touchend") end.preventDefault();
            over.abort();
          };
          for (const type of ["touchend", "touchcancel"] as const) document.addEventListener(type, lifted, { capture: true, passive: false, signal: over.signal });
          openAt(target, x, y);
        }, LONG_PRESS_MS),
      });
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      orig.onPointerMove?.(e);
      const lp = longPresses.get(e.currentTarget);
      if (lp !== undefined && (Math.abs(e.clientX - lp.x) > 10 || Math.abs(e.clientY - lp.y) > 10)) cancelLongPressOn(e.currentTarget);
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      orig.onPointerUp?.(e);
      cancelLongPressOn(e.currentTarget);
    },
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => {
      orig.onPointerCancel?.(e);
      cancelLongPressOn(e.currentTarget);
    },
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      orig.onContextMenu?.(e);
      if (disabled || e.defaultPrevented || fromField(e) || forInner(e)) return;
      e.preventDefault();
      openAt(e.currentTarget, e.clientX, e.clientY);
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      orig.onKeyDown?.(e);
      if (disabled || e.defaultPrevented || !opensMenu(e) || fromField(e) || forInner(e)) return;
      e.preventDefault();
      const pt = menuPoint(e.currentTarget);
      openAt(e.currentTarget, pt.x, pt.y);
    },
  });

  return (
    <>
      {triggerEl}
      {!disabled && session !== null ? (
        <Suspense fallback={null}>
          <PortalMenu session={session} menu={menu} onClose={(id) => setSession((cur) => (cur?.id === id ? null : cur))} />
        </Suspense>
      ) : null}
    </>
  );
}
