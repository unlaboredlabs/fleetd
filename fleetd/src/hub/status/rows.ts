// Status: one row per project, a state word, its work in groups, agents running and the last merge.
// Observed only, never an estimate.
import type { Database } from "bun:sqlite";
import type { Machine, ProjectChatState, ProjectRef, ProjectStatusRow, StaleMark } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { hubZone } from "../attention/index.ts";
import { chatState } from "../chat/flow.ts";
import { leads } from "../leads/index.ts";
import { eligibleLeadMachines, leadBlocker } from "../leads/placement.ts";
import { threadMachineOf, threadOf } from "../leads/stored.ts";
import { leadLogin, runningLogin } from "../leads/usage.ts";
import { link } from "../link/index.ts";
import type { Usage } from "../usage/service.ts";
import { lookups } from "../orders/index.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { type Fresh, github, train } from "./fresh.ts";
import { line, read as readGroups } from "./groups.ts";
import { clock, type Facts, machineBlock, type MachineFacts, machineFix, pkey, projectRef, stateOf } from "./row_rules.ts";

export { CHANGES_A_ROW, clock, type Facts, pkey, projectRef, stateOf } from "./row_rules.ts";

/** An offline machine's mark: since its last heartbeat. */
function machineStale(m: Machine, now: number, tz: string): StaleMark | undefined {
  if (m.status !== "offline") return undefined;
  const seen = parseMs(m.lastSeenAt) ?? now;
  return { reason: line(`no heartbeat from ${m.machineId} since ${clock(seen, now, tz)}`, 200), since: isoMs(seen) };
}

/** A project's latest merge. */
export type Merged = { atMs: number; title: string; prNumber: number; prUrl?: string };

/** How many PRs looked back for the latest merge of each project. */
const MERGES_READ = 1000;

/**
 * Per project: its latest merge (from `pr.merged`, titled by the writer task, else the order), and its PRs in review,
 * CI or the train now.
 */
export function readChanges(c: Database): [Map<string, Merged>, Map<string, number>] {
  const inFlight = new Map<string, number>();
  for (const row of c
    .query<{ pk: string; n: number }, []>(
      `SELECT machine_id || '/' || project_id AS pk, COUNT(*) AS n FROM changes
       WHERE state NOT IN ('merged', 'refused', 'abandoned')
         AND state IN ('queued', 'reviewing', 'ready', 'rebasing', 'ci', 'merging') GROUP BY 1`,
    )
    .all()) {
    inFlight.set(row.pk, row.n);
  }
  const merges = new Map<string, Merged>();
  const rows = c
    .query<{ at: number; pk: string | null; change: string | null; pr: number | null }, [number]>(
      `SELECT created_ms AS at, json_extract(data, '$.machineId') || '/' || json_extract(data, '$.projectId') AS pk,
         json_extract(data, '$.data.changeId') AS change, json_extract(data, '$.data.prNumber') AS pr
       FROM events WHERE type = 'pr.merged' ORDER BY seq DESC LIMIT ?1`,
    )
    .all(MERGES_READ);
  for (const { at, pk, change: changeId, pr } of rows) {
    if (pk === null || merges.has(pk)) continue;
    let change: Record<string, unknown> | undefined;
    if (changeId?.startsWith("X")) {
      const n = Number.parseInt(changeId.slice(1), 10);
      const data = c.query<{ data: string }, [number]>("SELECT data FROM changes WHERE n = ?1").get(Number.isNaN(n) ? -1 : n)?.data;
      try {
        change = data === undefined ? undefined : (JSON.parse(data) as Record<string, unknown>);
      } catch {
        change = undefined;
      }
    }
    const s = (k: string) => (typeof change?.[k] === "string" ? (change[k] as string) : undefined);
    const titleOf = (sql: string, id: string | undefined) => {
      const n = id === undefined ? Number.NaN : Number.parseInt(id.slice(1), 10);
      if (Number.isNaN(n)) return undefined;
      return c.query<{ t: string | null }, [number]>(sql).get(n)?.t ?? undefined;
    };
    const title =
      titleOf("SELECT json_extract(data, '$.title') AS t FROM tasks WHERE n = ?1", s("taskId")) ??
      titleOf("SELECT json_extract(data, '$.title') AS t FROM workstreams WHERE n = ?1", s("workstreamId"));
    const prNumber = pr ?? (typeof change?.prNumber === "number" ? change.prNumber : 0);
    const prUrl = s("prUrl");
    merges.set(pk, { atMs: at, title: title ?? `PR #${prNumber}`, prNumber, ...(prUrl === undefined ? {} : { prUrl }) });
  }
  return [merges, inFlight];
}

