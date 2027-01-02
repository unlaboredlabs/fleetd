// `hub_info` (the hub's hub/info): the service's build, the team's box key, who the caller is, and everything a
// restart would cut off now: leads working, agents running, merges at the head of their repo's train, approved
// commands still running, and clones.
//
// What the hub said about its own computer has no meaning for a team here, and is left out as the contract allows:
// - `channel`: the service is deployed, not updated by a team, so it has none (as a local build has none).
// - `machineFingerprint`: no machine of the team runs the hub, so no computer is "the hub's own".
// - `startedAt`: an instance's start says nothing about the team's hub.
// Where the service is one team's own on a computer of its own, `itself` holds the first two.
// `version` is the service's build (the commit it was built from); `boxPubKey` the team's X25519 key the apps and
// `fleetd push-relay set` seal to (src/vault/team_keys.ts), left out when this instance can't open it, as the hub
// leaves its own out.
//
// `leftOut` names the contract's tools that are never served here (`leftOutTools` plug): the apps hide their controls.
// With none the field is left out, as a self-run hub's is, which the apps read as serving everything.
//
// The hub's info/index.ts reads the busy items from its stores in memory; here they are the team's rows, read in the
// call's transaction: a lead is working when its thread's summary says it runs (the hub's `leadState`), an agent
// when its task is running, a merge when its Change is rebasing or merging, an approval when it is approved and
// gated, a clone when its add has a `project.clone_progress` event and no end. Its rules and words
// (`hubStep`, the item text, BUSY_MAX) are the hub's own, from fleetd/hub/info/state.
import type { Change, HubBusyItem, HubInfoInput, HubInfoOutput, ProjectRef, ThreadSummary } from "fleetd/contracts";
import { PROTOCOL_VERSION } from "fleetd/contracts";
import { shownArgv } from "fleetd/hub/approvals/text";
import { BUSY_MAX, hubStep, item, text } from "fleetd/hub/info/state";
import { leadState } from "fleetd/hub/leads/lead_state";
import { allows, allowsEverywhere, type Call, isHuman, perInstance, together, type Tx } from "../area.ts";
import { getPerson } from "../people/store.ts";
import { builtFrom } from "../plugs/frame.ts";
import { leftOutTools } from "../plugs/train.ts";
import { boxPublicKey } from "../vault/team_keys.ts";

/** What the service says of its own computer; nothing where it runs for many teams. */
export const itself = perInstance((): Pick<HubInfoOutput, "channel" | "machineFingerprint"> => ({}));

/** Every project's title, by `machine/project`: what a busy item names. Only what the asker sees: the status answer names the bots of whoever asks. */
async function titles(tx: Tx): Promise<(r: ProjectRef) => string> {
  const rows = await tx<{ machine_id: string; project_id: string; title: string | null }[]>`select machine_id, project_id, data ->> 'title' as title from projects`;
  const by = new Map(rows.map((r) => [`${r.machine_id}/${r.project_id}`, r.title]));
  return (r) => by.get(`${r.machineId}/${r.projectId}`) || r.projectId;
}

/**
 * Clones a project add started and no `project.added` or `project.add_failed` ended yet.
 * Only what the asker sees: the status answer names the bots of whoever asks.
 */
