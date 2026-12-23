// Where this app keeps what each person last saw in each chat (renderer/src/data/seen.ts), for the web app to clear
// what is nobody's as someone signs out (web/cache.ts).

export const SEEN_KEY = "fleetd.seenChats";

/** Whether a mark is a person's: their id and a space come before the chat's machine. */
export const seenOwned = (key: string): boolean => key.slice(0, key.indexOf("/")).includes(" ");

/** The marks kept in `text` without those that are nobody's; undefined when there are none of those. */
export const withoutUnowned = (text: string | null): string | undefined => {
  try {
    const marks = JSON.parse(text ?? "{}") as Record<string, number> | null;
    const all = Object.entries(marks ?? {});
    const owned = all.filter(([k]) => seenOwned(k));
    return owned.length === all.length ? undefined : JSON.stringify(Object.fromEntries(owned));
  } catch {
    return undefined;
  }
};
