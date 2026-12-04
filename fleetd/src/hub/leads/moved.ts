// What a lead and its chat are told when the lead moves off its bot's machine and back: on fleetd cloud, a machine
// unreachable for 2 minutes has its bots' leads carry on on fleetd's computers, from the workspace's copy of each
// session (shared/session_copy.ts), and move back once the machine returns. Pure: fleetd cloud says these words.
// One line each, said once per move: no per-step lines.

/** The line a lead's first turn after it moved to fleetd's computers opens with: why, and what stayed behind. */
export const movedLine = (machine: string) =>
  `You moved: ${machine} went offline, so you now run on one of fleetd's computers, with a fresh clone of the bot's repos and this conversation as it was. Unpushed edits, local tools and files outside the repos stayed on ${machine}. If the move cut off your last reply, answer the message it was for.`;

/** The line a lead's first turn back on its machine opens with: its checkout is as the machine left it. */
export const backLine = (machine: string) =>
  `You moved back to ${machine}, with this conversation as it was on fleetd's computer. ${machine}'s checkout is as it was when it went offline: pull what you pushed meanwhile. Unpushed edits and files from fleetd's computer didn't come along.`;

/** The chat's one line when the bot's lead moved to fleetd's computers. */
export const movedChat = (machine: string) => `${machine} is offline, so this bot's lead moved to fleetd's computers.`;

/** The chat's one line when the bot's lead moved back to its machine. */
export const backChat = (machine: string) => `${machine} is back, and this bot's lead moved back to it.`;

/** The chat's one line, said once, when the machine is offline and the lead can't move (no fleetd's computers): it
 * waits. */
export const offlineWaits = (machine: string) => `${machine} is offline. This bot's lead waits for it to come back.`;

/** `text` (the first message a moved lead's turn takes) opening with `line`. */
export const withMoved = (line: string, text: string) => `${line}\n\n${text}`;
