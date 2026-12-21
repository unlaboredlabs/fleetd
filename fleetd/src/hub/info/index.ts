// `hub_info`: the hub's own fleetd build, and everything a restart of the hub (or of
// one machine's node) would cut off now. An update restarts at once anyway: what it cuts off carries on by itself.
import type { HubBusyItem, HubEvent, MachineId, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { Requests } from "../approvals/store.ts";
import { shownArgv } from "../approvals/text.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { dbStamp } from "../store/table_version.ts";
import { changeRecords } from "../train/index.ts";
import { HEAD_STATES } from "../train/records.ts";
import { BUSY_MAX, hubStep, item, text } from "./state.ts";

export { BUSY_MAX, channel, hubStep, item, text } from "./state.ts";

type ClonesCache = {
  cursor: number;
  open: Map<string, [MachineId | undefined, { repo?: string; path: string }]>;
};

const CLONE_EVENT_TYPES = ["project.clone_progress", "project.added", "project.add_failed"] as HubEvent["type"][];

/** Clones a project add started and no `project.added` or `project.add_failed` ended yet (projects `open_clones`). */
export function openClones(hub: Hub): [MachineId | undefined, { repo?: string; path: string }][] {
  const cache = hub.area<ClonesCache>("info_open_clones", () => ({ cursor: 0, open: new Map() }));
  const ev = events(hub);
  const head = ev.head();
  if (head < cache.cursor) {
    cache.cursor = 0;
    cache.open.clear();
  }
  if (head > cache.cursor) {
    let after = cache.cursor;
    for (;;) {
      const page = ev.page(after, CLONE_EVENT_TYPES);
      for (const e of page.events) {
        const id = (e.data as { addId?: unknown } | undefined)?.addId;
        if (typeof id !== "string") continue;
        if (e.type === "project.clone_progress") {
          const d = e.data as { repo?: string; path?: unknown };
          if (typeof d.path === "string") cache.open.set(id, [e.machineId, { ...(d.repo === undefined ? {} : { repo: d.repo }), path: d.path }]);
        } else cache.open.delete(id);
      }
      if (!page.more) break;
      after = page.cursor;
    }
    cache.cursor = head;
  }
  return [...cache.open.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

const busyCache = new WeakMap<Hub, { stamp: string; items: HubBusyItem[] }>();

/**
 * Everything in flight, every machine: lead turns, running agents, merges at the head of their repo's queue, approved
 * commands still running, and clones. A read that fails fails the call, so a hub that can't tell never reads as idle.
 */
export function busy(hub: Hub): HubBusyItem[] {
  try {
    const conn = hub.db.conn;
    const stamp = dbStamp(conn);
    const cached = busyCache.get(hub);
    if (cached?.stamp === stamp) return cached.items;

    const titles = store(hub).projectTitles();
    const title = (r: ProjectRef) => titles.get(`${r.machineId}\u0000${r.projectId}`)?.title ?? r.projectId;
    const out: HubBusyItem[] = [];
    // Matches `leads(hub).list()` + `leadState(thread, !projectExists) === "working"`:
    // project exists, thread exists, not stale, and status === "running", ordered by machine_id, project_id.
    for (const row of conn
      .query<{ machine_id: string; project_id: string }, []>(
        `SELECT l.machine_id, l.project_id
         FROM leads l
         JOIN threads t ON t.machine_id = COALESCE(l.thread_machine, l.machine_id) AND t.thread_id = l.thread_id
         WHERE EXISTS (SELECT 1 FROM projects p WHERE p.machine_id = l.machine_id AND p.project_id = l.project_id)
           AND json_extract(t.data, '$.status') = 'running'
           AND COALESCE(json_extract(t.data, '$.stale'), 0) = 0
         ORDER BY l.machine_id, l.project_id`,
      )
      .all()) {
      const ref: ProjectRef = { machineId: row.machine_id, projectId: row.project_id };
      out.push(item("lead", `the ${title(ref)} lead is working`, ref));
    }
    for (const row of conn
      .query<{ n: number; machine_id: string; project_id: string; title: string | null; started_at: string | null }, [number]>(
        `SELECT n, machine_id, project_id, json_extract(data, '$.title') AS title, json_extract(data, '$.startedAt') AS started_at
         FROM tasks WHERE state = 'running' ORDER BY n DESC LIMIT ?1`,
      )
      .all(BUSY_MAX * 4)) {
      const ref: ProjectRef = { machineId: row.machine_id, projectId: row.project_id };
      out.push(item("agent", `T${row.n} in ${title(ref)}: ${row.title ?? ""}`, ref, row.started_at ?? undefined));
    }
    const records = changeRecords(hub);
    const trains = records.trains();
    const heads = trains.length > 0 ? records.firstInTrains(HEAD_STATES) : undefined;
    for (const train of trains) {
      const head = heads?.get(train.repo.toLowerCase());
      const step = head ? hubStep(head) : undefined;
      if (head && step) out.push(item("train", step, train.projectRef, head.updatedAt));
    }
    for (const request of new Requests(hub.db).list({ states: ["approved"], kind: "approval", limit: BUSY_MAX })) {
      if (!request.gated) continue;
      out.push(
        item("approval", `running \`${shownArgv(request.gated.argv)}\` in ${title(request.projectRef)}, as approved`, request.projectRef, request.answeredAt),
      );
    }
    for (const [machineId, clone] of openClones(hub)) {
      out.push({
        kind: "clone",
        ...(machineId === undefined ? {} : { machineId }),
        text: text(`cloning ${clone.repo ?? clone.path}${machineId === undefined ? "" : ` on ${machineId}`}`),
      });
    }
    busyCache.set(hub, { stamp, items: out });
    return out;
  } catch (error) {
    if (error instanceof ToolError) throw error;
    console.error("hub_info: busy not read:", error);
    throw new ToolError("failed", "The workspace failed to answer that request.", "Retry; if it keeps failing, check the workspace log.");
  }
}
