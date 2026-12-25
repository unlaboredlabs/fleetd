// What a touch screen's person expects of a page, loaded there only, once the app has started: Back, and (below) a tap
// beside a menu.
// The browser's Back with something open over the page (a picture, a dialog, a menu, the palette): it closes that, as
// on every phone, and the page stays. The app's own history is its screens alone, so without this Back changes the
// screen behind the picture and leaves the picture up, or leaves the app. What opens gets an entry of its own at the
// same address, which Back takes off.

/** What Escape closes, as Radix draws it. Settings is a screen: it has no `data-state`. */
const OPEN = ':is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"])[data-state="open"]';
/** Its entry goes this long after it closed: what closed it may be on its way to another screen, in that entry's place. */
export const SETTLE_MS = 300;

const isOpen = () => document.querySelector(OPEN) !== null;
const onEntry = () => (window.history.state as { over?: true } | null)?.over === true;

export const backCloses = (): void => {
  const { history } = window;
  let timer = 0;
  let under = "";
  const leave = () => {
    if (isOpen() || !onEntry()) return;
    // What closed it went to another screen in that entry's place: the entry is that screen's now.
    if (window.location.href === under) history.back();
    else history.replaceState(null, "");
  };
  const look = () => {
    window.clearTimeout(timer);
    if (!isOpen()) timer = window.setTimeout(leave, SETTLE_MS);
    else if (!onEntry()) {
      under = window.location.href;
      history.pushState({ over: true }, "");
    }
  };
  // Radix puts each of them at the end of the body.
  new MutationObserver(look).observe(document.body, { childList: true });
  window.addEventListener("popstate", () => {
    // Back to an entry whose menu closed as it went to another screen: on to the screen's own.
    if (onEntry()) return isOpen() ? undefined : history.back();
    if (window.location.href !== under || !isOpen()) return;
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    // Escape went a step back in it, or closed what was over it: the next Back closes that.
    timer = window.setTimeout(look, 50);
  });
  look();
};

/** A touch beside an open menu closes it and does nothing else: it closes as the finger lands, and the browser would
 * then press what was under it (a Stop, an Approve). */
export const tapCloses = (): void => {
  let open: readonly Element[] = [];
  let on: EventTarget | null = null;
  document.addEventListener("pointerdown", (e) => ((open = [...document.querySelectorAll(OPEN)]), (on = e.target)), true);
  document.addEventListener(
    "touchend",
    (e) => {
      if (open.some((el) => !(el.isConnected && el.matches(OPEN)) && !(on instanceof Node && el.contains(on)))) e.preventDefault();
    },
    { capture: true, passive: false },
  );
};
