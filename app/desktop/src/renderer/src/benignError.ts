/**
 * Whether a window's error event is Chromium's ResizeObserver notice: an observer's callback resized what it observes,
 * and the rest of its notifications wait for the next frame. Nothing threw and nothing broke (the spec reports it as
 * an error event carrying no error), so it isn't the page failing. Reported, it read as one: a renderer hot update on
 * its trial was rolled back for it and never taken again (main/renderer-hot.ts pageError).
 */
export const benignError = (event: { readonly error: unknown; readonly message: string }): boolean =>
  event.error == null && /^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/u.test(event.message);
