// A read whose answer names every bot (the orders board, Status), kept up to date: an event reads again only the bots
// it concerns, one read goes at a time, what changes meanwhile is read once that has landed, and while the app is
// behind nothing is read until it comes back.
import { BOTS_EACH } from "./desktop";
import type { Key } from "./store";

export class PartReads {
  /** Every bot is owed: at first, and until an answer of them all has come. */
  #all = true;
  readonly #owed = new Set<Key>();
  #busy = false;
  #behind = false;

  /** `read`: one bot's part, or every bot's, put into the state; false when it didn't come. */
  constructor(private readonly read: (bot?: Key) => Promise<boolean>) {}

  /** These bots changed; undefined: any may have. */
  owe(bots?: readonly Key[]): void {
    if (bots === undefined) this.#all = true;
    else for (const bot of bots) this.#owed.add(bot);
    void this.#run();
  }

  /** The app went behind, or came back: what changed meanwhile is read then. */
  behind(behind: boolean): void {
    this.#behind = behind;
    if (!behind && (this.#all || this.#owed.size > 0)) void this.#run();
  }

  async #run(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (!this.#behind && (this.#all || this.#owed.size > 0)) {
        const bots = [...this.#owed];
        const whole = this.#all || bots.length > BOTS_EACH;
        this.#all = false;
        this.#owed.clear();
        if (!whole) {
          // A bot that is gone, or a hub that can't answer for one alone: the read of them all says.
          if ((await Promise.all(bots.map((bot) => this.read(bot)))).includes(false)) this.#all = true;
        } else if (!(await this.read())) {
          // Not again by itself, unless more changed meanwhile: the next event or snapshot asks for them all.
          const more = this.#all || this.#owed.size > 0;
          this.#all = true;
          if (!more) return;
        }
      }
    } finally {
      this.#busy = false;
    }
  }
}
