// The provider the person connects on Settings › AI & models themselves, told from one connected elsewhere: what
// appears on the page because of it may be brought into view (setupsRead.ts's useRowsStay); anything else never moves it.

/** How long after it what appears is still because of it. */
const OWN_MS = 15_000;

let own: { at: number; works: boolean } | undefined;
const heard = new Set<() => void>();

/** Their sign-in or key was saved. */
export const savedHere = (): void => {
  own = { at: Date.now(), works: false };
};
/** And it was accepted, which its row says. A key only tested again was there before: nothing follows. */
export const worksHere = (): void => {
  if (own === undefined) return;
  own.works = true;
  for (const hear of heard) hear();
};
/** Whether they connected one just now, and whether its row has said it works. */
export const ownConnect = (): { works: boolean } | undefined => (own !== undefined && Date.now() - own.at <= OWN_MS ? own : undefined);
/** Calls `hear` each time one is accepted; the returned call ends it. */
export const onWorksHere = (hear: () => void): (() => void) => {
  heard.add(hear);
  return () => void heard.delete(hear);
};
