// Which inputs may share one turn of a lead. A person's message has a group of its own (hub/leads/inputs.ts `leadGroup`),
// background work says whose it is, and anything else (a recovery, several people's messages, a wake a person scheduled)
// has none. A person's message joins their own turn, or background work that is theirs or nobody's, so it is answered at
// the turn's next step. It never joins another person's. Only a scheduling hint: who a turn acts for is always read
// again from what dispatch bound to its runs.
const ROUTINE = "routine";

/** Background work's group: `owner`, the group of the one person who asked for its orders, or nobody's. */
export const routineGroup = (owner?: string): string => (owner ? `${ROUTINE}:${owner}` : ROUTINE);

/** The person's group a message has; none for background work and for what has no group. */
export const personGroup = (group: string | undefined): string | undefined =>
  group && group !== ROUTINE && !group.startsWith(`${ROUTINE}:`) ? group : undefined;

/** Whether an input of `group` may join a turn that holds inputs of the groups `turn`. */
export function joinsTurn(group: string | undefined, turn: Iterable<string | undefined>): boolean {
  const person = personGroup(group);
  for (const held of turn) {
    if (person ? held !== person && held !== ROUTINE && held !== routineGroup(person) : personGroup(held)) return false;
  }
  return true;
}
