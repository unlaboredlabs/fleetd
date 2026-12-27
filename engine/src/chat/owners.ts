// `refKey` is the hub's `project_key`, `machine/project`, as the requests table keys a project.
import type { ProjectRef } from "fleetd/contracts";

export const refKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;
