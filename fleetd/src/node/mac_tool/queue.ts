// The line of agents waiting for one of the Mac's iOS simulators (`mac sim
// start`), first come first served. Only the agent at its head may take one, so the next simulator that is ready is
// kept for it however often the others ask. A waiting agent's `mac` asks again every ASK_EVERY; one not heard from for
// QUIET (its task ended or was cancelled, or its command was cut off and not run again) lets the next go first, and
// after GONE it leaves the line. `mac sim end` leaves it at once. A person's own simulator (D239) joins ahead
// of every agent, behind the people already waiting. The simulators' line is kept across a restart of the node (an
// update), so nobody loses a place (node/device/ios/sims.ts).

/** How often a waiting `mac sim start` asks the Mac again. */
export const ASK_EVERY = 5_000;
/** A waiting agent not heard from for this long is passed over: it has 2 minutes to run a command cut off by its tool's
 * time limit again, after a last ask that took up to a minute (a sweep for room, sims.ts). */
export const QUIET = 190_000;
/** And for this long, it leaves the line: longer than a waiting command goes on asking a Mac it can't reach (5 min). */
export const GONE = 360_000;
/** The line is written down again this often while nothing in it changes, for when each was last heard from. */
const KEEP_AGAIN = 30_000;

/** What an agent's `mac sim start` gets now: its turn (it takes a simulator now, and leaves the line once it has one),
 * or a wait at `place` while every simulator the Mac allows is in use (`full`) or agents ahead of it get theirs first. */
export type Turn = { now: true } | { now: false; place: number; full: boolean };

/** One in the line, as it is kept for the next node. `asked`: when it last asked (ms). */
export type Waiter = { name: string; asked: number; person?: true };

/** The agents waiting, first first, each with when it last asked (ms). */
export class Queue {
  private waiting: [string, number][] = [];
  /** Who of those waiting is a person. */
  private readonly people = new Set<string>();

  private keptAt = 0;

  /** `line`: who waited at the node before. `keep` is told each change of the line. */
  constructor(line: Waiter[] = [], private readonly keep: (line: Waiter[]) => void = () => {}) {
    for (const { name, person, asked } of line) {
      this.waiting.push([name, asked]);
      if (person) this.people.add(name);
    }
  }

  private changed(now = Date.now()): void {
    this.keptAt = now;
    this.keep(this.waiting.map(([name, asked]) => ({ name, asked, ...(this.people.has(name) ? { person: true as const } : {}) })));
  }

  /** The agent's place (1 is next) as it asks at `now`: its own again while it waits, else at the back, or with
   * `person` behind the people waiting, ahead of every agent. */
  ask(agent: string, now: number, person = false): number {
    this.prune(now);
    const i = this.waiting.findIndex(([a]) => a === agent);
    if (i >= 0) {
      this.waiting[i]![1] = now;
      if (now - this.keptAt >= KEEP_AGAIN) this.changed(now);
      return this.placeAt(i, now);
    }
    const at = person ? this.waiting.filter(([a]) => this.people.has(a)).length : this.waiting.length;
    this.waiting.splice(at, 0, [agent, now]);
    if (person) this.people.add(agent);
    this.changed(now);
    return this.placeAt(at, now);
  }

  /** The place of whoever stands at `at`: behind those before it still heard from. */
  private placeAt(at: number, now: number): number {
    return this.waiting.slice(0, at).filter(([, asked]) => now - asked < QUIET).length + 1;
  }

  /** The agent's turn as it asks at `now`, with `inUse` of the Mac's `budget` simulators held. Asking to `wait`, it
   * joins the line (or keeps its place); otherwise it only takes its place, behind everyone waiting. */
  turn(agent: string, wait: boolean, inUse: number, budget: number, now: number, person = false): Turn {
    let place: number;
    if (wait) place = this.ask(agent, now, person);
    else {
      this.prune(now);
      const i = this.waiting.findIndex(([a]) => a === agent);
      const behind = person ? this.waiting.filter(([a]) => this.people.has(a)).length : this.waiting.length;
      place = this.placeAt(i >= 0 ? i : behind, now);
    }
    if (inUse >= budget) return { now: false, place, full: true };
    if (place > 1) return { now: false, place, full: false };
    return { now: true };
  }

  /** Who waits at `now`, first first. */
  names(now: number): string[] {
    this.prune(now);
    return this.waiting.map(([a]) => a);
  }

  /** The agent leaves the line (it got its simulator, ran `mac sim end`, or failed); whether it was in it. */
  leave(agent: string): boolean {
    const before = this.waiting.length;
    this.waiting = this.waiting.filter(([a]) => a !== agent);
    this.people.delete(agent);
    if (this.waiting.length === before) return false;
    this.changed();
    return true;
  }

  private prune(now: number): void {
    const before = this.waiting.length;
    this.waiting = this.waiting.filter(([, asked]) => now - asked < GONE);
    if (this.waiting.length === before) return;
    for (const p of this.people) if (!this.waiting.some(([a]) => a === p)) this.people.delete(p);
    this.changed(now);
  }
}
