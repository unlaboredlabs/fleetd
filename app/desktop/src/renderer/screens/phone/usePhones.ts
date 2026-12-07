// The Macs in the workspace whose real iPhone agents may borrow (machine_roles' `phone.on`): the panel reads it to show
// the Phone tab, and the open tab reads it again every few seconds for who holds the phone, which the Mac says in its
// heartbeat with no event.
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { MachineRolesEntry } from "../../../shared/contracts";
import { useData, useDataLayer } from "../../src/data/react";
import { phoneMacs } from "./model";

const noInput = {};

export function usePhoneMacs(every?: number): readonly MachineRolesEntry[] | undefined {
  const layer = useDataLayer();
  const fresh = useData((d) => d.fresh);
  const q = useQuery({ ...layer.toolQuery("machine_roles", noInput), enabled: fresh, ...(every === undefined ? {} : { refetchInterval: every }) });
  return useMemo(() => (q.data === undefined ? undefined : phoneMacs((q.data as { machines?: readonly MachineRolesEntry[] }).machines)), [q.data]);
}
