// A session in a window of its own: the pop-out the person takes a page over in, roomier than the panel. It is the
// app's own page at the session's route (`#/session/<machine>/<project>/<session>`), which renders the session alone
// (renderer sessions/SessionWindow): the main window keeps the notifications, the badge and the menu. One window per
// session; asked again, it comes forward. Main builds the route from the ids, never from a URL the page sends.
import type { BrowserWindow } from "electron";
import type { SessionWindowRequest } from "../shared/ipc";
import { sessionHash } from "../shared/sessionHash";

export { sessionHash } from "../shared/sessionHash";

/** A session window to reopen after a quiet restart into an update (quiet.ts keeps it in its marker). */
export interface SessionBack {
  readonly hash: string;
  readonly window: "shown" | "minimized";
}

export class SessionWindows {
  readonly #open = new Map<string, BrowserWindow>();
  readonly #create: (hash: string, back?: SessionBack["window"]) => BrowserWindow;

  /** `create` opens a window on `hash`; with `back`, as it was before a quiet restart, without the focus. */
  constructor(create: (hash: string, back?: SessionBack["window"]) => BrowserWindow) {
    this.#create = create;
  }

  /** The session windows open now, shown or minimized. */
  windows(): BrowserWindow[] {
    return [...this.#open.values()].filter((w) => !w.isDestroyed());
  }

  /** Each open one's route and whether it is shown, for the restart marker (quiet.ts). */
  kept(): SessionBack[] {
    return [...this.#open].filter(([, w]) => !w.isDestroyed()).map(([hash, w]) => ({ hash, window: w.isVisible() && !w.isMinimized() ? "shown" : "minimized" }));
  }

  show(request: SessionWindowRequest): void {
    const hash = sessionHash(request);
    const held = this.#open.get(hash);
    if (held !== undefined && !held.isDestroyed()) {
      if (held.isMinimized()) held.restore();
      held.focus();
      return;
    }
    this.#add(hash);
  }

  /** Back from a quiet restart: the session windows that were open, as they were (the marker keeps only their routes). */
  reopen(back: readonly SessionBack[]): void {
    for (const b of back) {
      const held = this.#open.get(b.hash);
      if (held === undefined || held.isDestroyed()) this.#add(b.hash, b.window);
    }
  }

  #add(hash: string, back?: SessionBack["window"]): void {
    const win = this.#create(hash, back);
    this.#open.set(hash, win);
    win.once("closed", () => {
      if (this.#open.get(hash) === win) this.#open.delete(hash);
    });
  }
}
