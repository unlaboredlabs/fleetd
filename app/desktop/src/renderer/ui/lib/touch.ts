// How the one app fits a finger and a small screen. Two questions, asked of the browser and nowhere else:
// - a phone: too small for two things side by side, so it shows one at a time (the list of bots, a chat, its panel),
//   each with a way back. Held sideways it stays a phone, by its height. The desktop app's windows are never this small.
// - a finger: nothing hovers, so what a pointer finds by resting on it must already show.
// CSS asks the first as `:root[data-phone]`, kept below, and the second as `@media (hover: none)`.
import { useSyncExternalStore } from "react";

export const PHONE = "(max-width: 700px), (max-height: 500px) and (hover: none)";
const TOUCH = "(hover: none)";

const query = (q: string): MediaQueryList | null => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(q) : null);

export const onPhone = (): boolean => query(PHONE)?.matches === true;
export const onTouch = (): boolean => query(TOUCH)?.matches === true;

const mark = (): void => {
  document.documentElement.toggleAttribute("data-phone", onPhone());
};
const phone = query(PHONE);
if (phone !== null) {
  mark();
  phone.addEventListener?.("change", mark);
}

const subscribe = (onChange: () => void): (() => void) => {
  const q = query(PHONE);
  q?.addEventListener("change", onChange);
  return () => q?.removeEventListener("change", onChange);
};
export const usePhone = (): boolean => useSyncExternalStore(subscribe, onPhone);
