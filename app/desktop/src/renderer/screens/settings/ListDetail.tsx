// A list's item as its own page, in place of the list's, never unfolded above or below the list (one rule across
// Settings). The page with the list sits in a DetailHost; the list opens an item with ListDetail, from wherever it is in
// the page. While the item shows, the host hides the page, still mounted, so going back finds the list as it was left:
// its search, its filter, where it was scrolled, and the row that opened the item focused again. The item's page has
// the window's head (PageHead's `back`): a back arrow, its title, and what acts on the whole item at the title's end.
// Settings' lists of things open their items this way (the vault's items, the workspace's connections, a bot's memory
// topics, an automation's runs); a short list of plain settings rows stays as it is. A search result or a link that
// lands on the page closes its item first: what it reveals waits for the page to show (reveal.ts, RevealHeld); so does
// the page's own row in the sidebar, or the page as a search result (reveal.ts, openItem).
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { HeadSlot, PageFrame, PageHead } from "./parts";
import { openItem, RevealHeld, useWanted } from "./reveal";
import s from "./settings.module.css";

/** The item a list opened: its page's title, what acts on it at the title's end, and the page. */
export interface Detail {
  readonly title: string;
  /** Its mark, before the title (a service's logo). */
  readonly icon?: ReactNode;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
  /** Its `data-screen`, for the tests and the QA screens. */
  readonly screen?: string;
}

interface Host {
  /** Where an item's page goes. */
  readonly slot: HTMLElement | null;
  /** The window's head, where the item's head goes in the sheet. */
  readonly head: HTMLElement | null;
  /** An item opens (`close` puts it away again) or closes. */
  readonly show: (open: boolean, close?: () => void) => void;
}

const DetailContext = createContext<Host | null>(null);

/** Puts each of the page's scrolls back where it was. */
function restore(scrolls: ReadonlyMap<HTMLElement, number>) {
  for (const [el, top] of scrolls) if (el.isConnected) el.scrollTop = top;
}

/** A page whose lists open their items in its place. */
export function DetailHost({ children }: { children: ReactNode }) {
  const head = useContext(HeadSlot);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const page = useRef<HTMLDivElement>(null);
  // Where the page's scrolls were while it showed, read as they scroll: hidden, they forget.
  const scrolled = useRef(new Map<HTMLElement, number>());
  const opener = useRef<HTMLElement | null>(null);
  const shown = useRef(false);
  useLayoutEffect(() => {
    const el = page.current;
    if (el === null) return;
    const onScroll = (e: Event) => {
      if (!shown.current && e.target instanceof HTMLElement) scrolled.current.set(e.target, e.target.scrollTop);
    };
    el.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => el.removeEventListener("scroll", onScroll, { capture: true });
  }, []);
  const show = useCallback((on: boolean, closer?: () => void) => {
    openItem.close = on ? closer : undefined;
    if (on && !shown.current) {
      // The row that opened it, before the page hides and the browser lets its focus go.
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement && page.current?.contains(active) ? active : null;
    }
    shown.current = on;
    setOpen(on);
  }, []);
  useLayoutEffect(() => {
    if (open) return;
    restore(scrolled.current);
    if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    opener.current = null;
  }, [open]);
  // A search result or a link wants something revealed while an item shows: back to the page first, where it waits.
  const want = useWanted();
  useEffect(() => {
    if (want !== null) openItem.close?.();
  }, [want]);
  const host = useMemo(() => ({ slot, head, show }), [slot, head, show]);
  return (
    <>
      <div ref={page} className={s.detailPage} hidden={open}>
        {/* The hidden page's head stays with it rather than in the window's head, where the item's goes. */}
        <HeadSlot.Provider value={open ? null : head}>
          <RevealHeld.Provider value={open}>
            <DetailContext.Provider value={host}>{children}</DetailContext.Provider>
          </RevealHeld.Provider>
        </HeadSlot.Provider>
      </div>
      <div className={`${s.scroll} ${s.detailScroll}`} hidden={!open}>
        <div ref={setSlot} className={s.column} />
      </div>
    </>
  );
}

/**
 * The item a list opened (`detail`), else null: its page in place of the page with the list. `back` names that page
 * for the arrow ("Vault": Back to Vault); `onBack` closes the item. An item that opens items of its own goes back one
 * at a time: its `onClose` closes them all, for what leads to the page itself. Outside a DetailHost the item shows
 * where it is.
 */
export function ListDetail({ back, detail, onBack, onClose = onBack }: { back: string; detail: Detail | null; onBack: () => void; onClose?: () => void }) {
  const host = useContext(DetailContext);
  const open = detail !== null;
  // The latest way to the page, for the host to close the item with.
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });
  useLayoutEffect(() => {
    if (!open || host === null) return;
    host.show(true, () => close.current());
    return () => host.show(false);
  }, [open, host]);
  if (detail === null) return null;
  const page = (
    <PageFrame.Provider value={null}>
      <HeadSlot.Provider value={host?.head ?? null}>
        <div className={s.detail} data-screen={detail.screen}>
          <PageHead title={detail.title} icon={detail.icon} back={{ to: back, onClick: onBack }} aside={detail.aside} />
          {detail.children}
        </div>
      </HeadSlot.Provider>
    </PageFrame.Provider>
  );
  if (host === null) return page;
  return host.slot === null ? null : createPortal(page, host.slot);
}
