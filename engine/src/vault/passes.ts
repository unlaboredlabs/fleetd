// What the passes that bring a team's secrets to its machines share (./claude_runner.ts for its Claude accounts,
// ./secret_spread.ts for the rest).
import type { ClaudeSealedOn } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { failure, perInstance, type Service, type Tx } from "../area.ts";

export type On = { service: Service; team: string };

export const within = <T>({ service, team }: On, work: (tx: Tx) => Promise<T>): Promise<T> => service.db.transaction(team, work);
/** A machine in the log's words. */
export const where = (m: string) => (m === RUNNER_ID ? "the hosted sandboxes" : m);
/** The value a secret holds now: the one it was last saved with. */
export const want = (h: { on: ClaudeSealedOn[] }) => h.on[0]?.fingerprint;

/** Runs a team's passes on this instance one at a time, each after the one before, off the caller's way. Resolves when
 * the pass asked for is done; it never throws. */
export function onePass(what: string): (o: On, pass: () => Promise<void>) => Promise<void> {
  const passes = perInstance(() => new Map<string, Promise<void>>());
  return (o, pass) => {
    const queue = passes(o.service);
    const next = (queue.get(o.team) ?? Promise.resolve())
      .then(pass)
      .catch((e: unknown) => console.warn(`${what}: the pass to the team's machines failed: ${failure(e)}`));
    queue.set(o.team, next);
    void next.finally(() => {
      if (queue.get(o.team) === next) queue.delete(o.team);
    });
    return next;
  };
}
