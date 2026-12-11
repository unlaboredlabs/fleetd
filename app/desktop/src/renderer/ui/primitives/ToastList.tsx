// The toasts on screen, Radix's (Toast.tsx loads this with the first toast or once the chat has shown).
import { Toast as T } from "radix-ui";
import { X } from "lucide-react";
import { Button } from "./Button";
import { dismiss, useToasts } from "./Toast";
import s from "./Misc.module.css";

/** The toasts on screen and their viewport. */
export function ToastList() {
  const list = useToasts();
  return (
    <T.Provider swipeDirection="right" label="Notification">
      {list.map((t) => (
        <T.Root
          key={t.id}
          className={s.toast}
          open={t.open}
          duration={t.duration === 0 ? Infinity : (t.duration ?? (t.action ? 8000 : 5000))}
          {...(t.onPause === undefined ? {} : { onPause: t.onPause })}
          {...(t.onResume === undefined ? {} : { onResume: t.onResume })}
          onOpenChange={(open) => {
            if (!open) dismiss(t.id);
          }}
        >
          <span className={s.toastDot} data-tone={t.tone ?? "neutral"} aria-hidden />
          <div className={s.toastText} data-text="wrap">
            <T.Title className={s.toastTitle}>{t.title}</T.Title>
            {t.description ? <T.Description className={s.toastDescription}>{t.description}</T.Description> : null}
          </div>
          <div className={s.toastActions}>
            {t.action ? (
              <T.Action asChild altText={t.action.label}>
                <Button variant="ghost" onClick={t.action.onClick}>
                  {t.action.label}
                </Button>
              </T.Action>
            ) : null}
            <T.Close asChild>
              <Button variant="quiet" iconOnly aria-label="Dismiss">
                <X />
              </Button>
            </T.Close>
          </div>
        </T.Root>
      ))}
      {/* Over any modal, sharp and in reach: never held under one (lib/under.ts). */}
      <T.Viewport className={s.toastViewport} data-over-modal="" />
    </T.Provider>
  );
}
