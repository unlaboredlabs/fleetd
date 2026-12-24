// The right-click menu itself, Radix's, and its items (ContextMenu.tsx): a chunk of its own, loaded once the chat has
// shown or a menu first opens, since the first chat draws none open.
import { Check, ChevronRight } from "lucide-react";
import { ContextMenu as C } from "radix-ui";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { copyText } from "../lib/clipboard";
import { cx } from "../lib/cx";
import { onPhone } from "../lib/touch";
import type { OpenSession } from "./ContextMenu";
import { toast } from "./Toast";
import s from "./Overlay.module.css";

/**
 * Where across the window a menu opens. It goes to one side of the press, and held in the middle of a phone neither
 * side has the room: from the near quarter one has.
 */
export const sideX = (x: number, width = window.innerWidth, phone = onPhone()): number =>
  !phone ? x : x < width / 2 ? Math.min(x, width / 4) : Math.max(x, (width * 3) / 4);

/** The items, built only while the menu is open. */
function Items({ menu }: { menu: () => ReactNode }) {
  return menu();
}

/**
 * Portalled Radix ContextMenu mounted only while a menu is actually open so closed rows keep zero document-level
 * keydown capture listeners, while the trigger's own React element and DOM subtree stay permanently mounted untouched
 * (preserving text selection for "Copy selection", trigger focus, and inner stateful blocks).
 */
export function PortalMenu({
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
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: sideX(session.x), clientY: session.y }));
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
