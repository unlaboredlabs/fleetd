// The coding tools' flags and variables on the team's own machines (the hub's hub/tool_options/index.ts `bring`): all of
// them, whenever one links and after each save. Their values go with the other secrets (./secret_spread.ts).
import { forMachine } from "fleetd/hub/tool_options/rules";
import { CAP_TOOL_OPTIONS } from "fleetd/shared/node_link";
import type { Service } from "../area.ts";
import { machineLink } from "../link/rows.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { toolOptions } from "../projects/tool_options.ts";
import { sessionCall } from "./node.ts";

type On = { service: Service; team: string };

/** Brings every tool's options to the team's own `machines` that are linked, all of them with none named; what didn't
 * take them, in words. A machine that was away forgets this way what was removed meanwhile. Changed while they were on
 * their way: sent again, so the last a machine hears is what is saved. */
export async function bringOptions(on: On, only?: string): Promise<string[]> {
  const now = () =>
    on.service.db.transaction(on.team, async (tx) => {
      const rows = await toolOptions(tx);
      const machines: { id: string; able: boolean }[] = [];
      for (const id of await ownRunners(tx)) {
        const link = only === undefined || id === only ? await machineLink(tx, id) : undefined;
        if (link?.linked) machines.push({ id, able: link.capabilities.includes(CAP_TOOL_OPTIONS) });
      }
      return { tools: forMachine(rows), read: JSON.stringify(rows.map((r) => [r.tool, r.updatedAt])), machines };
    });
  for (let { tools, read, machines } = await now(); ; ) {
    const said = await Promise.all(
      machines.map(async ({ id, able }) => {
        if (!able) return tools.length === 0 ? [] : [`fleetd on ${id} is too old to use them: update it.`];
        try {
          await sessionCall(on, id, { op: "tool_options", tools });
          return [];
        } catch (e) {
          return [`${id} didn't take them: ${(e as Error).message}`];
        }
      }),
    );
    const next = await now();
    if (next.read === read) return said.flat();
    ({ tools, read, machines } = next);
  }
}