async function openClones(tx: Tx): Promise<[string | undefined, { repo?: string; path: string }][]> {
  const rows = await tx<{ type: string; machine_id: string | null; data: { data?: { addId?: unknown; repo?: unknown; path?: unknown } } }[]>`
    select type, machine_id, data from events where type in ('project.clone_progress', 'project.added', 'project.add_failed') order by seq`;
  const open = new Map<string, [string | undefined, { repo?: string; path: string }]>();
  for (const e of rows) {
    const d = e.data.data;
    if (typeof d?.addId !== "string") continue;
    if (e.type === "project.clone_progress") {
      if (typeof d.path === "string") open.set(d.addId, [e.machine_id ?? undefined, { ...(typeof d.repo === "string" ? { repo: d.repo } : {}), path: d.path }]);
    } else open.delete(d.addId);
  }
  return [...open.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

/**
 * Everything in flight, every machine. A read that fails fails the call, so a team that can't tell never reads as idle.
 * Only what the asker sees: the status answer names the bots of whoever asks.
 */
export async function busy(tx: Tx): Promise<HubBusyItem[]> {
  const [title, leads, tasks, activeChanges, approved, clones] = await together(
    titles(tx),
    tx<{ machine_id: string; project_id: string; summary: ThreadSummary | null }[]>`
      select l.machine_id, l.project_id, t.data as summary from leads l
      left join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id
      order by l.machine_id, l.project_id`,
    tx<{ n: string; machine_id: string; project_id: string; title: string | null; started_at: string | null }[]>`
      select n, machine_id, project_id, data ->> 'title' as title, data ->> 'startedAt' as started_at from tasks
      where state = 'running' order by n limit ${BUSY_MAX * 4}`,
    tx<{ state: string; data: Change }[]>`
      select state, data from changes where state in ('rebasing', 'merging') order by n desc limit ${BUSY_MAX * 2}`,
    tx<{ data: { projectRef: ProjectRef; gated?: { argv: string[] }; answeredAt?: string } }[]>`
      select data from requests where state = 'approved' and kind = 'approval' order by n desc limit ${BUSY_MAX}`,
    openClones(tx),
  );
  const out: HubBusyItem[] = [];
  for (const lead of leads) {
    const r = { machineId: lead.machine_id, projectId: lead.project_id };
    if (leadState(lead.summary ?? undefined, false) === "working") out.push(item("lead", `the ${title(r)} lead is working`, r));
  }
  for (const task of tasks) {
    const r = { machineId: task.machine_id, projectId: task.project_id };
    out.push(item("agent", `T${task.n} in ${title(r)}: ${task.title ?? ""}`, r, task.started_at ?? undefined));
  }
  for (const state of ["rebasing", "merging"] as const) {
    for (const row of activeChanges.filter((c) => c.state === state).slice(0, BUSY_MAX)) {
      const step = hubStep(row.data);
      if (step) out.push(item("train", step, row.data.projectRef, row.data.updatedAt));
    }
  }
  for (const { data: request } of approved) {
    if (!request.gated) continue;
    out.push(item("approval", `running \`${shownArgv(request.gated.argv)}\` in ${title(request.projectRef)}, as approved`, request.projectRef, request.answeredAt));
  }
  for (const [machineId, clone] of clones) {
    out.push({ kind: "clone", ...(machineId === undefined ? {} : { machineId }), text: text(`cloning ${clone.repo ?? clone.path}${machineId === undefined ? "" : ` on ${machineId}`}`) });
  }
  return out;
}

export async function hubInfo({ tx, team, caller, service }: Call, input: HubInfoInput): Promise<HubInfoOutput> {
  const person = isHuman(caller) ? caller.person?.personId : undefined;
  // All independent reads sent together in one round trip instead of a dozen sequential ones.
  const [allBusy, me, [count], boxPubKey] = await together(
    busy(tx),
    person !== undefined ? getPerson(tx, person) : Promise.resolve(undefined),
    tx<{ n: string; inbox: boolean | null }[]>`select count(*) as n, bool_or(person_id = ${person ?? null} and inbox_ms is not null) as inbox from people where removed_ms is null`,
    // The apps probe the connection with hub_info: a box key that can't be opened leaves the key out, not the answer.
    boxPublicKey({ tx, service }).catch((error: unknown) => {
      console.error(`hub_info: team ${team}'s box key: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }),
  );
  // A node restart cuts off only its own machine; the team's own work (a merge in flight) goes on.
  const items = allBusy.filter(
    (i) => (i.machineId === undefined || allows(caller, "read", i.machineId)) && (input.machineId === undefined || i.machineId === input.machineId),
  );
  return {
    admin: allowsEverywhere(caller, "admin"),
    ...itself(service),
    ...(boxPubKey === undefined ? {} : { boxPubKey }),
    busy: items.slice(0, BUSY_MAX),
    ...(count?.inbox ? { inbox: true } : {}),
    ...(leftOutTools().length === 0 ? {} : { leftOut: [...leftOutTools()] }),
    ...(me === undefined ? {} : { me }),
    next: items.length === 0 ? "Nothing runs: restarting the workspace now interrupts nothing." : "Restarting now cuts each busy item off; it carries on by itself once the workspace or node is back.",
    people: Number(count?.n ?? 0),
    protocol: PROTOCOL_VERSION,
    ...(items.length > BUSY_MAX ? { truncated: true } : {}),
    version: builtFrom().version,
  };
}
