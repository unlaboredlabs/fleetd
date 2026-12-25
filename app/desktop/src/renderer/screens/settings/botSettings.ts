// A bot's settings as Settings › Bots reads them: twice at once where the workspace serves `settings_quick`. The quick
// read (`machine: false`) answers from the workspace alone and shows every section at once; the full read also asks the
// bot's machine (its working copies, its computer image), which can take seconds, and fills in only what needs it.
// Without the feature (an older hub or cloud) it is the one full read, as before.
import { useCallback, useMemo } from "react";
import type { ProjectSettingsGetOutput, ProjectSettings, RepoName } from "../../../shared/contracts";
import { useData, useToolQuery } from "../../src/data/react";
import { useHubCall } from "./hub";

/** The workspace answers project_settings_get with `machine: false` at once. */
const QUICK_SETTINGS = "settings_quick";

/** The quick read's settings with what only the full read has: the machine's answer. */
function withMachine(quick: ProjectSettings, full: ProjectSettings): ProjectSettings {
  const settings: ProjectSettings = { ...quick };
  if (full.worktrees !== undefined) settings.worktrees = full.worktrees;
  if (full.worktreesUnknown !== undefined) settings.worktreesUnknown = full.worktreesUnknown;
  if (full.image !== undefined) settings.image = full.image;
  // A sign-in its machine still keeps from before counts too.
  if (full.signinsKept === true) settings.signinsKept = true;
  return settings;
}

/**
 * The newer of the two answers; when the quick one is newer (a save read both again and the machine is still to
 * answer), with what only the machine says from the full one, which is the newest known of it.
 */
export function mergeSettings(
  quick: { data: ProjectSettingsGetOutput | undefined; at: number },
  full: { data: ProjectSettingsGetOutput | undefined; at: number },
): ProjectSettingsGetOutput | undefined {
  if (quick.data === undefined) return full.data;
  if (full.data === undefined) return quick.data;
  if (full.at >= quick.at) return full.data;
  return { ...quick.data, settings: withMachine(quick.data.settings, full.data.settings) };
}

/** Reads one bot's settings from the hub now, for a save that must not write over what changed since the page read them. */
export function useReadSettings(): (ref: { machineId: string; projectId: string }) => Promise<ProjectSettings> {
  const served = useData((d) => d.features.includes(QUICK_SETTINGS));
  const hubCall = useHubCall();
  return useCallback(
    ({ machineId, projectId }) => hubCall("project_settings_get", { machineId, projectId, ...(served ? { machine: false } : {}) }).then((o) => o.settings),
    [served, hubCall],
  );
}

/**
 * One bot's settings (`repo`'s setup with `repo`). `data` shows as soon as either read answers; `machineAnswered` once
 * the full read has, so what only the machine says (Delete's working copies) is known. `refetch` reads it whole
 * again, the machine asked, for what must be fresh (Delete); `failed`, with the full read's `error`, once both failed.
 */
export function useBotSettings(ref: { machineId: string; projectId: string } | undefined, options: { repo?: RepoName; enabled?: boolean } = {}) {
  const served = useData((d) => d.features.includes(QUICK_SETTINGS));
  const enabled = (options.enabled ?? true) && ref !== undefined;
  const input = { machineId: ref?.machineId ?? "", projectId: ref?.projectId ?? "", ...(options.repo === undefined ? {} : { repo: options.repo }) };
  const quick = useToolQuery("project_settings_get", { ...input, machine: false }, { enabled: enabled && served });
  const full = useToolQuery("project_settings_get", input, { enabled });
  const data = useMemo(
    () => mergeSettings({ data: served ? quick.data : undefined, at: quick.dataUpdatedAt }, { data: full.data, at: full.dataUpdatedAt }),
    [served, quick.data, quick.dataUpdatedAt, full.data, full.dataUpdatedAt],
  );
  return {
    data,
    machineAnswered: full.data !== undefined,
    failed: data === undefined && full.isLoadingError && (!served || quick.isError),
    error: full.error,
    /** Both reads, as Try again after a failure. */
    retry: () => Promise.all([served ? quick.refetch() : undefined, full.refetch()]),
    refetch: full.refetch,
  };
}
