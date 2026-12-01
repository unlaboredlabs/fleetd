// When the bot in the reply's place (shared/wake.ts chatWake) shows, so it never blinks and never moves the chat. Its
// slot, the room it takes at the chat's end, opens the moment your message waits on a reply, the same moment your
// message itself comes in, so the two move the chat once, together. The bot shows in that slot only once the wait has
// lasted SHOW_AFTER_MS: a reply quicker than that lands with no bot before it. Once shown, it stays MIN_SHOWN_MS at
// least, through a moment of the wait going and coming back; but when the reply lands it gives its slot to the reply
// at once, which stands where it stood. A wait that ends with no reply and no bot shown gives its empty slot back.
// Pure but for React, so the phone holds its row the same way (app/mobile, through its src/desktop.ts).
import { useEffect, useState } from "react";

/** How long your message waits before the bot shows in its slot. */
export const SHOW_AFTER_MS = 400;
/** The least time the bot stays once shown, unless the reply takes its place. */
export const MIN_SHOWN_MS = 1000;

/** The slot reserved and the bot not shown yet; or the bot shown, since `at` (Date.now()). */
export type Hold = { readonly phase: "pending" } | { readonly phase: "shown"; readonly at: number };

/**
 * The hold as it is now, from what it was: `want`, your message waits on a reply (chatWake); `answered`, the reply
 * landed. Only the changes that wait on no clock: SHOW_AFTER_MS and MIN_SHOWN_MS are holdTimer's.
 */
export const holdNow = (hold: Hold | undefined, want: boolean, answered: boolean): Hold | undefined => {
  if (want) return hold ?? { phase: "pending" };
  if (hold === undefined || hold.phase === "pending" || answered) return undefined;
  return hold;
};

/**
 * How long until the clock changes the hold (ms from `nowMs`), or undefined when nothing waits on it: a pending slot
 * shows its bot SHOW_AFTER_MS on; a bot shown with no wait left goes once it has shown MIN_SHOWN_MS.
 */
export const holdTimer = (hold: Hold | undefined, want: boolean, nowMs: number): number | undefined => {
  if (hold === undefined) return undefined;
  if (hold.phase === "pending") return want ? SHOW_AFTER_MS : undefined;
  return want ? undefined : Math.max(0, hold.at + MIN_SHOWN_MS - nowMs);
};

/**
 * The bot in the reply's place, held: `slot`, its room at the chat's end is kept; `shown`, the bot is drawn in it.
 * `already`: the wait was on before this mounted (a chat opened mid-wait), so the bot shows at once.
 */
export function useWakeHold(want: boolean, answered: boolean, already = want): { readonly slot: boolean; readonly shown: boolean } {
  const [hold, setHold] = useState<Hold | undefined>(() => (already && want ? { phase: "shown", at: 0 } : undefined));
  const now = holdNow(hold, want, answered);
  // Its changes that wait on no clock land in this same render: the reply and its slot going never show a frame apart.
  if (now !== hold) setHold(now);
  useEffect(() => {
    const ms = holdTimer(now, want, Date.now());
    if (ms === undefined) return;
    const timer = setTimeout(() => setHold((h) => (h !== now ? h : h?.phase === "pending" ? { phase: "shown", at: Date.now() } : undefined)), ms);
    return () => clearTimeout(timer);
  }, [now, want]);
  return { slot: now !== undefined, shown: now?.phase === "shown" };
}

/**
 * Whether the lead's turn now is yours: one your message waited on (`asked`, chatWake), held so until that turn ends
 * (`working`), after its reply too. Only such a turn puts Stop in the composer; the lead's own turns (an agent's news,
 * an automation), most of which end quietly, change nothing over it, and stop from the chat's title instead.
 */
export const ownTurn = (was: boolean, asked: boolean, working: boolean): boolean => asked || (was && working);

/** ownTurn, held across draws. */
export function useOwnTurn(asked: boolean, working: boolean): boolean {
  const [was, setWas] = useState(asked);
  const now = ownTurn(was, asked, working);
  if (now !== was) setWas(now);
  return now;
}
