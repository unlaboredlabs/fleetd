// The other areas as automations and push meet them: orders are the orders area's own (an instance can be made to
// die in the middle of opening one); a lead start is remembered; the team's box and its keys at rest are the vault's.
import type { ProjectRef } from "fleetd/contracts";
import { automationsArea } from "../../src/automations/area.ts";
import { follow as pushes } from "../../src/automations/push.ts";
import { type Seams, seams } from "../../src/automations/seams.ts";
import type { Tx } from "../../src/db.ts";
import { intake } from "../../src/orders/workstreams.ts";
import { forAll } from "../../src/seeing.ts";

export type Seen = {
  orders: { workstreamId: string; text: string; by: string }[];
  started: ProjectRef[];
  /** "crash": the next order's transaction loses its connection, as when its instance dies. */
  fault?: "crash";
};

export function standIns(seen: Seen, more: Partial<Seams> = {}): Seams {
  return {
    ...seams,
    async intake(tx: Tx, clock, input) {
      if (seen.fault === "crash") {
        seen.fault = undefined;
        await tx`select pg_terminate_backend(pg_backend_pid())`;
      }
      // The orders area's own intake, and what it opened remembered.
      const opened = await intake(tx, clock, input);
      if (opened.created) seen.orders.push({ workstreamId: opened.workstreamId, text: input.text, by: input.by });
      return opened;
    },
    async autoStart(_service, _team, ref) {
      seen.started.push(ref);
      return { kind: "started" };
    },
    ...more,
  };
}

export const area = (seen: Seen, more: Partial<Seams> = {}) => automationsArea(standIns(seen, more));

/** The area's own follow of a team's events, as its hook runs it. */
export const follow = forAll("as the area's hook runs it", pushes);
