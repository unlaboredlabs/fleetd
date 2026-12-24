// Radix's dialog and sheet, drawn as Dialog.tsx describes: a chunk of its own, loaded once the chat has shown or the
// first dialog opens, since the first chat draws none.
import { Dialog as D } from "radix-ui";
import { X } from "lucide-react";
import { cx } from "../lib/cx";
import { Button } from "./Button";
import type { DialogProps } from "./Dialog";
import s from "./Overlay.module.css";

/** Radix's dialog, which Dialog.tsx loads once one first opens. */
export function DialogPanel(props: DialogProps) {
  const { kind = "dialog" } = props;
  return (
    <D.Root {...(props.open !== undefined ? { open: props.open } : {})} {...(props.onOpenChange ? { onOpenChange: props.onOpenChange } : {})}>
      {props.trigger ? <D.Trigger asChild>{props.trigger}</D.Trigger> : null}
      <D.Portal>
        <D.Overlay className={s.backdrop} />
        <D.Content
          className={cx(kind === "sheet" ? s.sheet : s.dialog, kind === "dialog" && props.wide === true && s.wide, kind === "dialog" && props.wide === "medium" && s.medium)}
          {...(props.description ? {} : { "aria-describedby": undefined })}
          {...(props.initialFocusRef
            ? {
                onOpenAutoFocus: (event: Event) => {
                  const target = props.initialFocusRef?.current;
                  if (target) {
                    event.preventDefault();
                    target.focus();
                  }
                },
              }
            : {})}
        >
          <div className={s.dialogHead}>
            <div className={s.dialogTitles}>
              <D.Title className={s.dialogTitle} data-text="wrap">
                {props.title}
              </D.Title>
              {props.description ? (
                <D.Description className={s.dialogDescription} data-text="wrap">
                  {props.description}
                </D.Description>
              ) : null}
            </div>
            <D.Close asChild>
              <Button variant="quiet" iconOnly aria-label="Close" className={s.dialogClose}>
                <X />
              </Button>
            </D.Close>
          </div>
          {props.children ? <div className={s.dialogBody}>{props.children}</div> : null}
          {props.footer ? <div className={s.dialogFooter}>{props.footer}</div> : null}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
