import { Notification } from "electron";
import type { NotifyRequest } from "../shared/app";
import type { Opener } from "./opener";

/**
 * Posts the renderer's notifications. When and what to notify is the renderer's call (it has the hub's
 * attention rules and which projects still need you); main only shows them and opens their target on a click.
 */
export class Notifier {
  // Held so the click handler outlives garbage collection (macOS otherwise drops it), one per tag.
  readonly #shown = new Map<string, Notification>();
  readonly #opener: Opener;

  constructor(opener: Opener) {
    this.#opener = opener;
  }

  /** How many it holds. */
  get held(): number {
    return this.#shown.size;
  }

  /** False when this system shows no notifications, so Settings' test can say so. */
  show(request: NotifyRequest): boolean {
    return this.#post(request, () => this.#opener.open(request.target));
  }

  /** Main's own, as Stop is in the menu bar too, with no window open: something these stopped bots started may still be running. */
  mayRemain(bot: string): void {
    const body = "Something it started may still be running on this computer.";
    this.#post({ tag: `personal-computer:${bot}`, title: `Stopped ${bot}`, body }, () => this.#opener.command("settings.open"));
  }

  #post({ tag, title, body }: Pick<NotifyRequest, "tag" | "title" | "body">, onClick: () => void): boolean {
    if (!Notification.isSupported()) return false;
    this.#shown.get(tag)?.close();
    const notification = new Notification({ title, body });
    notification.on("click", () => {
      onClick();
      this.#forget(tag, notification);
    });
    notification.on("close", () => this.#forget(tag, notification));
    this.#shown.set(tag, notification);
    notification.show();
    return true;
  }

  #forget(tag: string, notification: Notification): void {
    if (this.#shown.get(tag) === notification) this.#shown.delete(tag);
  }
}
