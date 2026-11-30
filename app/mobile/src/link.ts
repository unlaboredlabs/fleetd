// What the header says while the link to the hub isn't live, as chat apps' "Connecting…": the words take the title's
// place, so nothing is added to the screen and the list under it never moves (linkHeader.tsx, link.test.ts).
import type { HubState } from "./desktop";

/** The words in place of the title, with a spinner beside them while it dials; undefined while live. */
export const linkStatus = (state: HubState): { readonly text: string; readonly busy: boolean } | undefined => {
  switch (state.phase) {
    case "live":
    case "unpaired":
      return undefined;
    case "connecting":
    case "retrying":
      return { text: "Connecting…", busy: true };
    case "refused":
      return { text: "Not Connected", busy: false };
  }
};

/** How long a link is down before the title says so: a wake's redial, which takes a second or two, doesn't flash it. */
export const LINK_GRACE_MS = 2000;

/**
 * With nothing to show yet: whether the hub has failed to answer at least once, so the screen says it can't reach it,
 * with Try Again, rather than shimmer forever. It stays said while the next try dials.
 */
export const unreachable = (state: HubState): boolean => state.phase === "retrying" || (state.phase === "connecting" && state.attempt > 0);
