// What was typed for a coding tool, over what is saved: what is wrong with it, and when to say so. The rules are the
// hub's own (shared/toolOptions.ts), so what may be typed here may be saved there.
import type { ToolOptionsEntry } from "../../../../shared/contracts";
import { isCodingTool, readFlags, variableProblem, variablesProblem } from "../../../../shared/toolOptions";

/** One variable's row. `saved`: the workspace has its value, so an empty one keeps it. */
export type Row = { readonly id: number; readonly name: string; readonly value: string; readonly saved: boolean };
/** `from`: what was saved when typing began, so a change by someone else since is seen. */
export type Draft = { readonly from: string; readonly flags: string; readonly variables: readonly Row[] };

export const savedAs = (entry: ToolOptionsEntry): string => JSON.stringify([entry.flags, entry.variables.map((v) => v.name)]);

export const draftOf = (entry: ToolOptionsEntry): Draft => ({ from: savedAs(entry), flags: entry.flags, variables: entry.variables.map((v, id) => ({ id, name: v.name, value: "", saved: true })) });

const untouched = (row: Row): boolean => !row.saved && row.name === "" && row.value === "";

/** `draft` without the rows nothing was typed in; null when that leaves what is saved. */
export function changed(draft: Draft, entry: ToolOptionsEntry): Draft | null {
  const variables = draft.variables.filter((r) => !untouched(r));
  const same = draft.flags.trim() === entry.flags && variables.length === entry.variables.length && variables.every((r, i) => r.saved && r.value === "" && r.name === entry.variables[i]?.name);
  return same ? null : { ...draft, variables };
}

export type Problems = { readonly flags?: string | undefined; readonly rows: ReadonlyMap<number, string>; readonly variables?: string | undefined };
const NO_PROBLEMS: Problems = { rows: new Map() };

/**
 * What is wrong with `draft`. While typing, only what more typing can't mend: a flag or a name that is fleetd's own.
 * `all`, once it is left or saved: a quote left open, a word no flag takes and a missing value too.
 */
export function problemsOf(entry: ToolOptionsEntry, draft: Draft, all: { readonly flags: boolean; readonly rows: boolean }): Problems {
  if (!isCodingTool(entry.tool)) return NO_PROBLEMS;
  const read = readFlags(entry.tool, draft.flags);
  const wrong = "problem" in read ? read.problem : undefined;
  const flags = wrong !== undefined && (all.flags || !["", "-", "--"].includes(wrong.what)) ? wrong.text : undefined;
  const rows = new Map<number, string>();
  const typed = draft.variables.filter((r) => !untouched(r));
  for (const [i, row] of typed.entries()) {
    const twice = typed.slice(0, i).some((r) => r.name === row.name);
    const text =
      row.name === "" ? (all.rows ? "Type its name, or remove it." : undefined) : (variableProblem(row.name)?.text ?? (twice ? `${row.name} is there twice.` : all.rows && !row.saved && row.value === "" ? "Type its value, or remove it." : undefined));
    if (text !== undefined) rows.set(row.id, text);
  }
  const many = rows.size === 0 ? variablesProblem(typed.map((r) => r.name))?.text : undefined;
  return { flags, rows, ...(many === undefined || typed.some((r) => r.name === "") ? {} : { variables: many }) };
}

export const wrongAt = (p: Problems): boolean => p.flags !== undefined || p.rows.size > 0 || p.variables !== undefined;

/** How many of a tool's flags and variables it starts without, on any computer. */
export const leftOut = (entry: ToolOptionsEntry): number => new Set(entry.dropped?.flatMap((d) => d.names)).size;

/** "2 flags, 1 variable"; "None" for neither. */
export function countOf(entry: ToolOptionsEntry): string {
  const read = isCodingTool(entry.tool) ? readFlags(entry.tool, entry.flags) : undefined;
  const flags = read === undefined || "problem" in read ? (entry.flags === "" ? 0 : undefined) : read.flags.length;
  const some = (n: number, what: string) => (n === 0 ? [] : [`${String(n)} ${what}${n === 1 ? "" : "s"}`]);
  const said = [...(flags === undefined ? ["Flags"] : some(flags, "flag")), ...some(entry.variables.length, "variable")];
  return said.length === 0 ? "None" : said.join(", ");
}

export const listed = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`);
