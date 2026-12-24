// The orders board and status name every bot. Which bots an event concerns, and one bot's part put into the whole
// answer, so an app reads again only what changed.
import { dataField, type HubEvent, type OrderCard, type ProjectRef, type ProjectStatusRow } from "./contracts";

/** The most bots read one by one; past that one read of every bot costs less. */
export const BOTS_EACH = 3;

const key = (r: ProjectRef): string => `${r.machineId}/${r.projectId}`;

/** The orders an event is about: `data.workstreamId`, plus `data.workstreamIds` (a lead woken for several). */
export const ordersNamed = (event: HubEvent): readonly string[] => {
  const one = dataField(event, "workstreamId");
  const data: unknown = event.data;
  const many: unknown = typeof data === "object" && data !== null ? (data as Record<string, unknown>)["workstreamIds"] : undefined;
  const ids = Array.isArray(many) ? many.filter((w): w is string => typeof w === "string") : [];
  return [...new Set(one === undefined ? ids : [one, ...ids])];
};

/** Events of a change (a PR), which can show on cards of orders and bots other than its own. */
const OF_A_CHANGE = ["change.", "pr.", "review."];

/**
 * The bots ("machineId/projectId", as `projects` is keyed) whose cards or status row `event` may change: its own, its
 * orders', and for a change every bot a card of which shows that PR or the agent that wrote it. Undefined when that
 * isn't known: every bot is read then.
 */
export const botsOf = (event: HubEvent, projects: Readonly<Record<string, unknown>>, orders: readonly OrderCard[]): readonly string[] | undefined => {
  const out = new Set<string>();
  const named = ordersNamed(event);
  // An order no card shows may be any bot's, unless the event says whose.
  let lost = named.length === 0;
  for (const id of named) {
    const card = orders.find((o) => o.workstreamId === id);
    if (card === undefined) lost = true;
    else out.add(key(card.projectRef));
  }
  const { machineId, projectId } = event;
  if (projectId !== undefined) {
    const own = machineId === undefined ? undefined : key({ machineId, projectId });
    // An event of a session names the computer it ran on, which need not be its bot's.
    const its = own !== undefined && own in projects ? [own] : Object.keys(projects).filter((k) => k.endsWith(`/${projectId}`));
    if (its.length === 1) {
      out.add(its[0] ?? "");
      lost = false;
    }
  }
  if (lost) return undefined;
  if (OF_A_CHANGE.some((p) => event.type.startsWith(p))) {
    const change = dataField(event, "changeId");
    const task = dataField(event, "taskId");
    for (const card of orders) {
      if (card.prs.some((p) => p.changeId === change) || card.lanes.some((l) => (task !== undefined && l.taskId === task) || (l.pr !== undefined && l.pr.changeId === change))) out.add(key(card.projectRef));
    }
  }
  return [...out];
};

/** The board's cards with one bot's replaced, where they stood, by a newer read of it alone. */
export const withBotOrders = (orders: readonly OrderCard[], bot: string, now: readonly OrderCard[]): OrderCard[] => {
  const at = orders.findIndex((o) => key(o.projectRef) === bot);
  const others = (o: OrderCard): boolean => key(o.projectRef) !== bot;
  return at < 0 ? [...orders, ...now] : [...orders.slice(0, at), ...now, ...orders.slice(at).filter(others)];
};

/** Status's rows with one bot's replaced by a newer read of it alone. */
export const withBotRow = (rows: readonly ProjectStatusRow[], bot: string, now: ProjectStatusRow | undefined): ProjectStatusRow[] => {
  if (now === undefined) return [...rows];
  return rows.some((r) => key(r.projectRef) === bot) ? rows.map((r) => (key(r.projectRef) === bot ? now : r)) : [...rows, now];
};
