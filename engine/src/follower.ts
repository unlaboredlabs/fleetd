// The waking half of a follower of the event log (src/chat, src/leads, src/vault, src/tasks/work): which events' notices
// make it look past its cursor, and one look at a time per team on an instance. What a look reads and does, with its
// row and its job, is each follower's own.
import { perInstance, type Service } from "./area.ts";

/** Per key, the look under way on an instance, and whether another was asked for meanwhile. A droppable cache. */
export type Looks = Map<string, { again: boolean; done: Promise<void> }>;

/**
 * Looks, one at a time per `key`. One asked for while one runs makes it look again once it is done: the event that
 * asked may have come after it looked. So does a look that answers true. A look that throws ends it: `failed` is told,
 * or, with none, whoever waits.
 */
export function lookAgain(running: Looks, key: string, look: () => Promise<boolean | void>, failed?: (error: unknown) => void): Promise<void> {
  const under = running.get(key);
  if (under) {
    under.again = true;
    return under.done;
  }
  const entry = { again: true, done: Promise.resolve() };
  entry.done = (async () => {
    try {
      while (entry.again) {
        entry.again = false;
        if (await look()) entry.again = true;
      }
    } catch (error) {
      if (!failed) throw error;
      failed(error);
    } finally {
      running.delete(key);
    }
  })();
  running.set(key, entry);
  return entry.done;
}

/** A follower's `events` hook (`wake`), which looks when one of `followed` may be new, and its look by itself (`check`). */
export function follower(followed: readonly string[], look: (service: Service, team: string) => Promise<boolean | void>, failed?: (error: unknown) => void) {
  const types: ReadonlySet<string> = new Set(followed);
  const looks = perInstance((): Looks => new Map());
  const check = (service: Service, team: string): Promise<void> => lookAgain(looks(service), team, () => look(service, team), failed);
  const wake = (service: Service, team: string | undefined, noticed?: ReadonlySet<string>): void => {
    if (team === undefined || (noticed !== undefined && ![...noticed].some((t) => types.has(t)))) return;
    void check(service, team);
  };
  return { wake, check };
}
