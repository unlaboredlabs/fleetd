import { Suspense, useState, useSyncExternalStore, type ReactNode } from "react";
import { preloadable, preloadWhenIdle } from "../lib/idle";

export type ToastTone = "neutral" | "success" | "warning" | "danger";

export interface ToastInput {
  title: ReactNode;
  description?: ReactNode;
  tone?: ToastTone;
  /** One action, by verb ("Undo", "Open"). */
  action?: { label: string; onClick: () => void };
  /** Milliseconds; 0 keeps it until dismissed. Default 5 s, 8 s with an action. */
  duration?: number;
  /** A toast with the same key replaces the one on screen instead of stacking. */
  key?: string;
  /** Its time stops (the pointer or focus on it, the window in the background) and goes on, for a caller timing alongside. */
  onPause?: () => void;
  onResume?: () => void;
}

interface ToastItem extends ToastInput {
  id: string;
  open: boolean;
}

let items: ReadonlyArray<ToastItem> = [];
const listeners = new Set<() => void>();
let seq = 0;

function emit(next: ReadonlyArray<ToastItem>) {
  items = next;
  for (const l of listeners) l();
}

/** Shows a toast; returns a function that dismisses it. Callable from anywhere (stores, IPC handlers). */
export function toast(input: ToastInput): () => void {
  const id = input.key ?? `t${++seq}`;
  const item: ToastItem = { ...input, id, open: true };
  const at = items.findIndex((t) => t.id === id);
  emit(at >= 0 ? items.map((t, i) => (i === at ? item : t)) : [...items.slice(-3), item]);
  return () => dismiss(id);
}

export function dismiss(id: string) {
  emit(items.map((t) => (t.id === id ? { ...t, open: false } : t)));
  // Drop it after the exit animation (which is 0 ms under reduced motion; the delay is harmless then).
  window.setTimeout(() => emit(items.filter((t) => t.id !== id || t.open)), 200);
}

export function useToasts() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => items,
  );
}

/** The toasts and their viewport (Radix's), loaded with the first toast or once the chat has shown: the first chat draws none. */
const ToastList = preloadable(() => import("./ToastList").then((m) => m.ToastList));
preloadWhenIdle(ToastList);
/** Loads the toasts' part now (a test that shows one at once). */
export const preloadToasts = (): Promise<void> => ToastList.preload().then(() => undefined);

/**
 * Mounted once by <UiProvider>: the toasts beside the app, from the first one on. Their place is there from the start,
 * marked to stay over modals (ui/lib/under.ts): a modal opened before the first toast holds the app around it, not the
 * whole page, so a toast shown while it is open isn't trapped under its scrim.
 */
export function Toaster({ children }: { children: ReactNode }) {
  const any = useToasts().length > 0;
  const [on, setOn] = useState(any);
  if (any && !on) setOn(true);
  return (
    <>
      {children}
      <div data-over-modal="" style={{ display: "contents" }}>
        {on ? (
          <Suspense fallback={null}>
            <ToastList />
          </Suspense>
        ) : null}
      </div>
    </>
  );
}
