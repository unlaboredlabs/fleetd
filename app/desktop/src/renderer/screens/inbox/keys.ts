// The inbox by keyboard, while something of it is open: ↑ and ↓ go through the list, Enter in an empty box goes to the
// answers and ← → between them, Escape puts it all away, ⌘Z takes the last answer back. Typing goes to the box from
// anywhere. With words in the box the keys are the box's own.
import { useEffect } from "react";
import type { Inbox } from "./inbox";

const boxNow = (): HTMLTextAreaElement | null => document.querySelector("[data-composer] textarea");
/** A dialog, a menu or a suggestion list over the page has the keys. */
const covered = (): boolean => document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') !== null;
const isField = (el: Element | null): boolean => el instanceof HTMLElement && (el.matches("input, textarea, select") || el.isContentEditable);

/** After an answer the box has the cursor again, for the next one. */
export const focusBox = (): void => boxNow()?.focus({ preventScroll: true });

export function useKeys(inbox: Inbox, open: boolean): void {
  useEffect(() => {
    if (open) focusBox();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || covered()) return;
      const on = e.target instanceof Element ? e.target : null;
      const box = boxNow();
      const inBox = on !== null && on === box;
      if (!inBox && isField(on)) return;
      const take = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      const empty = box === null || box.value === "";
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        if ((open || inBox) && empty && inbox.undoLast()) take();
        return;
      }
      if (!open || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        take();
        inbox.close();
        return;
      }
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && inbox.running && (!inBox || empty)) {
        take();
        inbox.step(e.key === "ArrowUp" ? -1 : 1);
        focusBox();
        return;
      }
      const answers = on?.closest("[data-answers]");
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && answers) {
        const all = [...answers.querySelectorAll<HTMLElement>("button:not(:disabled)")];
        const to = all[all.findIndex((b) => b === on) + (e.key === "ArrowLeft" ? -1 : 1)];
        take();
        to?.focus();
        return;
      }
      if (e.key === "Enter" && e.repeat && answers) return take();
      if (e.key === "Enter" && inBox && empty && !e.shiftKey) {
        const first = (document.querySelector("[data-own]") ?? document.querySelector("[data-item-card] [data-answers]"))?.querySelector<HTMLElement>("button:not(:disabled)") ?? null;
        if (first === null) return;
        take();
        if (!e.repeat) first.focus();
        return;
      }
      if (!inBox && e.key.length === 1 && e.key !== " ") box?.focus({ preventScroll: true });
    };
    const onInput = (e: Event) => {
      if (open && e.target === boxNow()) inbox.stay();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("input", onInput, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("input", onInput, true);
    };
  }, [inbox, open]);
}