/** A project's 7-day merge fact (metrics `weeks`). */
export type Week = { merged: number; throughFleetdPct?: number };

/**
 * What a row reads from areas still porting, each with the Rust hub's answer for a hub without it: the train's repos
 * and red-main note (train), the usage pause (usage), running agents (slots) and the 7-day merges (metrics).
 * Each area assigns its own onto this object when it starts.
 */
export type StatusInputs = {
  trainRepos(): [repo: string, r: ProjectRef][];
  mainCiNote(repo: string): string | undefined;
  usageGate(machineId: string, account: string | undefined): string | undefined;
  agentsRunning(r: ProjectRef): number;
  /** Whether the project's lead runs on fleetd's computers while its machine is away (fleetd cloud's lead failover). */
  leadMoved(r: ProjectRef): boolean;
  /** Each project's 7-day merges, by `machine/project`, caught up first. */
  weeks(nowMs: number, tz: string): Map<string, Week>;
};

export const statusInputs = (hub: Hub) =>
  hub.area<StatusInputs>("status_inputs", (h) => ({
    trainRepos: () =>
      h.db
        .all<{ repo: string; machine_id: string; project_id: string }>("SELECT repo, machine_id, project_id FROM trains ORDER BY repo")
        .map((t) => [t.repo, { machineId: t.machine_id, projectId: t.project_id }]),
    mainCiNote: () => undefined,
    usageGate: () => undefined,
    agentsRunning: () => 0,
    // A self-hosted workspace has no failover: its leads run on their machines.
    leadMoved: () => false,
    weeks: () => new Map(),
  }));

