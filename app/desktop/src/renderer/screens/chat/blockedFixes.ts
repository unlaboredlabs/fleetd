// What fixes a chat blocked for billing on fleetd's computers (no plan or credits, used up, the spend cap): Billing,
// and, while the workspace has no machine of its own, adding one, which runs its bots free. Only for an admin, who
// alone can do either; the hub's reason says the rest.
import { topLine } from "../../../shared/billing";
import { useData, useHub } from "../../src/data/react";
import { useBilling } from "../admin/billingQuery";
import { navigate } from "../shell/navigation";

export interface BlockedFixes {
  readonly onBilling?: (() => void) | undefined;
  readonly onAddMachine?: (() => void) | undefined;
}

/** `blocked`: the chat is blocked, and not by an offline machine; `admin`: the person may change Billing and Machines. */
export function useBlockedFixes(blocked: boolean, admin: boolean): BlockedFixes {
  const cloud = useHub().cloud === true;
  const own = useData((d) => Object.values(d.machines).some((m) => m.agentsMac !== true && m.runner !== true));
  const billing = useBilling(cloud && blocked && admin);
  if (!cloud || !blocked || !admin || billing.data === undefined || topLine(billing.data)?.tone !== "danger") return {};
  return {
    onBilling: () => navigate({ id: "settings", tab: "hub.billing" }),
    ...(own ? {} : { onAddMachine: () => navigate({ id: "settings", tab: "hub.machines" }) }),
  };
}
