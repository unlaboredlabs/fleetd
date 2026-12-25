// Settings › AI & models › Flags and variables: the command-line flags and environment variables fleetd starts each
// coding tool with beside its own. Owners and admins change them; everyone reads them, never a variable's value. The app
// seals a value to each machine, as it does the providers' keys, and one machine starts the tool with all of it before
// anything is saved. What may be typed: ../../shared/tool_options.ts; what is shown: ./rules.ts.
import type { ToolOptionsEntry } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_TOOL_OPTIONS } from "../../shared/node_link.ts";
import { type CodingToolId, codingToolName } from "../../shared/tool_options.ts";
import { readable, requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { administrator, refOf } from "../claude_accounts/people.ts";
import { checkSeals } from "../claude_accounts/setup.ts";
import { spread } from "../claude_accounts/spread.ts";
import { forgetSecret, type NodeSecret, relaySecret } from "../claude_accounts/tools.ts";
import { linked, nodeCan, offline, sessionCall } from "../link/node_port.ts";
import { isoMs } from "../store/time.ts";
import { agentMachines, bring, changed, type Kept, toolOptions } from "./index.ts";
import { entriesOf, notAdmin, savedNext, type Wanted, wanted } from "./rules.ts";

const tooOld = (m: string) => new ToolError("invalid", `fleetd on ${m} is too old to start a coding tool with flags and variables of yours.`, `Update fleetd on ${m} and restart its node.`);

const secretOf = (tool: CodingToolId, name: string): NodeSecret => ({
  call: (set) => ({ op: "tool_variable", tool, name, ...(set === undefined ? {} : { set }) }),
  ready: (hub, m) => {
    if (!linked(hub, m)) throw offline(m);
    if (!nodeCan(hub, m, CAP_TOOL_OPTIONS)) throw tooOld(m);
  },
});

function shown(hub: Hub, caller: Caller): ToolOptionsEntry[] {
  const rows = toolOptions(hub).all();
  const machines = agentMachines(hub).filter((m) => readable(caller, m));
  const missing = (tool: CodingToolId, name: string) => {
    const on = rows.find((r) => r.tool === tool)?.sealedOn[name] ?? [];
    return machines.filter((m) => !on.some((x) => x.machineId === m));
  };
  return entriesOf(rows.map((r) => ({ ...r, starts: r.starts.filter((s) => readable(caller, s.machineId)) })), missing);
}

/** One real start with `want`, on a machine that has every value: why it failed, or nothing. */
async function tryOne(hub: Hub, want: Wanted, saved: Kept | undefined): Promise<string | undefined> {
  const tool = codingToolName(want.tool);
  const online = agentMachines(hub).filter((m) => linked(hub, m));
  if (online.length === 0) throw new ToolError("machine_offline", `No machine is online to start ${tool} with them.`, "Start fleetd on a machine, then save again.");
  const able = online.filter((m) => nodeCan(hub, m, CAP_TOOL_OPTIONS));
  if (able.length === 0) throw tooOld(online[0]!);
  const machines = able.filter((m) => want.variables.every((v) => (v.sealed ?? saved?.sealedOn[v.name] ?? []).some((x) => x.machineId === m)));
  if (machines.length === 0) throw new ToolError("machine_offline", "No machine online has the value of every variable.", "Start the machine that has them, or type the values again.");
  let failure: string | undefined;
  for (const m of machines) {
    const variables = want.variables.map(({ name, sealed }) => {
      const seal = sealed?.find((x) => x.machineId === m);
      return { name, ...(seal === undefined ? {} : { sealed: seal.sealed }) };
    });
    const out = await sessionCall(hub, m, { op: "tool_try", tool: want.tool, flags: want.flags, variables });
    if (out.kind !== "tool_tried") throw new ToolError("failed", `${m} couldn't start ${tool}.`, "Try again.");
    failure = typeof out.failure === "string" ? out.failure : undefined;
    if (out.notHere !== true) break;
  }
  return failure;
}

export function register(tools: Registry): void {
  tools.add("tool_options_get", (hub, caller) => {
    requireRole(caller, "read");
    return { canEdit: administrator(hub, caller) !== undefined, tools: shown(hub, caller) };
  });

  tools.add("tool_options_set", async (hub, caller, input) => {
    const by = administrator(hub, caller);
    if (by === undefined) throw notAdmin();
    const s = toolOptions(hub);
    const saved = s.get(input.tool);
    const want = wanted(input, (_tool, name) => (saved?.sealedOn[name]?.length ?? 0) > 0);
    for (const v of want.variables) if (v.sealed !== undefined) checkSeals(v.sealed);
    const entry = () => shown(hub, caller).find((t) => t.tool === want.tool)!;
    if (want.flags.length + want.variables.length > 0) {
      const failure = await tryOne(hub, want, saved);
      if (failure !== undefined) return { tool: entry(), failure, next: "Nothing was saved." };
    }
    return await s.inTurn(async () => {
      const still = s.get(want.tool);
      if (still?.updatedAt !== saved?.updatedAt) throw new ToolError("invalid", `${codingToolName(want.tool)}'s flags and variables were changed while it was tried.`, "Look at them again, then save.");
      const problems: string[] = [];
      const sealedOn: Kept["sealedOn"] = {};
      const held = (name: string) => still?.sealedOn[name] ?? [];
      const typed = want.variables.filter((v) => v.sealed !== undefined);
      for (const v of want.variables) if (v.sealed === undefined) sealedOn[v.name] = held(v.name);
      for (const v of typed) {
        // The value held before stays on the machines until the new one is on one of them.
        const [on, wrong] = await relaySecret(hub, secretOf(want.tool, v.name), v.sealed!, undefined, []);
        if (on.length === 0) {
          // Those that did land replaced what the saved options have: they are where that is now, or go with no name.
          for (const { name } of typed) {
            const landed = sealedOn[name];
            if (landed === undefined) continue;
            if (still?.variables.includes(name)) s.putSealedOn(want.tool, name, landed);
            else await forgetSecret(hub, secretOf(want.tool, name), landed.map((x) => x.machineId));
          }
          void spread(hub);
          throw new ToolError("machine_offline", `No machine kept the value of ${v.name}, so nothing was saved. ${wrong.join(" ")}`, "Try again.");
        }
        sealedOn[v.name] = on;
        problems.push(...wrong);
      }
      for (const v of typed) {
        const now = new Set(sealedOn[v.name]!.map((x) => x.machineId));
        await forgetSecret(hub, secretOf(want.tool, v.name), held(v.name).map((x) => x.machineId).filter((m) => !now.has(m)));
      }
      s.put({ tool: want.tool, flags: want.line, variables: want.variables.map((v) => v.name), sealedOn, starts: [], updatedAt: isoMs(hub.clock.now()) }, refOf(by));
      problems.push(...(await bring(hub, agentMachines(hub))));
      changed(hub, want.tool, `Changed the flags and variables of ${codingToolName(want.tool)}`);
      void spread(hub);
      return { tool: entry(), next: savedNext(want, [...new Set(problems)]) };
    });
  });
}
