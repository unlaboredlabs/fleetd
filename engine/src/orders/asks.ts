// What a project asked other projects for (`project_message`), and the orders opened for each ask: the hub's
// project_lead/bridge.ts asks and the app's read of them, `project_asks` (project_lead/tools.ts). The hub links an
// order to its ask and wakes the asking lead from its loop over events; here the order's own transaction links
// it and wakes the asker (`askerNews`), so they commit together, and no loop follows the events.
// The hub lists an ask's orders in the order they were linked (rowid); here by their number, which is the same order
// for orders opened for it, and puts one folded in later among them by its number.
//
// An ask names projects of its own team only: every read and write here is the team's, so the same project title in
// another team is never found, and an ask's handle (`N12`) is numbered per team.
import type { ProjectAsksInput, ProjectAsksOutput, ProjectRef, WorkstreamState } from "fleetd/contracts";
import { ASKS_MAX } from "fleetd/hub/project_lead/asks";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { allows, type Caller, projectExists, requireRole, together, type Tx, unknownProject } from "../area.ts";
import { outsideMachine, outsideOrderNews } from "../plugs.ts";
import { SOURCES, type Sources } from "./sources.ts";
import { workstreamGet } from "./workstreams.ts";

export { ASKS_MAX };

export type Ask = { handle: string; from: ProjectRef; to: ProjectRef; text: string; atMs: number; orders: string[] };

type AskRow = {
  n: string;
  from_machine_id: string;
  from_project_id: string;
  to_machine_id: string;
  to_project_id: string;
  text: string;
  at_ms: string;
  orders: string[];
};

const ask = (row: AskRow): Ask => ({
  handle: `N${row.n}`,
  from: { machineId: row.from_machine_id, projectId: row.from_project_id },
  to: { machineId: row.to_machine_id, projectId: row.to_project_id },
  text: row.text,
  atMs: Number(row.at_ms),
  orders: row.orders,
});

const ORDERS = (n: string) => `array(select o.workstream_id from project_ask_orders o where o.n = ${n} order by length(o.workstream_id), o.workstream_id) as orders`;

/**
 * A project's asks to projects of this team, newest first (the hub's `asksFrom`), excluding any outside agent's side.
 */
export async function asksFrom(tx: Tx, from: ProjectRef): Promise<Ask[]> {
  const outside = outsideMachine();
  const rows =
    outside === undefined
      ? await tx.unsafe<AskRow[]>(
          `select a.team_id, a.n, a.from_machine_id, a.from_project_id, a.to_machine_id, a.to_project_id, a.text, a.at_ms, a.reply, ${ORDERS("a.n")} from project_asks a
     where a.from_machine_id = $1 and a.from_project_id = $2 order by a.n desc limit 200`,
          [from.machineId, from.projectId],
        )
      : await tx.unsafe<AskRow[]>(
          `select a.team_id, a.n, a.from_machine_id, a.from_project_id, a.to_machine_id, a.to_project_id, a.text, a.at_ms, a.reply, ${ORDERS("a.n")} from project_asks a
     where a.from_machine_id = $1 and a.from_project_id = $2 and a.to_machine_id <> $3 order by a.n desc limit 200`,
          [from.machineId, from.projectId, outside],
        );
  return rows.map(ask);
}

export async function askByHandle(tx: Tx, handle: string): Promise<Ask | undefined> {
  const m = /^N(\d+)$/.exec(handle);
  if (!m) return undefined;
  const [row] = await tx.unsafe<AskRow[]>(`select a.team_id, a.n, a.from_machine_id, a.from_project_id, a.to_machine_id, a.to_project_id, a.text, a.at_ms, a.reply, ${ORDERS("a.n")} from project_asks a where a.n = $1`, [m[1]]);
  return row ? ask(row) : undefined;
}

/**
 * Links order `workstreamId` of project `to` to the ask `handle`. Only the project asked links an order to an ask,
 * and only to one asked here: any other handle is let go, as the hub lets it go.
 */
export async function linkAsk(tx: Tx, handle: string, to: ProjectRef, workstreamId: string): Promise<boolean> {
  const asked = await askByHandle(tx, handle);
  if (!asked || asked.to.machineId !== to.machineId || asked.to.projectId !== to.projectId) return false;
  await tx`insert into project_ask_orders (workstream_id, n) values (${workstreamId}, ${handle.slice(1)}) on conflict do nothing`;
  return true;
}

