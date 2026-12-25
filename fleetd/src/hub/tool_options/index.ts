// The flags and variables of the coding tools, as the hub keeps them (`tool_options`) and brings them to its machines:
// all of them, whenever one links and after each save, so a machine that was away forgets what was removed meanwhile.
// A variable's value goes from the app to the machines sealed (./tools.ts), and on to one that joins later by
// ../claude_accounts/spread.ts; here is only which machines hold it.
import type { ClaudeSealedOn, PersonRef } from "../../shared/contracts.ts";
import { CAP_TOOL_OPTIONS } from "../../shared/node_link.ts";
import type { CodingToolId } from "../../shared/tool_options.ts";
import type { Hub } from "../api/hub.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { forMachine, type LastStart, type OptionsRow } from "./rules.ts";

export type Kept = OptionsRow & { sealedOn: Record<string, ClaudeSealedOn[]> };
type Raw = { tool: string; flags: string; variables: string; starts: string; updated_at: string };

export class ToolOptionsStore {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly hub: Hub) {}

  /** Without the machines removed since. */
  private read(r: Raw): Kept {
    const machines = new Set(store(this.hub).machinesList().map((m) => m.machineId));
    const variables = JSON.parse(r.variables) as { name: string; sealedOn: ClaudeSealedOn[] }[];
    return {
      tool: r.tool as CodingToolId,
      flags: r.flags,
      variables: variables.map((v) => v.name),
      sealedOn: Object.fromEntries(variables.map((v) => [v.name, v.sealedOn.filter((s) => machines.has(s.machineId))])),
      starts: (JSON.parse(r.starts) as LastStart[]).filter((s) => machines.has(s.machineId)),
      updatedAt: r.updated_at,
    };
  }

  all(): Kept[] {
    return this.hub.db.conn.query<Raw, []>("SELECT * FROM tool_options ORDER BY tool").all().map((r) => this.read(r));
  }

  get(tool: string): Kept | undefined {
    const row = this.hub.db.conn.query<Raw, [string]>("SELECT * FROM tool_options WHERE tool = ?").get(tool);
    return row === null ? undefined : this.read(row);
  }

  put(k: Kept, by: PersonRef): void {
    if (k.flags === "" && k.variables.length === 0) {
      this.hub.db.conn.query("DELETE FROM tool_options WHERE tool = ?").run(k.tool);
      return;
    }
    this.hub.db.conn
      .query("INSERT OR REPLACE INTO tool_options (tool, flags, variables, starts, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(k.tool, k.flags, JSON.stringify(k.variables.map((name) => ({ name, sealedOn: k.sealedOn[name] ?? [] }))), JSON.stringify(k.starts), k.updatedAt, JSON.stringify(by));
  }

  putStarts(tool: CodingToolId, starts: LastStart[]): void {
    this.hub.db.conn.query("UPDATE tool_options SET starts = ? WHERE tool = ?").run(JSON.stringify(starts), tool);
  }

  /** Where one variable's value is, as a machine that joined gets it or one lost it. */
  putSealedOn(tool: CodingToolId, name: string, on: ClaudeSealedOn[]): void {
    const k = this.get(tool);
    if (k === undefined || !k.variables.includes(name)) return;
    const variables = k.variables.map((n) => ({ name: n, sealedOn: n === name ? on : (k.sealedOn[n] ?? []) }));
    this.hub.db.conn.query("UPDATE tool_options SET variables = ? WHERE tool = ?").run(JSON.stringify(variables), tool);
  }

  /** One change on the machines at a time: what a link brings is never older than a save under way. */
  inTurn<T>(run: () => Promise<T>): Promise<T> {
    const next = this.last.then(run, run);
    this.last = next.catch(() => {});
    return next;
  }
}

export const toolOptions = (hub: Hub): ToolOptionsStore => hub.area("tool_options", (h) => new ToolOptionsStore(h));

export const changed = (hub: Hub, tool: CodingToolId, summary: string): void => {
  events(hub).append({ at: isoMs(hub.clock.now()), type: "tool_options.changed", summary, data: { tool } });
};

/** The machines that run agents. */
export const agentMachines = (hub: Hub): string[] =>
  store(hub)
    .machinesList()
    .filter((m) => m.agentsMac !== true)
    .map((m) => m.machineId);

/** Brings every tool's options to those of `machines` that are online; what didn't take them, in words. */
export async function bring(hub: Hub, machines: readonly string[]): Promise<string[]> {
  const tools = forMachine(toolOptions(hub).all());
  const said = await Promise.all(
    machines
      .filter((m) => linked(hub, m))
      .map(async (m) => {
        if (!nodeCan(hub, m, CAP_TOOL_OPTIONS)) return tools.length === 0 ? [] : [`fleetd on ${m} is too old to use them: update it.`];
        try {
          await sessionCall(hub, m, { op: "tool_options", tools });
          return [];
        } catch (e) {
          return [`${m} didn't take them: ${(e as Error).message}`];
        }
      }),
  );
  return said.flat();
}
