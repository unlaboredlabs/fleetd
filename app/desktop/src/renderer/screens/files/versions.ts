// Which version of its file an attachment is: a corrected file sent again is one file with versions (artifacts_list).
// Apart from the pages that show files, as a chat's own card reads it on the first load.
import type { ProjectRef } from "../../../shared/contracts";
import { useData, useToolQuery } from "../../src/data/react";

/** Whether the hub keeps a file's versions and lets a person remove one. */
export const useFileVersions = (): boolean => useData((st) => st.features.includes("file_versions"));

/** Which version of its file this one is, the first 1; undefined while the file has only one. */
export function useFileVersion(project: ProjectRef | undefined, attachmentId: string): number | undefined {
  const kept = useFileVersions();
  const list = useToolQuery("artifacts_list", { projectRef: project ?? { machineId: "", projectId: "" } }, { enabled: kept && project !== undefined });
  for (const file of list.data?.files ?? []) {
    const version = file.versions?.find((v) => v.attachmentId === attachmentId);
    if (version !== undefined) return version.version;
  }
  return undefined;
}
