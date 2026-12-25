// What a bot asked of other bots, as the foot of its Plan lists it (checklist/ChecklistPane): the work still open there,
// each once, said by its order's title. The lead's own message to the other bot is a note between the two of them, never
// shown, and work that's done or was never taken up is not the person's to follow. Pure, so it is unit-tested.
import type { ProjectAsk } from "../../../shared/contracts";

export interface OpenAsk {
  readonly workstreamId: string;
  readonly title: string;
  /** Where the work stands, as its bot last said it. */
  readonly headline: string | undefined;
  /** The bot it was asked of. */
  readonly toTitle: string;
  /** When it was first asked. */
  readonly at: string;
}

/** The orders still open among `asks` (newest first, as the hub lists them), each once with when it was first asked. */
export const openAsks = (asks: readonly ProjectAsk[]): readonly OpenAsk[] => {
  const open = new Map<string, OpenAsk>();
  for (const { at, orders, toTitle } of asks) {
    for (const o of orders) {
      if (o.state === "open") open.set(o.workstreamId, { workstreamId: o.workstreamId, title: o.title, headline: o.headline, toTitle, at });
    }
  }
  return [...open.values()].toSorted((a, b) => b.at.localeCompare(a.at));
};
