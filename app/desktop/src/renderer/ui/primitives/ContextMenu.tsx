import { Check, ChevronRight } from "lucide-react";
import { ContextMenu as C } from "radix-ui";
import {
  cloneElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { copyText } from "../lib/clipboard";
import { cx } from "../lib/cx";
import { toast } from "./Toast";
import s from "./Overlay.module.css";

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

/** The items, built only while the menu is open. */
function Items({ menu }: { menu: () => ReactNode }) {
  return menu();
}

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

interface OpenSession {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly selected: string;
  readonly trigger: HTMLElement;
  readonly returnFocus: HTMLElement | null;
}

let nextSessionId = 1;
const LONG_PRESS_MS = 700;
const longPresses = new WeakMap<EventTarget, { timer: number; x: number; y: number }>();

const cancelLongPressOn = (target: EventTarget): void => {
  const lp = longPresses.get(target);
  if (lp === undefined) return;
  window.clearTimeout(lp.timer);
  longPresses.delete(target);
};

/**
 * Portalled Radix ContextMenu mounted only while a menu is actually open so closed rows keep zero document-level
 * keydown capture listeners, while the trigger's own React element and DOM subtree stay permanently mounted untouched
 * (preserving text selection for "Copy selection", trigger focus, and inner stateful blocks).
 */
function PortalMenu({
  session,
  menu,
  onClose,
}: {
  session: OpenSession;
  menu: () => ReactNode;
  onClose: (id: number) => void;
}) {
  const ghost = useRef<HTMLSpanElement>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });
  const [open, setOpen] = useState(false);
  const openedOnce = useRef(false);
  const dispatched = useRef<number>(0);
  // Where an item sent the focus while the menu was open: its focus trap takes it back, and it closes onto the page.
  const wanted = useRef<HTMLElement | null>(null);

  const restoreFocus = () => {
    // An item that sent the focus somewhere (Reply, to the composer) while the menu held it gets it there;
    // otherwise restore focus to the element that held it before opening (or the trigger itself).
    const to =
      wanted.current !== null && wanted.current.isConnected
        ? wanted.current
        : session.returnFocus !== null && session.returnFocus !== document.body && session.returnFocus.isConnected
          ? session.returnFocus
          : session.trigger;
    if (to.isConnected) to.focus();
  };

  useEffect(() => {
    if (!open) {
      // Unmount only after close has finished, restoring focus if unmounting the portal or ghost left it on body.
      if (openedOnce.current && dispatched.current === session.id) {
        openedOnce.current = false;
        const active = document.activeElement;
        if (active === null || active === document.body || active === ghost.current) restoreFocus();
        onCloseRef.current(session.id);
      }
      return;
    }
    openedOnce.current = true;
    wanted.current = null;
    // The trap pulls the focus back as it leaves (focusout, whose relatedTarget is where it was going), before any
    // focusin there. The first place it was sent is the item's: a dialog the item opened with the focus in a box of
    // it then takes the focus to its first button, having found it back in the menu.
    const onFocusOut = (e: FocusEvent) => {
      const to = e.relatedTarget;
      if (wanted.current === null && to instanceof HTMLElement && to.closest("[role='menu']") === null) wanted.current = to;
    };
    document.addEventListener("focusout", onFocusOut, true);
    return () => document.removeEventListener("focusout", onFocusOut, true);
    // restoreFocus and onCloseRef read only stable refs and the active session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, session.id]);

  // Trigger Radix's context menu at the requested viewport point before paint on the same click or keystroke.
  useLayoutEffect(() => {
    if (dispatched.current === session.id) return;
    dispatched.current = session.id;
    const el = ghost.current;
    if (el !== null) {
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: session.x, clientY: session.y }));
    }
  }, [session.id, session.x, session.y]);

  return createPortal(
    <C.Root open={open} onOpenChange={setOpen}>
      <C.Trigger
        ref={ghost}
        aria-hidden
        tabIndex={-1}
        style={{ position: "fixed", left: 0, top: 0, width: 0, height: 0, pointerEvents: "none" }}
      />
      {/* Gone the moment it closes, as a tooltip is: left to Radix, a closed menu stays until its entrance reports an
          end, which never comes when its start went unseen. */}
      {open ? (
        <C.Portal>
          <C.Content
            className={s.surface}
            collisionPadding={8}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              restoreFocus();
            }}
          >
            {session.selected !== "" ? (
              <>
                <ContextMenuCopy text={session.selected}>Copy selection</ContextMenuCopy>
                <ContextMenuSeparator />
              </>
            ) : null}
            <Items menu={menu} />
          </C.Content>
        </C.Portal>
      ) : null}
    </C.Root>,
    document.body,
  );
}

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
          if (target.isConnected) openAt(target, x, y);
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
        <PortalMenu session={session} menu={menu} onClose={(id) => setSession((cur) => (cur?.id === id ? null : cur))} />
      ) : null}
    </>
  );
}

interface ItemExtras {
  icon?: ReactNode;
  hint?: ReactNode;
  danger?: boolean;
}

export function ContextMenuItem({ icon, hint, danger, className, children, ...rest }: ComponentProps<typeof C.Item> & ItemExtras) {
  return (
    <C.Item className={cx(s.item, danger && s.danger, className)} {...rest}>
      {icon}
      <span className={s.itemLabel} data-text="wrap">
        {children}
      </span>
      {hint ? <span className={s.itemHint}>{hint}</span> : null}
    </C.Item>
  );
}

/** An item that copies `text`; a refused copy says so. */
export function ContextMenuCopy({ text, ...rest }: Omit<ComponentProps<typeof ContextMenuItem>, "onSelect"> & { text: string }) {
  return (
    <ContextMenuItem
      {...rest}
      onSelect={() => {
        void copyText(text).then((ok) => {
          if (!ok) toast({ title: "Couldn’t copy", tone: "warning", key: "context-copy" });
        });
      }}
    />
  );
}

/** Items of which one is the choice now (ContextMenuRadioItem), ticked. */
export function ContextMenuRadioGroup(props: ComponentProps<typeof C.RadioGroup>) {
  return <C.RadioGroup {...props} />;
}

export function ContextMenuRadioItem({ className, children, ...rest }: ComponentProps<typeof C.RadioItem>) {
  return (
    <C.RadioItem className={cx(s.item, className)} {...rest}>
      <span className={s.itemLabel} data-text="wrap">
        {children}
      </span>
      <span className={s.indicator}>
        <C.ItemIndicator>
          <Check />
        </C.ItemIndicator>
      </span>
    </C.RadioItem>
  );
}

/** An item that opens more items beside it (the sidebar's Move to section). */
export function ContextMenuSub({ label, icon, children }: { label: ReactNode; icon?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <C.Sub open={open} onOpenChange={setOpen}>
      <C.SubTrigger className={s.item}>
        {icon}
        <span className={s.itemLabel} data-text="wrap">
          {label}
        </span>
        <ChevronRight className={s.subChevron} aria-hidden />
      </C.SubTrigger>
      {/* Gone the moment it closes, as the menu is. */}
      {open ? (
        <C.Portal>
          <C.SubContent className={s.surface} sideOffset={4} collisionPadding={8}>
            {children}
          </C.SubContent>
        </C.Portal>
      ) : null}
    </C.Sub>
  );
}

export function ContextMenuSeparator() {
  return <C.Separator className={s.separator} />;
}
