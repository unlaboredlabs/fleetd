// Whom a lead message, a card or a landing reaches (artifact threads-design, "Needs-you is per person"): the person
// its order belongs to, else the person the lead was answering, never just whoever wrote last. The hub stamps it on
// the message as `for`; needs-you, the badge and the push go by it.
import type { HumanRequest, PersonRef, ProjectRef, WorkstreamId } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { workstreamNumber } from "../leads/records.ts";
import { LOG_KEPT_MS, type RunWindow, runHuman, runWindow } from "../leads/requested.ts";
import { ownerOn, refOf } from "../people/store.ts";
import { parseMs } from "../store/time.ts";
import { aboutFor, orderFor, requestOrder, touchesOf, turnOrder } from "./about.ts";

/** The hub's owner, whom work no person started goes to. */
const owner = (hub: Hub): PersonRef | undefined => {
  const o = ownerOn(hub.db.conn);
  return o ? refOf(o) : undefined;
};

/** A lead message said at `atMs`: its turn's order's starter, else the person the turn answered. */
export const messageFor = (hub: Hub, r: ProjectRef, atMs: number): PersonRef | undefined => aboutFor(hub, r, atMs).for;

/** An order's landing or stop: its starter, else (an automation's, the train's, a removed person's) the owner. */
export const orderPerson = (hub: Hub, workstreamId: WorkstreamId): PersonRef | undefined => orderFor(hub, workstreamId) ?? owner(hub);

/**
 * A card (a command to approve, a secret to enter): its order's starter, else the owner; with no order, the person
 * the lead was answering when it opened, else the owner.
 */
export function requestFor(hub: Hub, request: HumanRequest): PersonRef | undefined {
  const order = requestOrder(hub, request);
  if (order !== undefined) return orderPerson(hub, order);
  return messageFor(hub, request.projectRef, parseMs(request.createdAt) ?? hub.clock.now()) ?? owner(hub);
}

const CHAT_BATCH_CAP = 500;

/**
 * Batched `requestFor` for `requests_list`: resolves `for` for every open request in one pass over shared tables
 * (`people`, `tasks`, `workstreams`, `leads`, `events`, `chat_messages`), returning exact parity with `requestFor`.
 * `usedClock` is true when any answer depended on `hub.clock.now()` (unparseable `createdAt` or open lead turn).
 */
