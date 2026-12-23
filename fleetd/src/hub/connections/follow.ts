// What runs say of an added endpoint, kept on its row: a key it refuses, no credit, a limit, no answer, a model it no
// longer has. A turn that completes on it clears that. Which work waits is the usage layer's (hub/usage), by endpoint.
import { connectionModel } from "../../shared/connections.ts";
import type { HubEvent } from "../../shared/contracts.ts";
import type { FailureClass } from "../../shared/sessions.ts";
import type { Hub } from "../api/hub.ts";
import { events } from "../store/events.ts";
import { changed, connections } from "./index.ts";
import { modelGone, modelNameOf, problemOf } from "./rules.ts";

type Data = { model?: unknown; error?: { class?: unknown; message?: unknown }; resumeAt?: unknown; usageLimitResetAt?: unknown };
const text = (v: unknown) => (typeof v === "string" ? v : undefined);

/** Records what `event`, a run's end, says of the endpoint it ran on. */
export function noteRun(hub: Hub, event: HubEvent): void {
  if (event.type !== "thread.completed" && event.type !== "thread.failed" && event.type !== "thread.usage_limited") return;
  const data = event.data as Data | undefined;
  const on = typeof data?.model === "string" ? connectionModel(data.model) : undefined;
  if (on === undefined) return;
  const s = connections(hub);
  const c = s.get(on.connectionId);
  if (c === undefined) return;
  if (event.type === "thread.completed") {
    if (c.problem === undefined) return;
    s.putProblem(c.id, undefined);
    changed(hub, c, `${c.name} works again`);
    return;
  }
  const failure = {
    class: (text(data?.error?.class) ?? (event.type === "thread.usage_limited" ? "usage_limit" : "other")) as FailureClass,
    message: text(data?.error?.message) ?? "",
  };
  const model = s.model(c.id, on.model);
  if (model !== undefined && modelGone(failure)) {
    if (model.gone) return;
    s.putModel(c.id, { ...model, gone: true }, event.at);
    changed(hub, c, `${c.name} no longer has ${modelNameOf(model)}`);
    return;
  }
  const resetAt = text(data?.resumeAt) ?? text(data?.usageLimitResetAt);
  const found = problemOf(c.name, { ...failure, ...(resetAt === undefined ? {} : { resetAt }) }, event.at);
  if (found === undefined || (c.problem?.kind === found.kind && c.problem.until === found.until)) return;
  s.putProblem(c.id, found);
  changed(hub, c, found.text);
}

export function start(hub: Hub): void {
  const stop = events(hub).subscribe((event) => noteRun(hub, event));
  hub.shutdown.signal.addEventListener("abort", stop, { once: true });
}
