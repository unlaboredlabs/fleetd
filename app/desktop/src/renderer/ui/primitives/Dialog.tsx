import { Suspense, useState, type ReactNode, type RefObject } from "react";
import { preloadable, preloadWhenIdle } from "../lib/idle";

export interface DialogProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The element that opens it, if the dialog owns its trigger. */
  trigger?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** Buttons, right-aligned; the primary action last. */
  footer?: ReactNode;
  /** `sheet` slides in from the right edge and fills the height (Add project, details). */
  kind?: "dialog" | "sheet";
  /** Wider than a plain dialog: `medium` for a row of tiles, true for a page's worth. */
  wide?: boolean | "medium";
  /** Element to focus when the dialog opens instead of the first tabbable control (Close). */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

const DialogPanel = preloadable(() => import("./DialogPanel").then((m) => m.DialogPanel));
preloadWhenIdle(DialogPanel);
/** Loads Radix's dialog now (a test that opens one at once). */
export const preloadDialog = (): Promise<void> => DialogPanel.preload().then(() => undefined);

/**
 * A modal dialog or side sheet: title, optional description, a scrolling body, a footer. Esc and the X close it. Radix's
 * dialog comes from its first opening on (it draws nothing while closed), so a closing one still plays its exit.
 */
export function Dialog(props: DialogProps) {
  const [opened, setOpened] = useState(props.open === true || props.trigger !== undefined);
  if (props.open === true && !opened) setOpened(true);
  return opened ? (
    <Suspense fallback={null}>
      <DialogPanel {...props} />
    </Suspense>
  ) : null;
}

/** A dialog that slides in from the right edge. */
export function Sheet(props: Omit<DialogProps, "kind" | "wide">) {
  return <Dialog {...props} kind="sheet" />;
}
