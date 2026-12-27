// What runs say of an added endpoint, kept on its row (the hub's hub/connections/follow.ts): a key it refuses, no credit,
// a limit, no answer, a model it no longer has. A turn that completes on it clears that. Which work waits is the usage
// layer's (../tasks/usage), by endpoint. Read by the tasks' follower, once per run's end, in the log's order.
import type { HubEvent } from "fleetd/contracts";
import { modelGone, modelNameOf, problemOf } from "fleetd/hub/connections/rules";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { connectionModel } from "fleetd/shared/connections";
import type { FailureClass } from "fleetd/shared/sessions";
import { append, type Tx } from "../area.ts";
import { connection, connectionModelRow, putModel, putProblem } from "./connections.ts";

type Data = { model?: unknown; error?: { class?: unknown; message?: unknown }; resumeAt?: unknown; usageLimitResetAt?: unknown };
const text = (v: unknown) => (typeof v === "string" ? v : undefined);

/** Every device reads the endpoints again. */
export const connectionChanged = (tx: Tx, clock: Clock, id: string, summary: string): Promise<void> =>
  append(tx, clock, { at: isoMs(clock.now()), type: "ai_connections.changed", summary, data: { connectionId: id } });

/** Records what `event`, a run's end, says of the endpoint it ran on. */
export async function noteRun(tx: Tx, clock: Clock, event: HubEvent): Promise<void> {
  if (event.type !== "thread.completed" && event.type !== "thread.failed" && event.type !== "thread.usage_limited") return;
  const data = event.data as Data | undefined;
  const on = typeof data?.model === "string" ? connectionModel(data.model) : undefined;
  if (on === undefined) return;
  const c = await connection(tx, on.connectionId, true);
  if (c === undefined) return;
  if (event.type === "thread.completed") {
    if (c.problem === undefined) return;
    await putProblem(tx, c.id, undefined);
    return await connectionChanged(tx, clock, c.id, `${c.name} works again`);
  }
  const failure = {
    class: (text(data?.error?.class) ?? (event.type === "thread.usage_limited" ? "usage_limit" : "other")) as FailureClass,
    message: text(data?.error?.message) ?? "",
  };
  const model = await connectionModelRow(tx, c.id, on.model);
  if (model !== undefined && modelGone(failure)) {
    if (model.gone) return;
    await putModel(tx, c.id, { ...model, gone: true }, event.at);
    return await connectionChanged(tx, clock, c.id, `${c.name} no longer has ${modelNameOf(model)}`);
  }
  const resetAt = text(data?.resumeAt) ?? text(data?.usageLimitResetAt);
  const found = problemOf(c.name, { ...failure, ...(resetAt === undefined ? {} : { resetAt }) }, event.at);
  if (found === undefined || (c.problem?.kind === found.kind && c.problem.until === found.until)) return;
  await putProblem(tx, c.id, found);
  await connectionChanged(tx, clock, c.id, found.text);
}
