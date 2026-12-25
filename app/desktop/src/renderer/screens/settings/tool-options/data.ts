// What Flags and variables reads and writes (`tool_options_get`, `tool_options_set`). A variable's value goes through the
// app's main process, which seals it to each machine (secret.toolOptions); nothing reads one back.
import { useCallback } from "react";
import type { ToolOptionsEntry, ToolOptionsGetOutput, ToolOptionsSetOutput } from "../../../../shared/contracts";
import { CallError } from "../../../src/data/queries";
import { useData, useDataLayer, useHub, useToolQuery } from "../../../src/data/react";
import { CLOUD_NOT_READY, useMachines } from "../claudeParts";
import { useLive } from "../hub";
import type { Draft } from "./model";

const noInput = {};
const NONE: readonly ToolOptionsEntry[] = [];

/** Whether this workspace gives its coding tools flags and variables; one that doesn't has no page for them. */
export const useServesOptions = (): boolean => useData((s) => s.features.includes("tool_options"));

export function useToolOptions(served: boolean): { tools: readonly ToolOptionsEntry[]; canEdit: boolean; error: unknown } {
  const read = useToolQuery("tool_options_get", noInput, { enabled: useLive() && served });
  return { tools: read.data?.tools ?? NONE, canEdit: read.data?.canEdit === true, error: read.error ?? undefined };
}

/** Saves a tool's flags and variables once the tool started with them; `failure`: what it said when it didn't. */
export function useSaveOptions(): (tool: string, draft: Pick<Draft, "flags" | "variables">) => Promise<ToolOptionsSetOutput> {
  const layer = useDataLayer();
  const cloud = useHub().cloud === true;
  const { boxes } = useMachines();
  return useCallback(
    async (tool, { flags, variables }) => {
      if (cloud && boxes.length === 0 && variables.some((v) => v.value !== "")) throw new Error(CLOUD_NOT_READY);
      const out = await window.fleetd.secret.toolOptions(layer.hub, { tool, flags: flags.trim(), variables: variables.map(({ name, value }) => ({ name, ...(value === "" ? {} : { value }) })), boxes });
      if (!out.ok) throw new CallError(out.error);
      const result = out.output as ToolOptionsSetOutput;
      layer.queryClient.setQueryData<ToolOptionsGetOutput>(layer.toolQuery("tool_options_get", noInput).queryKey, (was) => (was === undefined ? was : { ...was, tools: was.tools.map((t) => (t.tool === tool ? result.tool : t)) }));
      return result;
    },
    [layer, cloud, boxes],
  );
}
