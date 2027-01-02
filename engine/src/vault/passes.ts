// What the passes that bring a team's secrets to its machines share (./claude_runner.ts for its Claude accounts,
// ./secret_spread.ts for the rest).
import type { ClaudeSealedOn } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { ToolError } from "fleetd/shared/errors";
import { acquireLease, failure, keepingLease, perInstance, releaseLease, type Service, type Tx } from "../area.ts";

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

/** What a machine that gives no answer holds a delivery up for is 15 s (./node.ts): a save waits a little longer. An
 * instance that died gives its turn back sooner. */
const TURN_SECONDS = 15;
const TURN_WAIT_MS = 20_000;
const TURN_POLL_MS = 100;

/**
 * Runs `work`, which sends one secret (`secret`: its row) to machines, while nothing else sends it, on any instance: a
 * save or a removal from reading the row to writing it, a pass from its last look at the row, through having a machine
 * seal it, to recording one machine.
 * Two at once could leave a machine with the older value under a row that says the newer. No transaction stays open.
 * With `waitMs` it gives up after that long, having run nothing; without, it waits its turn.
 */
export async function alone<T>(o: On, secret: string, work: () => Promise<T>, waitMs = Infinity): Promise<T> {
  const name = `vault.send:${secret}`;
  const holder = `${o.service.instance.id}:${crypto.randomUUID()}`;
  const until = performance.now() + waitMs;
  while (!(await within(o, (tx) => acquireLease(tx, name, holder, TURN_SECONDS)))) {
    if (performance.now() > until) throw new ToolError("failed", "It is being sent to a computer right now, so nothing was changed.", "Wait a few seconds, then save or remove it again.");
    await Bun.sleep(TURN_POLL_MS);
  }
  try {
    return await keepingLease(o.service, o.team, name, holder, TURN_SECONDS, work);
  } finally {
    await within(o, (tx) => releaseLease(tx, name, holder)).catch(() => {});
  }
}

/** `alone` for a person's save or removal, which doesn't wait for ever. */
export const saving = <T>(o: On, secret: string, work: () => Promise<T>): Promise<T> => alone(o, secret, work, TURN_WAIT_MS);
