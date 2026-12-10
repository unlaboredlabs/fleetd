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

/**
 * Opens the menu from the keyboard as a right-click near the element's top left would. Chromium may also send its
 * own contextmenu for the key; that opens the same menu again, in place.
 */
const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
  if (e.defaultPrevented || !opensMenu(e) || fromField(e)) return;
  e.preventDefault();
  const { x, y } = menuPoint(e.currentTarget);
  e.currentTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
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
  onContextMenu?: (e: ReactMouseEvent<HTMLElement>) => void;
  onContextMenuCapture?: (e: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
};

type ArmState = false | true | { readonly x: number; readonly y: number };

export function ContextMenu({ children, menu, disabled }: ContextMenuProps) {
  const trigger = useRef<HTMLElement>(null);
  const [armed, setArmed] = useState<ArmState>(false);
  const [selected, setSelected] = useState("");
  const [open, setOpen] = useState(false);
  const openedOnce = useRef(false);
  const dispatched = useRef<object | null>(null);
  // Where an item sent the focus while the menu was open: its focus trap takes it back, and it closes onto the page.
  const wanted = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) {
      // Disarm after close finishes (after onSelect and onCloseAutoFocus) so closed menus keep zero document listeners.
      if (armed !== false && openedOnce.current && (typeof armed !== "object" || dispatched.current === armed)) {
        openedOnce.current = false;
        dispatched.current = null;
        setArmed(false);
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
  }, [open, armed]);
  // Once Radix's ContextMenu mounts in response to a right-click or Shift+F10, replay the open point immediately
  // before paint so the menu opens on the exact same click/keystroke with zero delay.
  useLayoutEffect(() => {
    if (typeof armed !== "object" || dispatched.current === armed) return;
    dispatched.current = armed;
    const el = trigger.current;
    if (el !== null) {
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: armed.x, clientY: armed.y }));
    }
  }, [armed]);
  // The last press or right-click began inside an inner element's menu. A right-click there never reaches this one,
  // but a touch's long press opens every menu it is inside, so this one stays shut.
  const inner = useRef(false);
  const began = (e: SyntheticEvent) => {
    inner.current = forInner(e);
  };
  // While closed and never right-clicked, avoid mounting Radix's Menu root (which attaches a document-level keydown
  // capture listener per mounted instance and fires pointer addEventListener calls on every single keystroke).
  if (armed === false) {
    const child = children as ReactElement<ChildProps>;
    const orig = child.props;
    return cloneElement(child, {
      "data-context-menu": "",
      ...(disabled ? { "data-disabled": "" } : {}),
      onContextMenuCapture: (e: ReactMouseEvent<HTMLElement>) => {
        orig.onContextMenuCapture?.(e);
        if (!disabled) onContextMenuCapture(e);
      },
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        orig.onPointerDown?.(e);
        if (disabled) return;
        // Touch long-press relies on Radix's timer, so arm on non-mouse touch down only.
        if (e.pointerType !== "mouse" && !forInner(e)) setArmed(true);
      },
      onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
        orig.onContextMenu?.(e);
        if (disabled || e.defaultPrevented || fromField(e) || forInner(e)) return;
        e.preventDefault();
        setArmed({ x: e.clientX, y: e.clientY });
      },
      onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
        orig.onKeyDown?.(e);
        if (disabled || e.defaultPrevented || !opensMenu(e) || fromField(e)) return;
        e.preventDefault();
        setArmed(menuPoint(e.currentTarget));
      },
    });
  }
  return (
    <C.Root
      open={open}
      onOpenChange={(next) => {
        if (next && inner.current) return;
        if (next) setSelected(selectionIn(trigger.current));
        setOpen(next);
      }}
    >
      <C.Trigger
        ref={trigger}
        asChild
        disabled={disabled ?? false}
        data-context-menu=""
        onPointerDown={began}
        onContextMenu={began}
        onKeyDown={onKeyDown}
        onContextMenuCapture={onContextMenuCapture}
      >
        {children}
      </C.Trigger>
      {/* Gone the moment it closes, as a tooltip is: left to Radix, a closed menu stays until its entrance reports an
          end, which never comes when its start went unseen. */}
      {open ? (
        <C.Portal>
          <C.Content
            className={s.surface}
            collisionPadding={8}
            onCloseAutoFocus={(e) => {
              // An item that sent the focus somewhere (Reply, to the composer) while the menu held it gets it there.
              const to = wanted.current;
              if (to === null || !to.isConnected) return;
              e.preventDefault();
              to.focus();
            }}
          >
            {selected !== "" ? (
              <>
                <ContextMenuCopy text={selected}>Copy selection</ContextMenuCopy>
                <ContextMenuSeparator />
              </>
            ) : null}
            <Items menu={menu} />
          </C.Content>
        </C.Portal>
      ) : null}
    </C.Root>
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
