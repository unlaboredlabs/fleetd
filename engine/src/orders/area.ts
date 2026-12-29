// Orders, the checklist and the asks between projects (the hub's hub/orders, hub/checklist, and the asks of
// hub/project_lead): what the area serves. The board and an order are in ./board.ts, the names of many agents
// and orders at once in ./names.ts, the checklist in ./checklist.ts, the
// asks in ./asks.ts, and an order's life (open once per request, brief, close, stop) in ./workstreams.ts, which the
// lead's channel, a person's stop, the train and automations call. The bridge between projects (`project_message`,
// `factory_status`) is ./bridge.ts, and the lead calls on all of it, which the leads area
// dispatches, are ./lead_calls.ts `LEAD_CALLS`. What they read of other areas is ./sources.ts.
//
// The board's lanes show what each agent's thread is doing now, which only the instance holding its machine's socket
// knows (the leads area's ./activity.ts): the board is read once, in a transaction, and shown with the lanes followed
// here; when a shown lane's machine is held by another instance its parts are asked of that instance with no
// transaction open, and joined to what was read. One that is slow to answer isn't waited for while what it said a
// moment ago is known.
import type { ThreadRef } from "fleetd/contracts";
import { step } from "fleetd/shared/timing";
import { type Area, outside, type Service, type Tx } from "../area.ts";
import { activities, livesSoon } from "../leads/activity.ts";
import { links } from "../link/area.ts";
import { projectAsks } from "./asks.ts";
import { type LiveOf, orderGet, ordersBoard, type Read } from "./board.ts";
import { checklistGet, checklistRemove } from "./checklist.ts";
import { CHECKLIST_HISTORY, CHECKLIST_RECOVERY, FOLLOW_UP, planRules } from "./checklist_rules.ts";
import { INCIDENT_JOB, INCIDENTS } from "./incident.ts";
import { incidentCheck } from "./incident_job.ts";
import { namesGet } from "./names.ts";
import { each, everyBot } from "../seeing.ts";

const threadKey = (r: ThreadRef) => `${r.machineId}\u0000${r.threadId}`;

/**
 * A board or an order, read once: shown with the live parts of the lanes followed here, and again with those of the
 * lanes other instances follow once these answered, with no transaction open meanwhile.
 */
async function withLanes<T>(service: Service, team: string, read: (tx: Tx) => Promise<Read<T>>): Promise<T> {
  const { show, lanes } = await service.db.transaction(team, read);
  const isHere = (r: ThreadRef) => links(service).local(team, r.machineId);
  const here: LiveOf = (r) => (isHere(r) ? activities(service).live(team, r) : undefined);
  const first = show(here);
  const elsewhere = new Map(lanes(first).flatMap((r) => (isHere(r) ? [] : [[threadKey(r), r] as const])));
  if (elsewhere.size === 0) return first;
  // Their machines' holders found at once, each lane asked of its holder at once.
  const asked = await step("node", "lanes elsewhere", () => livesSoon(service, team, [...elsewhere.values()]));
  return asked.size === 0 ? first : show((r) => here(r) ?? asked.get(threadKey(r)));
}

export const area: Area = {
  name: "orders",
  abilities: [INCIDENTS, FOLLOW_UP, ...(planRules ? [CHECKLIST_HISTORY] : []), ...(planRules?.presentChecklist ? [CHECKLIST_RECOVERY] : [])],
  tools: {
    orders_board: outside<"orders_board">(({ caller, clock, team, service }, input) => withLanes(service, team, (tx) => ordersBoard(tx, caller, clock.now(), input))),
    order_get: outside<"order_get">(({ caller, clock, team, service }, input) => withLanes(service, team, (tx) => orderGet(tx, caller, clock.now(), input))),
    names_get: ({ tx, caller }, input) => namesGet(tx, caller, input),
    project_asks: ({ tx, caller }, input) => projectAsks(tx, caller, input),
    checklist_get: ({ tx, caller, clock }, input) => checklistGet(tx, caller, clock, input),
    checklist_remove: ({ tx, caller, clock }, input) => checklistRemove(tx, caller, clock, input),
  },
  // An urgent incident's check (./incident.ts).
  jobs: each(everyBot("an incident's check names its order alone, and which bot's that is has to be found"), { [INCIDENT_JOB]: incidentCheck }),
};