/** The ask an order was opened for: its first, when its lead folded others in later. */
export async function askOf(tx: Tx, workstreamId: string): Promise<Ask | undefined> {
  const [row] = await tx<{ n: string }[]>`select n from project_ask_orders where workstream_id = ${workstreamId} order by n limit 1`;
  return row ? await askByHandle(tx, `N${row.n}`) : undefined;
}

/** One line cut to `max` UTF-16 units with "…" (the hub's status `clip`). */
export function clip(s: string, max: number): string {
  const line = s.replace(/[\r\n]/g, " ");
  if (line.length <= max) return line;
  let out = "";
  for (const c of line) {
    if (out.length + c.length + 1 > max) break;
    out += c;
  }
  return `${out}…`;
}

/** An event as the asks read it: its type, project and data. */
export type Told = { type: string; machineId?: string; projectId?: string; data: Record<string, unknown> };

/**
 * The ask an event is about, and what happened to it (the hub's bridge `news`): an order opened for an ask or one
 * folded into it, by the project asked only; then that order done, stopped, or a PR of it merged or failed.
 */
export async function news(tx: Tx, e: Told): Promise<[Ask, string] | undefined> {
  const w = typeof e.data.workstreamId === "string" ? e.data.workstreamId : undefined;
  if (w === undefined) return undefined;
  const title = async () => {
    const ws = await workstreamGet(tx, w);
    return ws ? ` "${clip(ws.title, 80)}"` : "";
  };
  const reason = () => (typeof e.data.reason === "string" ? `: ${clip(e.data.reason, 160)}` : "");
  const folded = e.type === "workstream.state" && typeof e.data.asked === "string";
  if (e.type === "workstream.created" || folded) {
    if (typeof e.data.asked !== "string") return undefined;
    const asked = await askByHandle(tx, e.data.asked);
    if (!asked || asked.to.machineId !== e.machineId || asked.to.projectId !== e.projectId) return undefined;
    return [asked, folded ? `its lead folded it into order ${w}${await title()}` : `its lead opened order ${w}${await title()}`];
  }
  const asked = await askOf(tx, w);
  if (!asked) return undefined;
  if (e.type === "workstream.done") return [asked, `order ${w}${await title()} is done${reason()}`];
  if (e.type === "workstream.state" && e.data.state === "stopped") return [asked, `order ${w}${await title()} was stopped${reason()}`];
  if (e.type === "change.state") {
    if (typeof e.data.prNumber !== "number" || typeof e.data.repo !== "string") return undefined;
    const how = ({ merged: "merged", ci_failed: "failed CI", refused: "was refused by the train", abandoned: "was given up by the train" } as Record<string, string>)[String(e.data.to)];
    if (how === undefined) return undefined;
    return [asked, `PR #${e.data.prNumber} (${e.data.repo}) of order ${w}${await title()} ${how}`];
  }
  return undefined;
}

/**
 * Wakes the lead that asked for an order with what `e` did to it, in the transaction of `e`. When an outside agent
 * asked, hands the news to `outsideOrderNews` instead of waking a lead.
 */
export async function askerNews(tx: Tx, clock: Clock, e: Told, sources: Sources = SOURCES): Promise<void> {
  const found = await news(tx, e);
  if (!found) return;
  const [asked, what] = found;
  const to = () => sources.projectTitle(tx, asked.to).then((t) => t ?? asked.to.projectId);
  if (await outsideOrderNews(tx, asked, e, what, to)) return;
  await sources.wakeLead(tx, clock, asked.from, { kind: "line", line: "factory", text: `- ${asked.handle} to ${await to()}: ${what}` });
}

/** A PR of an order changed state (the train's `change.state`, in its transaction): the asker hears a merge or a failure. */
export const askNews = (tx: Tx, clock: Clock, change: { workstreamId: string; prNumber: number; repo: string; to: string }, sources: Sources = SOURCES) =>
  askerNews(tx, clock, { type: "change.state", data: change }, sources);

