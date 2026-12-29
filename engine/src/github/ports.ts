// What an order's GitHub token needs from other areas, in one place, so tests give stand-ins for machines: the
// delivery to a node (the vault's `secret_deliver`), the order's variables (the projects area's `order_env`) and the
// drop of one (the tasks area's session call, `order_env_drop`).
import type { ProjectRef } from "fleetd/contracts";
import type { Service, Tx } from "../area.ts";
import { orderEnvForget, orderEnvKeptHere, orderEnvList, orderEnvSave } from "../projects/order_env.ts";
import { deliverSecret } from "../vault/deliver.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";

/** One of an order's variables as `order_env` keeps it. */
export type OrderEnvRow = { name: string; fingerprint: string; bytes: number; requestId: string; updatedAt: string };

export type Ports = {
  /** The node keeps a sealed secret under `sink`: the fingerprint it answers, or its refusal as `error`; throws when the machine doesn't answer. */
  deliverSecret(service: Service, team: string, machineId: string, input: { sink: string; sealed: string; secretKey: string; envName: string; projectId: string }): Promise<{ fingerprint?: string; error?: string }>;
  /** The node drops one of the order's variables; throws why it didn't. */
  dropOrderEnv(service: Service, team: string, r: ProjectRef, order: string, name: string, fingerprint: string): Promise<void>;
  readonly orderEnv: {
    list(tx: Tx, r: ProjectRef, order: string): Promise<OrderEnvRow[]>;
    /** Whether fleetd itself keeps the variable with that fingerprint for the machine (its hosted one), so nothing need be delivered again. */
    keptHere(tx: Tx, r: ProjectRef, order: string, name: string, fingerprint: string): Promise<boolean>;
    save(tx: Tx, r: ProjectRef, order: string, row: OrderEnvRow): Promise<void>;
    forgetOne(tx: Tx, r: ProjectRef, order: string, name: string): Promise<void>;
  };
};

export const PORTS: Ports = {
  deliverSecret: (service, team, machineId, input) => deliverSecret(service, team, machineId, input),
  dropOrderEnv: async (service, team, r, order, name, fingerprint) => {
    await executors(service).call(team, r.machineId, "project", { op: "order_env_drop", projectId: r.projectId, orderId: order, name, fingerprint }, READ_TIMEOUT_MS);
  },
  orderEnv: { list: orderEnvList, keptHere: orderEnvKeptHere, save: orderEnvSave, forgetOne: orderEnvForget },
};
