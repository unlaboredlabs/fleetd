// How the one app fits a finger and a small screen. Two questions, asked of the browser and nowhere else:
// - a phone: too small for two things side by side, so it shows one at a time (the list of bots, a chat, its panel),
//   each with a way back. Held sideways it stays a phone, by its height. The desktop app's windows are never this small.
// - a finger: nothing hovers, so what a pointer finds by resting on it must already show.
// In a browser CSS asks the same as `:root[data-phone]` and `:root[data-touch]` (src/web/touch.ts keeps them, and has
// the rules that go for every screen). No React here: the web's first script reads this too (usePhone.ts has the hook).
export const PHONE = "(max-width: 700px), (max-height: 500px) and (hover: none)";
export const TOUCH = "(hover: none)";

export const media = (query: string): MediaQueryList | null => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null);

export const onPhone = (): boolean => media(PHONE)?.matches === true;
export const onTouch = (): boolean => media(TOUCH)?.matches === true;

/** Return on the keyboard now showing makes a new line, as a phone's does, its Send a button: no Shift to hold there. */
export const returnIsNewLine = (): boolean => onTouch() && (onPhone() || document.documentElement.hasAttribute("data-keyboard"));
