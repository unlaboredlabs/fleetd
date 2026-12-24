import { useSyncExternalStore } from "react";
import { media, onPhone, PHONE } from "./touch";

const subscribe = (onChange: () => void): (() => void) => {
  const query = media(PHONE);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
};
/** Whether the window is a phone's (touch.ts), as it changes. */
export const usePhone = (): boolean => useSyncExternalStore(subscribe, onPhone);
