// attachment_part, attachment_put, attachment_get, attachment_link (file_links.ts), attachment_remove and project_files (crates/fleetd/src/hub/orders/tools.rs's handlers,
// which call into hub/intake). The contracts file them under hub/orders, whose tools.ts calls this `register`.
import type { Registry } from "../api/registry.ts";
import { requireRole } from "../api/grants.ts";
import { ExecutorError, executors } from "../executor/index.ts";
import { fromExecutor } from "../executor/tools.ts";
import { leads } from "../leads/index.ts";
import { store } from "../store/hub_store.ts";
import { get, part, put, remove } from "./attachments.ts";
import { link } from "./file_links.ts";

/** A JS string's first `n` UTF-16 units, as js_take cuts the query the node gets. */
const jsTake = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n));

export function register(tools: Registry): void {
  tools.add("attachment_part", (hub, caller, input) => part(hub, caller, input));
  tools.add("attachment_put", (hub, caller, input) => put(hub, caller, input));
  tools.add("attachment_get", (hub, caller, input) => get(hub, caller, input));
  tools.add("attachment_link", (hub, caller, input) => link(hub, caller, input));
  tools.add("attachment_remove", (hub, caller, input) => remove(hub, caller, input));
  tools.add("project_files", async (hub, caller, input) => {
    requireRole(caller, "read", input.machineId);
    const bot = { machineId: input.machineId, projectId: input.projectId };
    const runMachine = leads(hub).runMachineOf(bot) ?? bot.machineId;
    const nodeProjectId = store(hub).checkoutGet(bot, runMachine, "")?.nodeProjectId ?? bot.projectId;
    let out;
    try {
      out = await executors(hub).call(
        runMachine,
        "read",
        { op: "list_files", projectId: nodeProjectId, query: jsTake(input.query ?? "", 200), limit: Math.min(50, Math.max(1, input.limit ?? 20)) },
        15_000,
      );
    } catch (error) {
      throw fromExecutor(error);
    }
    if (out.kind !== "files") throw fromExecutor(ExecutorError.failed(runMachine, "read", "the node sent no file list"));
    const paths = out.paths.filter((p) => p.length >= 1 && p.length <= 1000).slice(0, 50);
    return { paths, ...(out.truncated ? { truncated: true } : {}) };
  });
}
