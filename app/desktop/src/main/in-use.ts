// Whether the person is using fleetd right now, by fleetd's own windows alone: the input they take (keys, clicks,
// scrolls, the pointer over them) and their focus coming or going. An update waits only for that: typing in another
// app is no reason to hold it, as the computer's idle time made it (one update waited 102 minutes behind an editor).
// With a fleetd window in front, an update waits for a while without input to it (someone reading may not touch
// anything for a bit); with none in front, only a few seconds after the last input or the switch away, as the person is
// in another app. A window nobody sees doesn't wait at all (quiet.ts, renderer-hot.ts), and a page holding what a reload
// would lose (renderer/src/held.ts: a draft's files, a field typed into, an open sheet) holds it whatever this says; a
// chat scrolled back doesn't, as the page keeps its place (renderer/screens/chat/keptPlace.ts). Pure, so the rule is
// tested without timers (in-use.test.ts); main/index.ts feeds it.

/** Seconds without input to fleetd's windows before an update goes in under a shown window: `focused` with one of them
 * in front, `away` with none. */
export interface Wait {
  readonly focused: number;
  readonly away: number;
}

/** A renderer hot update: the window reloads onto the new page in under 2 s, on the same route. */
export const RELOAD_WAIT: Wait = { focused: 60, away: 10 };
/** A downloaded build: the app restarts into it in a few seconds and comes back as it was (quiet.ts). */
export const RESTART_WAIT: Wait = { focused: 120, away: 30 };

/** fleetd is not in use: no input to its windows for `wait`'s seconds, the longer while one of them has the focus. */
export const notInUse = (focused: boolean, idleSeconds: number, wait: Wait): boolean => idleSeconds >= (focused ? wait.focused : wait.away);

/** When fleetd's windows last took input or gained or lost the focus. Starts at the app's start, as a use. */
export class OwnUse {
  #at: number;

  constructor(now: number) {
    this.#at = now;
  }

  /** Input to one of its windows, or the focus coming to or leaving one. */
  touched(now: number): void {
    if (now > this.#at) this.#at = now;
  }

  /** Seconds since the last use, never negative (a clock set back counts as a use now). */
  idleSeconds(now: number): number {
    return Math.max(0, (now - this.#at) / 1000);
  }
}
