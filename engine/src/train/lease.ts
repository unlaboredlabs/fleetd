// A lease the train holds for the length of one call that waits on the outside (a step of a repo's train, a
// reviewer's launch): the frame's lease row, under a holder unique to the call, renewed while the call runs, so no
// other instance takes the same work however long GitHub or a machine takes. Its writes check it is still held
// (`holds`), so a call that lost it (its instance stalled past the lease) writes nothing.
//
// Renewal starts only once the transaction that took the lease has committed (`start`): a taking that rolled back
// leaves nothing renewing a lease nobody holds. What renews per instance is `renewing`'s, for the tests to see.
import { randomUUID } from "node:crypto";
import { acquireLease, perInstance, releaseLease, type Service, type Tx } from "../area.ts";

/** How long the lease lasts unrenewed. */
export const LEASE_SECONDS = 60;
/** How often a running call renews it. */
const RENEW_MS = 20_000;

/** The call lost its lease to another: it writes nothing more and leaves the work to that one. */
export class LeaseLost extends Error {}

export type Held = {
  readonly name: string;
  /** Starts renewing it: only once the transaction that took it has committed. */
  start(): void;
  /** Renews the lease in `tx`; false when another holds it now. */
  holds(tx: Tx): Promise<boolean>;
  /** Stops renewing it, waits for a renewal under way, and gives it up. */
  release(): Promise<void>;
};

/** The leases this instance is renewing now, by name. */
export const renewing = perInstance(() => new Set<string>());

/** Takes the lease `name` in `tx` for this call; undefined while another holds it. Renewed from `start` until `release`. */
export async function take(tx: Tx, service: Service, team: string, name: string): Promise<Held | undefined> {
  const holder = `${service.instance.id}:${randomUUID()}`;
  if (!(await acquireLease(tx, name, holder, LEASE_SECONDS))) return undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let renewal: Promise<unknown> = Promise.resolve();
  const renew = () => {
    renewal = service.db.transaction(team, (t) => acquireLease(t, name, holder, LEASE_SECONDS)).catch((error: unknown) => {
      console.warn(`train: lease ${name} not renewed: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  return {
    name,
    start() {
      if (stopped || timer !== undefined) return;
      renewing(service).add(name);
      timer = setInterval(() => {
        if (!stopped) renew();
      }, RENEW_MS);
    },
    holds: (t) => acquireLease(t, name, holder, LEASE_SECONDS),
    async release() {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      renewing(service).delete(name);
      // A renewal already sent would put the row back after the delete.
      await renewal;
      await service.db.transaction(team, (t) => releaseLease(t, name, holder));
    },
  };
}
