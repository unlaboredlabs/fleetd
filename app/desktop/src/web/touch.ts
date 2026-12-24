// The web app under a finger: marks the page as a phone's or a touch screen's for CSS (ui/lib/touch.ts, touch.css),
// and keeps it as tall as what the on-screen keyboard leaves. A phone's browser draws its keyboard over the page, then
// scrolls the page to show the field; the app doesn't scroll as a page, so it takes the smaller height instead, and
// the message box stands on the keyboard.
import "./touch.css";
import { media, onPhone, onTouch, PHONE, TOUCH } from "../renderer/ui/lib/touch";

/** Less than this covered is a bar of keys (an iPad with a keyboard of its own), not a keyboard on the screen. */
const KEYBOARD_PX = 120;

/** What covers the window's foot: its layout height less what shows, px. Nothing while pinched larger. */
export const covered = (layout: number, view: { readonly height: number; readonly scale: number }): number => (view.scale > 1.01 ? 0 : Math.max(0, Math.round(layout - view.height)));

/** iPhone, iPad (which says it is a Mac): they zoom into a field with small letters, and out only by a pinch. */
const isIos = (nav: Navigator): boolean => /iPhone|iPad|iPod/u.test(nav.userAgent) || (nav.userAgent.includes("Macintosh") && nav.maxTouchPoints > 1);

export const followTouch = (): void => {
  const root = document.documentElement;
  const mark = () => {
    root.toggleAttribute("data-phone", onPhone());
    root.toggleAttribute("data-touch", onTouch());
  };
  mark();
  for (const query of [PHONE, TOUCH]) media(query)?.addEventListener("change", mark);
  if (!onTouch()) return;

  // Safari shows a press (:active) only on a page that listens for touches.
  document.addEventListener("touchstart", () => undefined, { passive: true });
  // It stops the zoom into a field there, and not a person's own pinch, which iOS always allows.
  if (isIos(navigator)) document.querySelector('meta[name="viewport"]')?.setAttribute("content", "width=device-width, initial-scale=1, maximum-scale=1");

  const view = window.visualViewport;
  if (view === null) return;
  const fit = () => {
    const px = covered(root.clientHeight, view);
    root.toggleAttribute("data-covered", px > 0);
    root.toggleAttribute("data-keyboard", px > KEYBOARD_PX);
    if (px > 0) root.style.setProperty("--window-h", `${String(Math.round(view.height))}px`);
    else root.style.removeProperty("--window-h");
    if (view.scale <= 1.01 && (window.scrollY !== 0 || view.offsetTop > 0)) window.scrollTo(0, 0);
  };
  view.addEventListener("resize", fit);
  view.addEventListener("scroll", fit);
  fit();
};
