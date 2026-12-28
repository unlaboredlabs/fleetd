// An order's variables (the hub's hub/projects/order_env.ts `orderEnvStore`, `order:` secret sinks): what is kept of
// each one its node saved (`order_env` rows: the name, fingerprint and size, never the value). The `projects` loop
// (./loops.ts) has a closed order's node forget them and drops the rows; the vault and the GitHub App's order token
// write and read them here, in the caller's transaction.
import type { ProjectRef } from "fleetd/contracts";
import { CAP_ORDER_ENV } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { failure, type Service, type Tx } from "../area.ts";
import { machineLink } from "../link/rows.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { orderVarHere } from "../plugs/machines.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";

const ORDER_ID = /^W[1-9][0-9]*$/;
const MACHINE_ID = /^[a-z0-9-]{1,32}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** One variable delivered for an order. */
export type OrderEnvRow = { name: string; fingerprint: string; bytes: number; requestId: string; updatedAt: string };

/** The order's variables, by name. */
export async function orderEnvList(tx: Tx, r: ProjectRef, order: string): Promise<OrderEnvRow[]> {
  const rows = await tx<{ name: string; fingerprint: string; bytes: string; request_id: string; updated_at: string }[]>`
    select name, fingerprint, bytes, request_id, updated_at from order_env
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${order} order by name`;
  return rows.map((x) => ({ name: x.name, fingerprint: x.fingerprint, bytes: Number(x.bytes), requestId: x.request_id, updatedAt: x.updated_at }));
}

/**
 * Whether the workspace's own hosted machine keeps the order's variable with that fingerprint now, as its sessions
 * read it. Any other machine keeps its own: false, it isn't known here.
 */
export async function orderEnvKeptHere(tx: Tx, r: ProjectRef, order: string, name: string, fingerprint: string): Promise<boolean> {
  if (r.machineId !== RUNNER_ID) return false;
  return await orderVarHere(tx, r.projectId, order, name, fingerprint);
}

/** Keeps what the node saved for the order, over what it saved before under the name. */
export async function orderEnvSave(tx: Tx, r: ProjectRef, order: string, row: OrderEnvRow): Promise<void> {
  await tx`insert into order_env (machine_id, project_id, workstream_id, name, fingerprint, bytes, request_id, updated_at)
    values (${r.machineId}, ${r.projectId}, ${order}, ${row.name}, ${row.fingerprint}, ${row.bytes}, ${row.requestId}, ${row.updatedAt})
    on conflict (team_id, machine_id, project_id, workstream_id, name) do update set fingerprint = excluded.fingerprint,
      bytes = excluded.bytes, request_id = excluded.request_id, updated_at = excluded.updated_at`;
}

/** Forgets one of the order's variables, once its node has. */
export async function orderEnvForget(tx: Tx, r: ProjectRef, order: string, name: string): Promise<void> {
  await tx`delete from order_env where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${order} and name = ${name}`;
}

/** Why the project's order can't take a variable now; undefined when it can (the hub's `refusal`). */
export async function orderRefusal(tx: Tx, r: ProjectRef, order: string): Promise<string | undefined> {
  if (!ORDER_ID.test(order)) return `${order} is no order id.`;
  const w = await workstreamGet(tx, order);
  if (!w || w.projectRef.machineId !== r.machineId || w.projectRef.projectId !== r.projectId) return `The bot has no order ${order}.`;
  if (w.state !== "open") return `${order} is closed: its agents are done.`;
  const m = r.machineId;
  if (!(await machineLink(tx, m))?.capabilities.includes(CAP_ORDER_ENV)) return `${m}'s node is too old to take an order's variables: update fleetd there.`;
  return undefined;
}

/** What a node saved for an order: the hub's `OrderEnvSaved`. */
export type OrderVarSaved = { project: ProjectRef; orderId: string; name: string; fingerprint: string; bytes: number; requestId: string };

/**
 * Records what the node saved; the rows go once the order closes (./loops.ts). A variable that can't be recorded
 * would never be dropped with its order, so the node is told to forget it again, and the person to enter it again
 * (the hub's `saved`). Why it could not, or undefined. Waits on the node only after its own transaction.
 */
export async function orderVarSaved(service: Service, team: string, s: OrderVarSaved, at: string): Promise<string | undefined> {
  const r = { machineId: s.project.machineId, projectId: s.project.projectId };
  if (!MACHINE_ID.test(r.machineId) || r.projectId === "" || !ORDER_ID.test(s.orderId) || !ENV_NAME.test(s.name)) {
    return `${s.name} for ${s.orderId} is not a variable fleetd can record`;
  }
  const row = { name: s.name, fingerprint: s.fingerprint, bytes: s.bytes, requestId: s.requestId, updatedAt: at };
  try {
    await service.db.transaction(team, (tx) => orderEnvSave(tx, r, s.orderId, row));
    return undefined;
  } catch (e) {
    console.warn(`an order's variable not recorded (${s.orderId}): its node drops it: ${failure(e)}`);
    const m = r.machineId;
    const why = e instanceof Error ? e.message : String(e);
    try {
      await executors(service).call(team, m, "project", { op: "order_env_drop", projectId: r.projectId, orderId: s.orderId, name: s.name, fingerprint: s.fingerprint }, READ_TIMEOUT_MS);
      return `fleetd could not record ${s.name} for ${s.orderId}, so ${m}'s node dropped it again: ${why}`;
    } catch (drop) {
      return `fleetd could not record ${s.name} for ${s.orderId} (${why}), and ${m}'s node could not drop it: ${drop instanceof Error ? drop.message : String(drop)}`;
    }
  }
}
