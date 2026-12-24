// What the window holds that a reload would lose: the web page switches to a new build by itself only while it holds
// nothing (src/web/build.ts), and the desktop app reloads a window onto a renderer hot update (main/renderer-hot-app.ts)
// or installs a downloaded update at a quiet moment (main/index.ts) only then; both ask `fleetdHeldOnReload`. Generic,
// so no editor can be missed:
// - a dialog or sheet is open (role dialog or alertdialog, an open <dialog>): whatever it is doing is mid-way;
// - a text field the person typed into still holds text (an input, a textarea, a contenteditable): it lets go once it
//   is empty, its form is submitted, or it leaves the page. A search box doesn't count, nor a field marked
//   `data-kept-on-reload`, whose words the page keeps itself (the chat composer's, chat/drafts.ts);
// - a file window the page opened (an <input type=file>) is up, until a file is picked or it is cancelled;
// - a part of the page says so (`holdOnReload`): a chat draft's file still on its way up, a message waiting on its
//   upload, a report something was entered into, a Settings draft kept while its page is closed.
const holds = new Set<() => boolean>();

/** `holding` says, when asked, whether its part of the window holds anything now. */
export const holdOnReload = (holding: () => boolean): void => void holds.add(holding);

/** Input types that take no typed text, and the search box, whose words are no work to lose. */
const NOT_TYPED = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "search", "submit"]);

const isTextField = (el: EventTarget | null): el is HTMLElement => {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !NOT_TYPED.has(el.type);
  return el instanceof HTMLElement && el.isContentEditable;
};

const textOf = (el: HTMLElement): string => (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.textContent);

/** The fields typed into since they were last empty, submitted or on the page. */
const typed = new Set<HTMLElement>();

/** The file inputs whose file window is up. */
const picking = new Set<HTMLInputElement>();
const isFileInput = (el: EventTarget | null): el is HTMLInputElement => el instanceof HTMLInputElement && el.type === "file";

if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => void (isFileInput(e.target) && picking.add(e.target)), true);
  for (const answered of ["change", "cancel"]) document.addEventListener(answered, (e) => void (isFileInput(e.target) && picking.delete(e.target)), true);
  document.addEventListener(
    "input",
    (e) => {
      const el = e.target;
      if (isTextField(el) && !el.hasAttribute("data-kept-on-reload") && el.closest("[data-kept-on-reload]") === null) typed.add(el);
    },
    true,
  );
  document.addEventListener(
    "submit",
    (e) => {
      const form = e.target;
      if (!(form instanceof Node)) return;
      for (const el of typed) if (form.contains(el)) typed.delete(el);
    },
    true,
  );
}

const typedHolds = (): boolean => {
  for (const el of typed) if (!el.isConnected || textOf(el).trim() === "") typed.delete(el);
  return typed.size > 0;
};

const picksFile = (): boolean => {
  for (const el of picking) if (!el.isConnected) picking.delete(el);
  return picking.size > 0;
};

const dialogOpen = (): boolean => typeof document !== "undefined" && document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]') !== null;

/** Whether any part of the window holds what a reload would lose. */
export const heldOnReload = (): boolean => dialogOpen() || picksFile() || typedHolds() || [...holds].some((holding) => holding());

// For the desktop app's main process, which asks the page by executeJavaScript: no preload, no IPC channel.
(globalThis as { fleetdHeldOnReload?: () => boolean }).fleetdHeldOnReload = heldOnReload;