export function requestsFor(hub: Hub, requests: readonly HumanRequest[]): { persons: (PersonRef | undefined)[]; usedClock: boolean } {
  const n = requests.length;
  const persons: (PersonRef | undefined)[] = new Array(n);
  if (n === 0) return { persons, usedClock: false };

  const conn = hub.db.conn;
  let hubOwnerLoaded = false;
  let hubOwnerVal: PersonRef | undefined;
  const getHubOwner = (): PersonRef | undefined => {
    if (!hubOwnerLoaded) {
      hubOwnerLoaded = true;
      hubOwnerVal = owner(hub);
    }
    return hubOwnerVal;
  };
  let usedClock = false;

  // 1. Resolve order for each request (workstreamId directly, or permission.threadId -> latest task).
  const orders: (WorkstreamId | undefined)[] = new Array(n);
  const threadKeys = new Map<string, [string, string]>();
  for (let i = 0; i < n; i++) {
    const r = requests[i]!;
    if (r.workstreamId !== undefined) {
      orders[i] = r.workstreamId;
    } else if (r.permission?.threadId !== undefined) {
      const k = `${r.projectRef.machineId}\0${r.permission.threadId}`;
      if (!threadKeys.has(k)) threadKeys.set(k, [r.projectRef.machineId, r.permission.threadId]);
    }
  }
  if (threadKeys.size > 0) {
    const byThread = new Map<string, WorkstreamId>();
    for (const row of conn
      .query<{ m: string; t: string; w: string }, [string]>(
        `SELECT machine_id AS m, thread_id AS t, workstream_id AS w FROM tasks
         WHERE (machine_id, thread_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))
         ORDER BY n DESC`,
      )
      .all(JSON.stringify([...threadKeys.values()]))) {
      const k = `${row.m}\0${row.t}`;
      if (!byThread.has(k)) byThread.set(k, row.w as WorkstreamId);
    }
    for (let i = 0; i < n; i++) {
      if (orders[i] === undefined && requests[i]!.permission?.threadId !== undefined) {
        const r = requests[i]!;
        orders[i] = byThread.get(`${r.projectRef.machineId}\0${r.permission!.threadId}`);
      }
    }
  }

  // 2. Batch-resolve requests that have an order (workstream.startedBy + removed check).
  const orderNums = new Set<number>();
  const noOrderIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    const order = orders[i];
    if (order !== undefined) orderNums.add(workstreamNumber(order));
    else noOrderIdx.push(i);
  }
  if (orderNums.size > 0) {
    const starters = new Map<number, PersonRef>();
    const personIds = new Set<string>();
    for (const row of conn
      .query<{ n: number; s: string | null }, [string]>(
        `SELECT n, json_extract(data, '$.startedBy') AS s FROM workstreams
         WHERE n IN (SELECT value FROM json_each(?1))`,
      )
      .all(JSON.stringify([...orderNums]))) {
      if (row.s) {
        try {
          const p = JSON.parse(row.s) as PersonRef;
          starters.set(row.n, p);
          personIds.add(p.personId);
        } catch {}
      }
    }
    const removed = new Set<string>();
    if (personIds.size > 0) {
      for (const row of conn
        .query<{ id: string }, [string]>(
          `SELECT person_id AS id FROM people
           WHERE person_id IN (SELECT value FROM json_each(?1)) AND removed_ms IS NOT NULL`,
        )
        .all(JSON.stringify([...personIds]))) {
        removed.add(row.id);
      }
    }
    for (let i = 0; i < n; i++) {
      const order = orders[i];
      if (order === undefined) continue;
      const starter = starters.get(workstreamNumber(order));
      persons[i] = starter !== undefined && !removed.has(starter.personId) ? starter : getHubOwner();
    }
  }

  if (noOrderIdx.length === 0) return { persons, usedClock };

  // 3. Batch-resolve requests without an order via lead thread + runWindow + turnOrder + runHuman.
  const projectPairs = new Map<string, ProjectRef>();
  for (const i of noOrderIdx) {
    const r = requests[i]!.projectRef;
    const k = `${r.machineId}\0${r.projectId}`;
    if (!projectPairs.has(k)) projectPairs.set(k, r);
  }
  const leadThreads = new Map<string, { machineId: string; threadId: string }>();
  for (const row of conn
    .query<{ m: string; p: string; t: string; rm: string }, [string]>(
      `SELECT machine_id AS m, project_id AS p, thread_id AS t, coalesce(thread_machine, machine_id) AS rm FROM leads
       WHERE (machine_id, project_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))`,
    )
    .all(JSON.stringify([...projectPairs.values()].map((r) => [r.machineId, r.projectId])))) {
    leadThreads.set(`${row.m}\0${row.p}`, { machineId: row.rm, threadId: row.t });
  }

  const byProject = new Map<string, { ref: ProjectRef; thread: { machineId: string; threadId: string }; items: { idx: number; atMs: number }[] }>();
  for (const i of noOrderIdx) {
    const r = requests[i]!;
    const k = `${r.projectRef.machineId}\0${r.projectRef.projectId}`;
    const thread = leadThreads.get(k);
    if (!thread) {
      persons[i] = getHubOwner();
      continue;
    }
    const parsed = parseMs(r.createdAt);
    let atMs: number;
    if (parsed !== undefined) {
      atMs = parsed;
    } else {
      usedClock = true;
      atMs = hub.clock.now();
    }
    let group = byProject.get(k);
    if (!group) {
      group = { ref: r.projectRef, thread, items: [] };
      byProject.set(k, group);
    }
    group.items.push({ idx: i, atMs });
  }

  if (byProject.size === 0) return { persons, usedClock };

  // Single O(1) index probe on events_by_created.
  const minEventMs = conn.query<{ m: number | null }, []>("SELECT MIN(created_ms) AS m FROM events").get()?.m ?? null;

  const wokenMaxQuery = conn.query<{ m: number | null }, [string, string]>(
    `SELECT MAX(created_ms) AS m FROM events INDEXED BY events_lead_woken_order
     WHERE type = 'lead.woken' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
       AND json_array_length(data, '$.data.workstreamIds') = 1`,
  );
  const humanBatchQuery = conn.query<{ created_ms: number; delivery: string; person: string | null }, [string, string, number, number, number]>(
    `SELECT created_ms, json_extract(data, '$.delivery') AS delivery, json_extract(data, '$.person') AS person
     FROM chat_messages
     WHERE machine_id = ?1 AND project_id = ?2 AND created_ms > ?3 AND created_ms <= ?4 AND held = 0
       AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL
       AND json_extract(data, '$.delivery') IS NOT NULL
     ORDER BY seq LIMIT ?5`,
  );

  for (const { ref, thread, items } of byProject.values()) {
    const calls = touchesOf(hub, ref);
    let maxTouchMs = -Infinity;
    for (const c of calls) if (c.atMs > maxTouchMs) maxTouchMs = c.atMs;
    const maxWokenMs = wokenMaxQuery.get(ref.machineId, ref.projectId)?.m ?? null;

    let startedThreads: string[] | undefined;
    const windowCache = new Map<number, RunWindow>();
    const needHuman: { idx: number; atMs: number; window: RunWindow }[] = [];

    for (const { idx, atMs } of items) {
      let win = windowCache.get(atMs);
      if (!win) {
        if (minEventMs === null || atMs < minEventMs) {
          const floor = atMs - LOG_KEPT_MS;
          win = { floor, since: floor, interrupted: false };
        } else {
          if (startedThreads === undefined) {
            startedThreads = hub.db
              .all<{ t: string | null }>(
                `SELECT DISTINCT json_extract(data, '$.threadId') AS t FROM events
                 WHERE type = 'lead.started' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2`,
                [ref.machineId, ref.projectId],
              )
              .flatMap((row) => (row.t !== null ? [row.t] : []));
          }
          win = runWindow(hub.db, ref, thread.threadId, atMs, { minEventMs, startedThreads });
        }
        windowCache.set(atMs, win);
      }

      let starter: PersonRef | undefined;
      if (maxTouchMs > win.since || (maxWokenMs !== null && maxWokenMs > win.since)) {
        usedClock = true;
        const wid = turnOrder(hub, ref, atMs, thread, win);
        if (wid !== undefined) starter = orderFor(hub, wid);
      }
      if (starter !== undefined) {
        persons[idx] = starter;
      } else {
        needHuman.push({ idx, atMs, window: win });
      }
    }

    if (needHuman.length === 0) continue;

    if (needHuman.length < 4) {
      for (const { idx, atMs, window: win } of needHuman) {
        persons[idx] = runHuman(hub.db, ref, thread.threadId, atMs, win)?.person ?? getHubOwner();
      }
      continue;
    }

    let minLower = Infinity;
    let maxUpper = -Infinity;
    for (const q of needHuman) {
      const lower = q.window.interrupted ? q.window.floor : Math.max(q.window.floor, q.window.since);
      if (lower < minLower) minLower = lower;
      if (q.atMs > maxUpper) maxUpper = q.atMs;
    }

    const rows = minLower < maxUpper ? humanBatchQuery.all(ref.machineId, ref.projectId, minLower, maxUpper, CHAT_BATCH_CAP + 1) : [];
    if (rows.length <= CHAT_BATCH_CAP) {
      for (const { idx, atMs, window: win } of needHuman) {
        let found: PersonRef | undefined;
        if (win.interrupted) {
          for (const row of rows) {
            if (row.created_ms > win.floor && row.created_ms <= atMs && (row.created_ms > win.since || row.delivery === "now")) {
              if (row.person) {
                try {
                  found = JSON.parse(row.person) as PersonRef;
                } catch {}
              }
              break;
            }
          }
        } else {
          const lower = Math.max(win.floor, win.since);
          for (const row of rows) {
            if (row.created_ms > lower && row.created_ms <= atMs) {
              if (row.person) {
                try {
                  found = JSON.parse(row.person) as PersonRef;
                } catch {}
              }
              break;
            }
          }
        }
        persons[idx] = found ?? getHubOwner();
      }
    } else {
      for (const { idx, atMs, window: win } of needHuman) {
        persons[idx] = runHuman(hub.db, ref, thread.threadId, atMs, win)?.person ?? getHubOwner();
      }
    }
  }

  return { persons, usedClock };
}
