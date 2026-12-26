// The link's state in the navigation bar, never in the screen: the title reads "Connecting…" with iOS's small spinner
// beside it while the hub is dialled (link.ts), or "Updating…" while it restarts for an update (hubWord.ts). The bar
// is the same height either way, so content stays put. A screen that draws its own title (the chats list's) keeps its
// left side and goes without this spinner.
import { useEffect, useState } from "react";
import { useRun } from "../desktop";
import { shallowEqual, useHubMeta, useHubSelect } from "../hubContext";
import { holding, hubWord, nextChange, slowLine, type HubWord, type SlowLine } from "../hubWord";
import { LINK_GRACE_MS } from "../link";

/**
 * What the bar says about the hub (hubWord.ts), the line for a restart that runs long, and whether the screens hold
 * what they show rather than say the hub can't be reached; again each time one of them changes by itself.
 */
export const useHubWord = (): { readonly word: HubWord | undefined; readonly line: SlowLine | undefined; readonly hold: boolean } => {
  const { paired } = useHubMeta();
  const slice = useHubSelect(
    (s) => ({ hub: s.hub, restart: s.restart, hubUpdate: s.hubUpdate }),
    shallowEqual,
  );
  const run = useRun();
  const [now, setNow] = useState(() => Date.now());
  const hub = slice?.hub ?? { phase: "connecting" as const, hub: paired.hub, attempt: 0 };
  const input = { hub, restart: slice?.restart ?? null, run, update: slice?.hubUpdate, now: Date.now() };
  const next = nextChange(input);
  useEffect(() => {
    if (next === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next, now]);
  return { word: hubWord(input), line: slowLine({ ...input, hubName: paired.hubName }), hold: holding(input) };
};

/** The bar's word while the link is down, once it has been down a moment's grace: undefined while live, and through a wake's quick redial. */
export const useLinkDown = (): HubWord | undefined => {
  const phase = useHubSelect((s) => s.hub.phase);
  const { word } = useHubWord();
  const link = phase === "live" ? undefined : word;
  const down = link !== undefined;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!down) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), LINK_GRACE_MS);
    return () => clearTimeout(timer);
  }, [down]);
  return shown ? link : undefined;
};

