// The inbox (an experiment a person switches on in Settings, General): what in one bot waits for this person, answered one
// after the other. The rules both apps share: what counts, the order of the list, which one opens next, and how long
// things stay. Pure over the hub's list and the time now; the phone reads it too, so it imports nothing.

/** One thing that waits for you, as far as these rules read it. */
export interface InboxLike {
  readonly id: string;
  /** The red dot: something failed, or the bot marked its question so. */
  readonly failed?: boolean | undefined;
  /** When it was asked, ISO. */
  readonly at: string;
  /** `held`: answered or dismissed, and can still be undone; it isn't sent yet. */
  readonly state: "waiting" | "held" | "answered" | "dismissed";
}

/** An answer can be undone this long, then the hub sends it. */
export const INBOX_UNDO_MS = 7_000;
/** An answer is seen this long in its question before the next one opens. */
export const INBOX_NEXT_MS = 650;
/** And the last one's, before the bots and the chat are back. */
export const INBOX_LAST_MS = 2_600;
/** A question that took another's place takes no click this soon: it was meant for the one before. */
export const INBOX_ARM_MS = 250;

export const inboxWaits = (item: InboxLike): boolean => item.state === "waiting";
export const inboxFailed = (item: InboxLike): boolean => item.failed === true;

/** The button's number. */
export const inboxCount = (items: readonly InboxLike[]): number => items.reduce((n, item) => n + (inboxWaits(item) ? 1 : 0), 0);

/** The button's label, and its words for a screen reader. */
export const inboxLabel = (count: number): string => (count === 1 ? "1 question" : `${String(count)} questions`);

/** The list: what waits and what can still be undone. Failures first, then the newest; one left for days sinks to the end. */
export const inboxList = <T extends InboxLike>(items: readonly T[]): readonly T[] => {
  const time = (item: T): number => Date.parse(item.at) || 0;
  return items
    .filter((item) => item.state === "waiting" || item.state === "held")
    .sort((a, b) => Number(inboxFailed(b)) - Number(inboxFailed(a)) || time(b) - time(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
};

/** What opens after `id` in the list as it is shown: a failure that waits, else the next one that waits, from the top again past the end. */
export const inboxNext = <T extends InboxLike>(list: readonly T[], id: string | undefined): T | undefined => {
  const at = list.findIndex((item) => item.id === id);
  const rest = (at === -1 ? list : [...list.slice(at + 1), ...list.slice(0, at)]).filter(inboxWaits);
  return rest.find(inboxFailed) ?? rest[0];
};

/** The one an arrow key goes to from `id`: a step up (-1) or down (1), staying at the ends. */
export const inboxStep = <T extends InboxLike>(list: readonly T[], id: string | undefined, step: 1 | -1): T | undefined => {
  const at = list.findIndex((item) => item.id === id);
  return at === -1 ? list[0] : list[Math.max(0, Math.min(list.length - 1, at + step))];
};

/**
 * The list on screen while the pointer is over it: `shown`'s rows stay where they are, each saying what it says now, and
 * what came or left waits until the pointer has gone.
 */
export const inboxHeld = <T extends InboxLike>(shown: readonly T[], items: readonly T[]): readonly T[] => {
  const now = new Map(items.map((item) => [item.id, item]));
  return shown.map((item) => now.get(item.id) ?? item);
};

/** Words that ask something back: they go to the bot as a message, and the question stays open. */
export const asksBack = (text: string): boolean => /[?？]\s*$/u.test(text);

/** Whether a day has passed since `iso` by this device's calendar: only then does a row say when. */
export const inboxDated = (iso: string, now: Date): boolean => {
  const at = new Date(iso);
  const day = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return !Number.isNaN(at.getTime()) && day(at) < day(now);
};
