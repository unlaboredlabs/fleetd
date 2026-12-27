// The flags and variables an owner or admin gave each coding tool (the hub's hub/tool_options/index.ts), in
// `tool_options`. What may be typed and what is shown is the hub's own `fleetd/hub/tool_options/rules`; here the rows
// are read into its shapes. No value is here, only which machines hold it: those for fleetd's computers are kept apart
// by whoever runs them, and ../vault/secret_spread.ts brings the others to the team's own machines.
import type { ClaudeSealedOn, PersonRef } from "fleetd/contracts";
import type { LastStart, OptionsRow } from "fleetd/hub/tool_options/rules";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import type { CodingToolId, ToolProof } from "fleetd/shared/tool_options";
import { append, type Tx } from "../area.ts";

export type Kept = OptionsRow & { sealedOn: Record<string, ClaudeSealedOn[]>; proofs: ToolProof[] };
type Raw = { tool: string; flags: string; variables: string; starts: string; proofs: string; updated_at: string };
type Variable = { name: string; sealedOn: ClaudeSealedOn[] };
/** How many programs' proofs are kept of each tool: the version most computers have, and one some still have. */
const PROOFS_KEPT = 4;

/** Every tool's options, or `tool`'s, without the machines removed since; with `lock`, held until the transaction ends. */
async function read(tx: Tx, tool?: string, lock = false): Promise<Kept[]> {
  const rows = await tx<Raw[]>`select tool, flags, variables, starts, proofs, updated_at from tool_options ${tool === undefined ? tx`` : tx`where tool = ${tool}`} order by tool collate "C" ${lock ? tx`for update` : tx``}`;
  if (rows.length === 0) return [];
  const machines = new Set((await tx<{ machine_id: string }[]>`select machine_id from machines`).map((m) => m.machine_id));
  return rows.map((r) => {
    const variables = JSON.parse(r.variables) as Variable[];
    return {
      tool: r.tool as CodingToolId,
      flags: r.flags,
      variables: variables.map((v) => v.name),
      sealedOn: Object.fromEntries(variables.map((v) => [v.name, v.sealedOn.filter((s) => machines.has(s.machineId))])),
      starts: (JSON.parse(r.starts) as LastStart[]).filter((s) => machines.has(s.machineId)),
      proofs: JSON.parse(r.proofs) as ToolProof[],
      updatedAt: r.updated_at,
    };
  });
}

export const toolOptions = (tx: Tx): Promise<Kept[]> => read(tx);
export const toolOption = async (tx: Tx, tool: string, lock = false): Promise<Kept | undefined> => (await read(tx, tool, lock))[0];

const variablesOf = (k: Pick<Kept, "variables" | "sealedOn">) => JSON.stringify(k.variables.map((name): Variable => ({ name, sealedOn: k.sealedOn[name] ?? [] })));

/** Saves `k` in place of the options read at `was` (undefined: there were none). False: they changed since. */
export async function putToolOptions(tx: Tx, k: Omit<Kept, "starts" | "proofs">, was: string | undefined, by: PersonRef): Promise<boolean> {
  const as = [variablesOf(k), JSON.stringify(by)] as const;
  const empty = k.flags === "" && k.variables.length === 0;
  if (was === undefined) {
    if (empty) return (await toolOption(tx, k.tool)) === undefined;
    return (await tx`insert into tool_options (tool, flags, variables, updated_at, updated_by) values (${k.tool}, ${k.flags}, ${as[0]}, ${k.updatedAt}, ${as[1]}) on conflict do nothing returning tool`).length > 0;
  }
  const rows = empty
    ? await tx`delete from tool_options where tool = ${k.tool} and updated_at = ${was} returning tool`
    : await tx`update tool_options set flags = ${k.flags}, variables = ${as[0]}, starts = '[]', updated_at = ${k.updatedAt}, updated_by = ${as[1]} where tool = ${k.tool} and updated_at = ${was} returning tool`;
  return rows.length > 0;
}

/** Where one variable's value is, as a machine that joined gets it or one lost it. */
export async function putSealedOn(tx: Tx, k: Kept, name: string, on: ClaudeSealedOn[]): Promise<void> {
  k.sealedOn[name] = on;
  await tx`update tool_options set variables = ${variablesOf(k)} where tool = ${k.tool}`;
}

/** `m` has no value of `name`, or an old one. True: there is one now, to bring it. */
export async function forgotten(tx: Tx, tool: CodingToolId, name: string, m: string): Promise<boolean> {
  const now = await toolOption(tx, tool, true);
  const on = now?.sealedOn[name] ?? [];
  if (now === undefined || on.length === 0) return false;
  if (on.some((x) => x.machineId === m)) await putSealedOn(tx, now, name, on.filter((x) => x.machineId !== m));
  return true;
}

/** Keeps what a program on fleetd's computers took of the options read at `updatedAt`, beside those of others. */
export async function putProof(tx: Tx, tool: CodingToolId, updatedAt: string, proof: ToolProof): Promise<void> {
  const now = await toolOption(tx, tool, true);
  if (now?.updatedAt !== updatedAt) return;
  const proofs = [proof, ...now.proofs.filter((p) => p.key !== proof.key)].slice(0, PROOFS_KEPT);
  await tx`update tool_options set proofs = ${JSON.stringify(proofs)} where tool = ${tool}`;
}

/** Every device reads the options again; the line names the tool alone. */
export const optionsChanged = (tx: Tx, clock: Clock, tool: CodingToolId, summary: string): Promise<void> =>
  append(tx, clock, { at: isoMs(clock.now()), type: "tool_options.changed", summary, data: { tool } });
