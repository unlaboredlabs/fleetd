// The flags and variables of the coding tools over plain rows: what may be saved, how it is shown, and what a start says
// of it. The hub (./index.ts, ./tools.ts) and fleetd cloud (`fleetd/hub/tool_options/rules`) read their own tables into
// these rows and share the rest. No store, no network, no value.
import type { ClaudeSeal, ToolOptionsEntry, ToolOptionsSetInput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import {
  CODING_TOOLS,
  type CodingToolId,
  codingToolName,
  flagName,
  isCodingTool,
  readFlags,
  splitFlags,
  type ToolFlag,
  type ToolOptions,
  type ToolOptionsStart,
  variablesProblem,
} from "../../shared/tool_options.ts";

export const OPTIONS_PAGE = "Settings › AI & models › Flags and variables";

/** What a machine's last start left out, by name; none when it took them all. */
export type LastStart = { machineId: string; names: string[]; at: string };
/** One tool's options as they are kept. */
export type OptionsRow = { tool: CodingToolId; flags: string; variables: string[]; starts: LastStart[]; updatedAt: string };

export const notAdmin = () => new ToolError("forbidden", "Only the workspace's owners and admins change the coding tools' flags and variables.", `Ask an owner or admin; they change them in ${OPTIONS_PAGE}.`);

export type Wanted = { tool: CodingToolId; line: string; flags: ToolFlag[]; variables: { name: string; sealed?: ClaudeSeal[] }[] };

/** What a save asks for, once nothing in it is fleetd's own and each variable has a value; `held`: those with one. */
export function wanted(input: ToolOptionsSetInput, held: (tool: CodingToolId, name: string) => boolean): Wanted {
  const { tool } = input;
  if (!isCodingTool(tool)) throw new ToolError("invalid", "fleetd runs no coding tool by that name.", `Name one of ${CODING_TOOLS.map((t) => t.id).join(", ")}.`);
  const line = input.flags.trim();
  const read = readFlags(tool, line);
  if ("problem" in read) throw new ToolError("invalid", read.problem.text, "Nothing was saved.");
  const problem = variablesProblem(input.variables.map((v) => v.name));
  if (problem !== undefined) throw new ToolError("invalid", problem.text, "Nothing was saved.");
  const empty = input.variables.find((v) => (v.sealed === undefined ? !held(tool, v.name) : v.sealed.length === 0));
  if (empty !== undefined) throw new ToolError("invalid", `${empty.name} has no value.`, "Type its value, or remove it.");
  return { tool, line, flags: read.flags, variables: input.variables.map((v) => ({ name: v.name, ...(v.sealed === undefined ? {} : { sealed: v.sealed }) })) };
}

const flagsOf = (row: OptionsRow): ToolFlag[] => {
  const read = splitFlags(row.flags);
  return "flags" in read ? read.flags : [];
};

/** Every tool's options as a machine keeps them. */
export const forMachine = (rows: readonly OptionsRow[]): ToolOptions[] => rows.map((r) => ({ tool: r.tool, flags: flagsOf(r), variables: r.variables }));

/** Every tool fleetd runs, as Settings lists them. `missing`: the machines without a variable's value. */
export const entriesOf = (rows: readonly OptionsRow[], missing: (tool: CodingToolId, name: string) => string[] = () => []): ToolOptionsEntry[] =>
  CODING_TOOLS.map(({ id, name }) => {
    const row = rows.find((r) => r.tool === id);
    const dropped = row?.starts.filter((s) => s.names.length > 0) ?? [];
    return {
      tool: id,
      name,
      flags: row?.flags ?? "",
      variables: (row?.variables ?? []).map((v) => {
        const on = missing(id, v);
        return { name: v, ...(on.length === 0 ? {} : { missingOn: on }) };
      }),
      ...(dropped.length === 0 ? {} : { dropped }),
    };
  });

const listed = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** What `start` on `machineId` changes in `row`: its last starts, and the line people read when it left out something no
 * machine had before. Undefined for a start from before the options were saved, an older one than is known, or no news. */
export function afterStart(row: OptionsRow, machineId: string, start: ToolOptionsStart): { starts: LastStart[]; news: boolean; line?: string } | undefined {
  const known = row.starts.find((s) => s.machineId === machineId);
  if (Date.parse(start.at) <= Math.max(Date.parse(row.updatedAt), known === undefined ? 0 : Date.parse(known.at))) return undefined;
  const now = new Set([...flagsOf(row).map(([word]) => flagName(word!)), ...row.variables]);
  const names = start.dropped.filter((n) => now.has(n));
  const news = names.join("\n") !== (known?.names ?? []).join("\n");
  if (known !== undefined && !news) return undefined;
  const said = new Set(row.starts.flatMap((s) => s.names));
  const fresh = names.filter((n) => !said.has(n));
  const tool = codingToolName(row.tool);
  return {
    starts: [...row.starts.filter((s) => s.machineId !== machineId), { machineId, names, at: start.at }],
    news,
    ...(fresh.length === 0 ? {} : { line: `${tool} no longer takes ${listed(fresh)}, so it starts without ${fresh.length === 1 ? "it" : "them"}. Change it in ${OPTIONS_PAGE}.` }),
  };
}

/** What a save says once it is done; `problems`: the machines that didn't take it. */
export const savedNext = (want: Wanted, problems: readonly string[] = []): string => {
  const tool = codingToolName(want.tool);
  const said = want.flags.length + want.variables.length === 0 ? `${tool} starts with fleetd's own flags and variables alone.` : `${tool} started with them. Each session uses them from its next start.`;
  return [said, ...problems].join(" ");
};
