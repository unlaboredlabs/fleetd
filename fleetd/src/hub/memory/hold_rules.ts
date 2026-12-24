// Which bot memory changes wait for an admin's OK (decision grok.takeaways-go, its call 10): one the lead's `remember`
// or `forget` (the nightly upkeep's included) marks with effect `loosens`, taught by someone who isn't an owner or
// admin, is held: it isn't written to the bot's memory until an admin keeps it. A line's words never hold it: the lead
// says what a change does. Pure, so the cloud holds the same changes.

/** What a `remember` or `forget` says its change does: `loosens` makes the bot ask less, or merge or deploy with less review. */
export type MemoryEffect = "none" | "loosens";

export const MEMORY_EFFECTS: readonly MemoryEffect[] = ["none", "loosens"];

/**
 * Whether a bot memory change waits for an admin: its call says it loosens, whoever taught it is not an owner or admin
 * (`taughtByAdmin` false, a change with no person behind it included, as the nightly upkeep's), and the workspace has
 * an admin to keep it (one with no people yet has nobody to ask, and its changes apply as before).
 */
export const holdsForAdmin = (effect: MemoryEffect | undefined, taughtByAdmin: boolean, anyAdmin: boolean): boolean =>
  anyAdmin && !taughtByAdmin && effect === "loosens";

/**
 * What a lead is told when, in a turn with no person behind it, it would take out or replace a line of its bot's
 * memory that a person taught: the line stays, adding is still open, and the change is that person's to ask for.
 */
export const TAUGHT_STAYS = "A person taught this line, and no person is behind this turn: it stays as it is.";
export const TAUGHT_STAYS_FIX = "Add a line if you need one. To change or remove this one, raise it when that person next writes to you.";