/** `project_asks`: the app's read of what a project asked other projects for, each with its orders. */
export async function projectAsks(tx: Tx, caller: Caller, input: ProjectAsksInput, sources: Sources = SOURCES): Promise<ProjectAsksOutput> {
  const r = input.project;
  requireRole(caller, "read", r.machineId);
  const [exists, all] = await together(projectExists(tx, r), asksFrom(tx, r));
  if (!exists) throw unknownProject(r);
  const truncated = all.length > ASKS_MAX;
  const shownAsks = all.slice(0, ASKS_MAX);
  // Batch all referenced workstreams, merged checks, and destination project titles in one round trip
  // instead of up to 3*N sequential queries.
  const orderIds = new Set<string>();
  const targetProjects = new Map<string, ProjectRef>();
  for (const a of shownAsks) {
    if (!allows(caller, "read", a.to.machineId)) continue;
    targetProjects.set(`${a.to.machineId}\u0000${a.to.projectId}`, a.to);
    for (const id of a.orders) orderIds.add(id);
  }
  const orderNs = [...orderIds].filter((id) => /^W[1-9][0-9]{0,9}$/.test(id)).map((id) => Number(id.slice(1)));
  const targets = [...targetProjects.values()];
  const [wsRows, mergedSet, titleMap] = await together(
    orderNs.length === 0
      ? Promise.resolve([] as { n: string; data: import("fleetd/contracts").Workstream }[])
      : tx<{ n: string; data: import("fleetd/contracts").Workstream }[]>`select n, data from workstreams where n = any(${tx.array(orderNs, "int8")})`,
    orderIds.size === 0 || sources.anyMerged !== SOURCES.anyMerged
      ? Promise.resolve(undefined)
      : tx<{ w: string }[]>`
          select distinct workstream_id as w from changes where state = 'merged' and workstream_id = any(${tx.array([...orderIds], "text")})`.then(
          (rows) => new Set(rows.map((row) => row.w)),
        ),
    targets.length === 0
      ? Promise.resolve(new Map<string, string>())
      : sources.projectTitle === SOURCES.projectTitle
        ? tx<{ machine_id: string; project_id: string; title: string | null }[]>`
            select p.machine_id, p.project_id, p.data ->> 'title' as title
            from jsonb_to_recordset(${targets.map((t) => ({ m: t.machineId, p: t.projectId }))}::jsonb) as k(m text, p text)
            join projects p on p.machine_id = k.m and p.project_id = k.p`.then(
            (rows) => new Map(rows.filter((row) => row.title !== null).map((row) => [`${row.machine_id}\u0000${row.project_id}`, row.title as string])),
          )
        : together(...targets.map(async (t): Promise<[string, string | undefined]> => [`${t.machineId}\u0000${t.projectId}`, await sources.projectTitle(tx, t)])).then(
            (pairs) => new Map(pairs.filter((p): p is [string, string] => p[1] !== undefined)),
          ),
  );
  const wsById = new Map(wsRows.map((row) => [`W${row.n}`, row.data]));
  const asks: ProjectAsksOutput["asks"] = [];
  for (const a of shownAsks) {
    // An ask may go to a project on another machine: the caller reads its title and orders only with read there.
    const shown = allows(caller, "read", a.to.machineId);
    const orders: ProjectAsksOutput["asks"][number]["orders"] = [];
    for (const id of shown ? a.orders : []) {
      const w = wsById.get(id);
      if (!w || !allows(caller, "read", w.projectRef.machineId)) continue;
      const merged = mergedSet !== undefined ? mergedSet.has(w.workstreamId) : await sources.anyMerged(tx, w.projectRef, w.workstreamId);
      orders.push({
        workstreamId: w.workstreamId,
        title: w.title,
        state: w.state as WorkstreamState,
        ...(w.headline ? { headline: w.headline } : {}),
        ...(merged ? { merged: true } : {}),
      });
    }
    const title = shown ? (titleMap.get(`${a.to.machineId}\u0000${a.to.projectId}`) ?? a.to.projectId) : a.to.projectId;
    asks.push({ toTitle: title, handle: a.handle, to: a.to, text: a.text, at: isoMs(a.atMs), orders });
  }
  const next =
    asks.length === 0 ? "This bot has asked no other bot for anything yet." : truncated ? `These are its newest ${ASKS_MAX} asks; older ones aren't listed.` : undefined;
  return { project: r, asks, ...(next !== undefined ? { next } : {}), ...(truncated ? { truncated: true } : {}) };
}