/** The requested project's row or every project's row, by title, read at `now`. */
export function read(hub: Hub, fresh: Fresh, now: number, only?: ProjectRef): ProjectStatusRow[] {
  const tz = hubZone();
  const inputs = statusInputs(hub);
  const [merges, inFlight] = readChanges(hub.db.conn);
  // Status never fails on the metrics: a row whose 7-day fact can't be read leaves it out.
  let weeks = new Map<string, Week>();
  try {
    weeks = inputs.weeks(now, tz);
  } catch (error) {
    console.warn("status: 7-day merges not read:", error);
  }
  const machines = store(hub).machinesList();
  const leadMachines = leads(hub).machines();
  const eligible = eligibleLeadMachines(leadMachines);
  const noEligibleMachine = machines.length > 0 && eligible.length === 0;
  // No machine runs a lead only because no model is connected: said as that, with Connect.
  const noModel = noEligibleMachine && leadBlocker(leadMachines) === "model";
  const projects = store(hub)
    .projectsShown()
    .filter((p) => !only || (p.machineId === only.machineId && p.projectId === only.projectId))
    .map((p) => [`${p.machineId}/${p.projectId}`, p.title] as const)
    .sort((a, b) => {
      const ta = a[1].toLowerCase();
      const tb = b[1].toLowerCase();
      return ta < tb ? -1 : ta > tb ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
  const allRepos = inputs.trainRepos().map(([repo, p]) => [repo.toLowerCase(), pkey(p)] as const);
  const look = lookups(hub);
  const out: ProjectStatusRow[] = [];
  for (const [pk, title] of projects) {
    const r = projectRef(pk);
    const storedLead = leads(hub).records.leadGet(r);
    const switching = storedLead && leads(hub).records.leadSwitchDue(r);
    const placement = switching ? leads(hub).placement(leadMachines, storedLead) : undefined;
    const runMachineId = placement?.kind === "move" ? placement.to : storedLead
      ? threadMachineOf(storedLead)
      : eligible.some((e) => e.machineId === r.machineId)
        ? r.machineId
        : (eligible[0]?.machineId ?? r.machineId);
    const machine = machines.find((m) => m.machineId === runMachineId);
    const mname = machine?.name ?? runMachineId;
    const repos = allRepos.filter(([, p]) => p === pk).map(([repo]) => repo);
    // The usage layer's pause, else a window claude rejected.
    const { account, claude } = storedLead && !switching
      ? runningLogin(hub, threadOf(storedLead))
      : leadLogin(hub, r, runMachineId);
    const gate = inputs.usageGate(runMachineId, account);
    // Refused until a person acts (usage/stop.ts): said below of a bot with work waiting on it, never of an idle one.
    const halted = gate !== undefined && hub.peek<Usage>("usage")?.stopOn(runMachineId, account) !== undefined;
    const usagePaused = halted ? undefined : gate?.startsWith("usage: ") ? gate.slice(7) : gate;
    // A window claude rejected, until it resets: an older node keeps reporting it after.
    let usageHit: number | null | undefined;
    for (const l of claude ? link(hub).load(runMachineId)?.limits ?? [] : []) {
      if (l.status !== "rejected" || (l.account !== undefined && l.account !== account)) continue;
      const resets = l.resetsAt === undefined ? undefined : parseMs(l.resetsAt);
      if (resets !== undefined && resets <= now) continue;
      const v = resets ?? null;
      // Rust's Option max: any time beats none.
      usageHit = usageHit === undefined || usageHit === null ? v : v === null ? usageHit : Math.max(usageHit, v);
    }
    // A red main stops nothing (the train keeps merging): a warning, never a block.
    let warning: string | undefined;
    for (const repo of repos) {
      const note = inputs.mainCiNote(repo);
      if (note !== undefined) {
        warning = repos.length > 1 ? `${note} in ${repo}` : note;
        break;
      }
    }
    const moved = inputs.leadMoved(r);
    // If another eligible machine is online while this lead's previous machine went offline/was removed,
    // the lead is carrying on elsewhere rather than blocked on a single home machine.
    const anotherOnline = eligible.some((e) => e.machineId !== runMachineId);
    const said: MachineFacts = {
      name: mname,
      status: anotherOnline && (machine === undefined || machine.status === "offline") ? "online" : machine?.status,
      degradedReason: machine?.degradedReason,
      usagePaused,
      usageHit: usageHit === undefined || usageHit === null ? usageHit : clock(usageHit, now, tz),
      paused: link(hub).paused(runMachineId),
      leadMoved: moved,
      noMachine: noEligibleMachine && !moved,
      needsModel: noModel || (machine?.status === "degraded" && machine.degradedCause === "claude_login"),
    };
    if (!moved && leads(hub).noModel(r)) said.noModelOn = true;
    // Another machine is online, but it can't take this bot: why it waits for its own.
    const stuck = leads(hub).stuck(r, leadMachines);
    // The lead chat's own rule, so the row and the chat's needs-you dot never disagree; a read that announces nothing.
    let state: Pick<ProjectChatState, "needsYou" | "leadWorking" | "waitEndedNotice"> | undefined;
    try {
      state = chatState(hub, r);
    } catch {
      state = undefined;
    }
    const stop = state?.waitEndedNotice?.stop?.line;
    const blocked = stuck ? [stuck.why, stuck.detail].filter(Boolean).join(": ") : (stop ?? machineBlock(said));
    const fix = stuck ? "open_machine" : stop !== undefined ? undefined : machineFix(said);
    const facts: Facts = {
      needsYou: state?.needsYou === true,
      ...(blocked === undefined ? {} : { blocked }),
      agents: inputs.agentsRunning(r),
      inFlight: inFlight.get(pk) ?? 0,
      leadWorking: state?.leadWorking === true,
    };
    // Its machine first (not while its lead moved off it or another machine can run it), then GitHub and the merge train of its repos.
    let stale = machine && !moved && !anotherOnline ? machineStale(machine, now, tz) : undefined;
    for (const repo of repos) {
      if (stale) break;
      for (const source of [github(repo), train(repo)]) {
        const st = fresh.view(source, now)?.stale;
        if (st) {
          stale = { reason: line(st.reason, 200), since: isoMs(st.sinceMs) };
          break;
        }
      }
    }
    const usagePausedOn = usagePaused !== undefined && machine?.status !== "offline" && !moved ? runMachineId : undefined;
    const [counts, items] = readGroups(hub, r, facts.needsYou, now, look);
    const merged = merges.get(pk);
    const week = weeks.get(pk);
    out.push({
      agentsRunning: Math.max(0, facts.agents),
      asOf: isoMs(now),
      ...(facts.blocked === undefined ? {} : { blockedReason: line(facts.blocked, 160), ...(fix === undefined ? {} : { blockedFix: fix }) }),
      counts,
      items,
      ...(merged
        ? {
            lastMerged: {
              at: isoMs(merged.atMs),
              ...(merged.prNumber > 0 ? { prNumber: merged.prNumber } : {}),
              ...(merged.prUrl !== undefined && merged.prUrl !== "" && merged.prUrl.length <= 300 ? { prUrl: merged.prUrl } : {}),
              title: line(merged.title, 120),
            },
          }
        : {}),
      ...(moved ? { leadMoved: true as const } : {}),
      ...(week ? { merged7d: week.merged } : {}),
      projectRef: r,
      ...(stale ? { stale } : {}),
      state: stateOf(facts),
      ...(week?.throughFleetdPct === undefined ? {} : { throughFleetdPct7d: week.throughFleetdPct }),
      title: line(title, 120),
      ...(usagePausedOn === undefined ? {} : { usagePausedOn, usagePausedReason: line(usagePaused as string, 160) }),
      ...(warning === undefined ? {} : { warning: line(warning, 160) }),
    });
  }
  return out;
}
