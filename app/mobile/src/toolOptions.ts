// Settings › Flags and variables on the phone: which coding tools have any, and what one started without. Typing them
// stays on the desktop and the web, where a line of flags fits and the tool's answer can be read beside it.
import type { ToolOptionsEntry } from "../../desktop/src/shared/contracts";
import { listed, toolOptionsCount } from "./desktop";

export type ToolOptionRow = { readonly tool: string; readonly name: string; readonly detail: string; readonly left: boolean };

export function toolOptionRows(tools: readonly ToolOptionsEntry[]): ToolOptionRow[] {
  return tools.flatMap((t) => {
    if (t.flags === "" && t.variables.length === 0) return [];
    const names = [...new Set(t.dropped?.flatMap((d) => d.names))];
    const all = [t.flags, ...t.variables.map((v) => v.name)].filter((x) => x !== "");
    const detail = names.length > 0 ? `${toolOptionsCount(t)}. Starts without ${listed(names)}` : all.join("\n");
    return [{ tool: t.tool, name: t.name, detail, left: names.length > 0 }];
  });
}
