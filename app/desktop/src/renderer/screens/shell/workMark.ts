// The workspace switcher needs the mark before its menu opens.
import type { SlotHosted } from "../../../shared/contracts";
import { useData, useHub, useSeveralHubs, useToolQuery } from "../../src/data/react";
import { selectMachines } from "../../src/data/selectors";
import { onWeb } from "../../src/web";
import { useShownYet } from "../../ui";
import { useServes, useSettledAdministers } from "../admin/role";
import { hostedLine, machinesLine, setupLine, workMark, type HubMark, type MenuMachine } from "./youMenu";

const noInput = {};

/** This hub's machines as the menu reads them; undefined until they are known. */
const useMenuMachines = (): readonly MenuMachine[] | undefined => useData(selectMachines)?.map((m) => m.machine);

/** The connected hosted providers as the slot board pushes them: their live count and trouble. */
const useHosted = (): readonly SlotHosted[] | undefined => useData((s) => (s.live.slots ?? s.slots)?.hosted);

/** How many of the hub's required setup steps are left, for an admin; 0 for anyone else and a hub before setup steps. */
const useSetupLeft = (admin: boolean): number => {
  const served = useServes("setup_list");
  const shown = useShownYet(5_000);
  const steps = admin && served;
  const setup = useToolQuery("setup_list", noInput, { enabled: steps && shown });
  return steps ? (setup.data?.requiredLeft ?? 0) : 0;
};

/** What the hub in scope says of its machines and setup, and to whom. */
export const useWork = () => {
  const self = useHub();
  const several = useSeveralHubs();
  const admin = useSettledAdministers();
  // A team on the web is named by its label even alone: its address is fleetd cloud's, not a host of yours.
  return { label: several || onWeb() ? self.label : null, admin, machines: useMenuMachines(), hosted: useHosted(), setupLeft: useSetupLeft(admin) };
};

/** What else marks your avatar for the hub in scope, while it answers: a machine that needs someone, then setup steps left. */
export const useWorkMark = (): HubMark | null => {
  const { label, admin, machines, hosted, setupLeft } = useWork();
  const live = useData((s) => s.hub.phase === "live");
  return live ? workMark([hostedLine(machines, hosted, admin), machinesLine(machines, admin), setupLine(setupLeft, admin)], label) : null;
};
