// Who is looking. A bot may be limited to chosen people (`bot_limits`, `bot_people`); every transaction of a team tells
// Postgres in its first statement which limited bots its viewer doesn't see (src/db.ts, `fleetd_hidden`). The viewer is
// carried here, through every await of the work it started, so no call passes it along:
//
//   viewing(byPerson(personId), () => db.transaction(team, …))
//
// | Viewer      | Sees                                                                                        |
// |-------------|---------------------------------------------------------------------------------------------|
// | `person`    | open bots, and the limited ones they are on                                                 |
// | `bot`       | open bots and itself; another limited one only when every one of its own people is on it too |
// | `connector` | open bots, and a limited one that someone who is on it ticked for it by name                |
// | `system`    | every bot: work for the whole workspace, each with its reason                               |
// | none named  | open bots alone                                                                             |
//
// The rule itself is `fleetd_hidden_bots`'s, in the database (migrations/202612291500_frame_hidden_kept.sql); nothing
// here decides it. What to rely on:
//
// - The viewer named last, innermost, is the one: `viewing` inside `viewing` replaces it, and widens or narrows alike.
// - A transaction's is the one it was opened under, for as long as it is open. Naming another inside it changes only
//   the transactions opened from there.
// - What starts apart from its caller has none: `afterCommit`'s work and `apart`'s (src/db.ts) name their own.
// - A timer, a queue or a socket's handler has the viewer of whoever set it up, or none: work done for another names it.
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentKeyInfo, PersonId, ProjectRef } from "fleetd/contracts";

/** A bot picked by name for a connector, and the person who picked it: it counts while they are on that bot. */
export type Ticked = { readonly bot: ProjectRef; readonly by: PersonId };

export type Viewer =
  | { readonly kind: "person"; readonly person: PersonId }
  | { readonly kind: "bot"; readonly bot: ProjectRef }
  | { readonly kind: "connector"; readonly ticked: readonly Ticked[] }
  | { readonly kind: "system"; readonly why: string };

/** A person, on any of their devices or by a key of their own. */
export const byPerson = (person: PersonId): Viewer => ({ kind: "person", person });
/** A bot: its lead, its agents and the jobs that work for it. */
export const byBot = ({ machineId, projectId }: ProjectRef): Viewer => ({ kind: "bot", bot: { machineId, projectId } });
/** A connector or an agent's key, with the bots ticked for it by name; "every bot" ticks none, and is every open one. */
export const byConnector = (ticked: readonly Ticked[] = []): Viewer => ({ kind: "connector", ticked });
/** Work for the whole workspace, which must reach every bot; `why` says so to whoever reads the code, and the test that lists them. */
export const bySystem = (why: string): Viewer => ({ kind: "system", why });
/** Whoever a key belongs to: its person, or an agent's key, which nobody ticked a bot for. */
export const byKey = (key: AgentKeyInfo): Viewer => (key.kind === "human" && key.person ? byPerson(key.person.personId) : byConnector());

const looking = new AsyncLocalStorage<Viewer | undefined>();

/** Runs `work` with `viewer` looking: every transaction it opens, however deep in its awaits. `undefined`: nobody named. */
export const viewing = <T>(viewer: Viewer | undefined, work: () => T): T => looking.run(viewer, work);
/** Who is looking here, or undefined when nobody was named. */
export const viewer = (): Viewer | undefined => looking.getStore();

/** The viewer as `fleetd_hidden` takes it, a JSON text; null for nobody named. A system's reason stays here. */
export function viewerText(who: Viewer | undefined): string | null {
  switch (who?.kind) {
    case undefined:
      return null;
    case "person":
      return JSON.stringify({ kind: "person", person: who.person });
    case "bot":
      return JSON.stringify({ kind: "bot", bot: botKey(who.bot) });
    case "connector":
      return JSON.stringify({ kind: "connector", ticked: who.ticked.map(({ bot, by }) => ({ bot: botKey(bot), by })) });
    case "system":
      return JSON.stringify({ kind: "system" });
  }
}

/** A bot as the hidden ones are named, `<machine>/<project>`: a machine's id holds no slash. */
export const botKey = (bot: ProjectRef): string => `${bot.machineId}/${bot.projectId}`;
