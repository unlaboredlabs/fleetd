// `inbox_set`, `inbox_list`, `inbox_answer` and `inbox_undo`: a person's own inbox, from their own devices.
import type { ProjectRef } from "../../shared/contracts.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { me } from "../sidebar_order/store.ts";
import { store } from "../store/hub_store.ts";
import { inbox, unknownBot } from "./index.ts";
import { notAPerson } from "./rules.ts";

function person(hub: Hub, caller: Caller): string {
  const id = me(hub, caller);
  if (id === undefined) throw notAPerson();
  return id;
}

/** The caller, who can reach the bot: to anyone else it doesn't exist. */
function inBot(hub: Hub, caller: Caller, r: ProjectRef): string {
  const id = person(hub, caller);
  if (!allows(caller, "read", r.machineId) || !store(hub).projectGet(r)) throw unknownBot(r);
  return id;
}

export function register(tools: Registry): void {
  tools.add("inbox_set", (hub, caller, { on }) => {
    inbox(hub).set(person(hub, caller), on);
    return { on };
  });

  tools.add("inbox_list", (hub, caller, { projectRef }) => ({ items: inbox(hub).list(projectRef, inBot(hub, caller, projectRef)) }));

  tools.add("inbox_answer", (hub, caller, input) => {
    const id = inBot(hub, caller, input.projectRef);
    requireRole(caller, "operate", input.projectRef.machineId);
    return inbox(hub).answer(caller, id, input);
  });

  tools.add("inbox_undo", (hub, caller, input) => {
    const id = inBot(hub, caller, input.projectRef);
    requireRole(caller, "operate", input.projectRef.machineId);
    return inbox(hub).undo(input.projectRef, id, input.id, input.clientRequestId);
  });
}
