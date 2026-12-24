// orders_board and order_get. The attachments and project_files come with
// the intake port.
import type { NameOf, Steer } from "../../shared/contracts.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Registry } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { register as registerIntake } from "../intake/tools.ts";
import { decisions } from "../ledger/decisions.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import {
  board,
  callerReadKey,
  DONE_LANES,
  join,
  leadLane,
  liveReadStamp,
  lookups,
  minWatchingUntil,
  ordersInScope,
  orderTasks,
  prefetchThreads,
  projectChanges,
} from "./index.ts";
import { TaskRecords } from "../tasks/records.ts";
import { shortTitle } from "./cards.ts";
import { leadGet, leadThread, openRequests } from "./sources.ts";
import { workstreamGet, workstreamsGet } from "./workstreams.ts";
import { ORDER_ASKS, ORDER_DECISIONS, ORDER_STEERS, trimmed, unknownOrder } from "./board.ts";

export { BOARD_MAX_BYTES, ORDER_ASKS, ORDER_DECISIONS, ORDER_STEERS, trimmed, unknownOrder } from "./board.ts";

type BoardCacheEntry = {
  builtAt: string;
  today: string;
  expiresAt: string | undefined;
  cards: ReturnType<typeof trimmed>["cards"];
  trains: ReturnType<typeof board>["trains"];
  truncated: boolean;
};
const boardCache = new WeakMap<Hub, { stamp: string; entries: Map<string, BoardCacheEntry> }>();
const BOARD_CACHE_MAX = 16;

/** An order's steers, newest first (hub/steer/store.rs `list`): read only, the steer area writes them. */
function steersOf(hub: Hub, workstreamId: string, limit: number): Steer[] {
  return hub.db.conn
    .query<{ data: string }, [string, number]>("SELECT data FROM steers WHERE workstream_id = ?1 ORDER BY n DESC LIMIT ?2")
    .all(workstreamId, limit)
    .map((r) => JSON.parse(r.data) as Steer);
}

export function register(tools: Registry): void {
  registerIntake(tools);
  tools.add("orders_board", (hub, caller, input) => {
    if (input.projectRef) requireRole(caller, "read", input.projectRef.machineId);
    const nowIso = isoMs(hub.clock.now());
    const today = nowIso.slice(0, 10);
    const stamp = liveReadStamp(hub);
    const key =
      stamp !== undefined
        ? `${callerReadKey(caller)}\u0001${input.projectRef ? `${input.projectRef.machineId}\u0000${input.projectRef.projectId}` : ""}\u0001${input.includeDoneSince ?? ""}`
        : undefined;
    if (stamp !== undefined && key !== undefined) {
      const cached = boardCache.get(hub);
      if (cached?.stamp === stamp) {
        const hit = cached.entries.get(key);
        if (hit && hit.today === today && nowIso >= hit.builtAt && (hit.expiresAt === undefined || nowIso < hit.expiresAt)) {
          return {
            orders: hit.cards,
            trains: hit.trains,
            at: nowIso,
            next: "Open one with order_get; subscribe to live lanes with the app's live frame.",
            ...(hit.truncated ? { truncated: true } : {}),
          };
        }
      }
    }
    const orders = ordersInScope(hub, caller, input.projectRef, input.includeDoneSince);
    const built = board(hub, orders);
    const { cards, truncated } = trimmed(built.cards, built.truncated);
    if (stamp !== undefined && key !== undefined) {
      let cached = boardCache.get(hub);
      if (cached?.stamp !== stamp) {
        cached = { stamp, entries: new Map() };
        boardCache.set(hub, cached);
      }
      if (cached.entries.size >= BOARD_CACHE_MAX) cached.entries.clear();
      cached.entries.set(key, {
        builtAt: nowIso,
        today,
        expiresAt: minWatchingUntil(hub, nowIso),
        cards,
        trains: built.trains,
        truncated,
      });
    }
    return {
      orders: cards,
      trains: built.trains,
      at: nowIso,
      next: "Open one with order_get; subscribe to live lanes with the app's live frame.",
      ...(truncated ? { truncated: true } : {}),
    };
  });

  // The titles a list names its agents and orders by (the app's History, a long chat), in one read.
  tools.add("names_get", (hub, caller, input) => {
    const ids = [...new Set(input.ids)];
    const agents = TaskRecords.names(hub.db.conn, ids.filter((id) => id.startsWith("T")));
    const orders = workstreamsGet(hub.db.conn, ids.filter((id) => id.startsWith("W")));
    const names: NameOf[] = [];
    for (const id of ids) {
      const order = orders.get(id);
      const named = order === undefined ? agents.get(id) : { title: shortTitle(order), projectRef: order.projectRef };
      if (named !== undefined && allows(caller, "read", named.projectRef.machineId)) names.push({ id, ...named });
    }
    return { names };
  });

  tools.add("order_get", (hub, caller, input) => {
    const id = input.workstreamId;
    const w = workstreamGet(hub.db.conn, id);
    if (!w || !allows(caller, "read", w.projectRef.machineId)) throw unknownOrder(id);
    const project = w.projectRef;
    let requests = openRequests(hub, 200, project).filter((r) => r.workstreamId === id);
    const tasks = orderTasks(hub, id);
    const lead = leadGet(hub, project);
    const leadRef = lead ? (leadThread(hub, project) ?? { machineId: lead.projectRef.machineId, threadId: lead.threadId }) : undefined;
    const refs = tasks.flatMap((t) => (t.threadRef ? [t.threadRef] : []));
    if (leadRef) refs.push(leadRef);
    const look = lookups(hub, undefined, {
      threads: prefetchThreads(hub, refs),
      ...(leadRef ? { leadThreads: new Map([[`${project.machineId}\u0000${project.projectId}`, leadRef]]) } : {}),
    });
    const joined = join(hub, w, projectChanges(hub, project), requests.length, look, tasks, lead?.state === "working");
    let truncated = joined.truncated || requests.length > ORDER_ASKS;
    requests = requests.slice(0, ORDER_ASKS);
    const title = store(hub).projectTitles(project).get(`${project.machineId}\u0000${project.projectId}`)?.title ?? project.projectId;
    if (joined.done.length >= DONE_LANES) truncated = true;
    let decided = decisions(hub).list({ scope: { kind: "workstream", workstreamId: id }, limit: ORDER_DECISIONS + 1 });
    truncated ||= decided.length > ORDER_DECISIONS;
    decided = decided.slice(0, ORDER_DECISIONS);
    const steers = steersOf(hub, id, ORDER_STEERS).filter((s) => allows(caller, "read", s.thread.machineId));
    return {
      order: joined.card,
      workstream: w,
      ...(lead ? { lead: leadLane(lead, title, look) } : {}),
      doneLanes: joined.done,
      requests,
      decisions: decided,
      steers,
      next: "Talk to its lead with chat_send; stop the bot's work with project_stop.",
      ...(truncated ? { truncated: true } : {}),
    };
  });
}
