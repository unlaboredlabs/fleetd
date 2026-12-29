// A project's archive, sites, approvals and sign-ins tools (the hub's hub/project_lead/tools.ts and checker.ts), and
// project_files (the hub's intake/tools.ts), which lists a project's files on its machine for the app's @-mention.
//
// What differs from the hub: a tool that asks the node (a lead stopped, the file list) holds no
// transaction while it answers; what it writes after is one transaction with its event. A bot's sign-ins are the
// workspace's (src/browser/signins.ts): forgetting them asks no machine. What a project paid and the card it pays
// with are ./purchases.ts; the asks between projects are the orders area's.
import type { ApprovalMode, AutoApproved, ProjectApprovals, ProjectRef, ProjectSummary, ToolMap } from "fleetd/contracts";
import { siteOf } from "fleetd/hub/project_lead/sites";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { append, type Call, type Caller, eventsFirst, failure, isHuman, requireRole, together, type Tx, unknownProject } from "../area.ts";
import { forget as forgetSignins } from "../browser/signins.ts";
import { dropLegacyProfile } from "../plugs/machines.ts";
import { type Ctx, fromMachine, inTx, nodeCall, READ_TIMEOUT_MS } from "./discover.ts";
import { MachineError } from "./seams.ts";
import { issuesSince, settleTrains } from "./settings.ts";
import { projectGet } from "./store.ts";
import { botSettingsPath } from "../settings_path.ts";

type In<N extends keyof ToolMap> = ToolMap[N]["input"];
type Out<N extends keyof ToolMap> = ToolMap[N]["output"];

export const CHECKER_MODEL = "claude-sonnet-5-5";
export const CHECKER_EFFORT = "medium";
export const AUTO_APPROVED_MAX = 200;
const MODES: ApprovalMode[] = ["ask", "checker", "yolo"];

const refOf = (input: { machineId: string; projectId: string }): ProjectRef => ({ machineId: input.machineId, projectId: input.projectId });

/** The project's summary: any project. */
async function summaryOf(tx: Tx, r: ProjectRef): Promise<ProjectSummary> {
  const p = await projectGet(tx, r);
  if (!p) throw unknownProject(r);
  return p;
}

/** `project.settings` with its title and archive: every open app reads the project again. */
async function changed(tx: Tx, clock: Clock, project: ProjectSummary, summary: string): Promise<void> {
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "project.settings",
    machineId: project.machineId,
    projectId: project.projectId,
    summary,
    data: { title: project.title, archivedAt: project.archivedAt ?? null },
  });
}

// ---- Approvals (project_lead/checker.ts).

/** How the project's risky actions are approved (checker.ts `approvals`): chat's tool prompts read it too. */
export async function approvalsOf(tx: Tx, r: ProjectRef): Promise<ProjectApprovals> {
  const [row] = await tx<{ mode: string }[]>`select mode from project_approvals where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return { mode: MODES.find((m) => m === row?.mode) ?? "checker", defaults: true, model: CHECKER_MODEL, effort: CHECKER_EFFORT } as ProjectApprovals;
}

// For chat's tool prompts (the hub's project_lead/store.ts and checker_turn.ts): a site the person allowed, and the log of
// what ran without asking.

/** Whether the project's lead may open `site` without asking (store.ts `siteAllowed`). */
export async function siteAllowed(tx: Tx, r: ProjectRef, site: string): Promise<boolean> {
  return (await tx`select 1 from project_sites where machine_id = ${r.machineId} and project_id = ${r.projectId} and site = ${site}`).length > 0;
}

/** A person approved a first visit to `site`: it opens without asking from now on (store.ts `allowSite`). */
export async function allowSite(tx: Tx, clock: Clock, r: ProjectRef, site: string, by: string): Promise<void> {
  await tx`insert into project_sites (machine_id, project_id, site, allowed_ms, allowed_by) values (${r.machineId}, ${r.projectId}, ${site}, ${clock.now()}, ${by})
    on conflict do nothing`;
}

/** An entry in the project's auto-approved log (checker_turn.ts `autoApproved`'s insert). */
export async function autoApprovedAdd(tx: Tx, r: ProjectRef, atMs: number, entry: AutoApproved): Promise<void> {
  await tx`insert into project_auto_approved (machine_id, project_id, at_ms, data) values (${r.machineId}, ${r.projectId}, ${atMs}, ${entry}::jsonb)`;
}

/**
 * The actions the project ran without asking, newest first: `limit` of them (`AUTO_APPROVED_MAX` when absent),
 * older than the row `before` when given. `older` is the next page's cursor; `total` counts the whole log.
 */
async function autoApproved(tx: Tx, r: ProjectRef, page: { limit?: number; before?: number }): Promise<{ log: AutoApproved[]; older?: number; total: number }> {
  const limit = Math.min(Math.max(page.limit ?? AUTO_APPROVED_MAX, 1), AUTO_APPROVED_MAX);
  const [rows, [count]] = await together(
    tx<{ n: string; data: string }[]>`
      select n, data from project_auto_approved where machine_id = ${r.machineId} and project_id = ${r.projectId} and n < ${page.before ?? Number.MAX_SAFE_INTEGER}
      order by n desc limit ${limit + 1}`,
    tx<{ total: string }[]>`select count(*) as total from project_auto_approved where machine_id = ${r.machineId} and project_id = ${r.projectId}`,
  );
  const shown = rows.slice(0, limit);
  const log = shown.flatMap((row) => {
    try {
      return [(typeof row.data === "string" ? JSON.parse(row.data) : row.data) as AutoApproved];
    } catch {
      return [];
    }
  });
  const last = shown[shown.length - 1];
  return { log, ...(rows.length > limit && last !== undefined ? { older: Number(last.n) } : {}), total: Number(count?.total ?? 0) };
}

// ---- The node's part.

/** Ends the lead's process, its turn first. Best effort: a lead on an offline machine stays stopped there. */
async function stopLead(c: Ctx, r: ProjectRef): Promise<void> {
  // On the machine its thread runs on: its bot's, or fleetd's computers while that machine is down.
  const [lead] = await inTx(c, (tx) => tx<{ thread_id: string; on: string }[]>`
    select thread_id, coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`);
  if (!lead) return;
  const m = lead.on;
  await nodeCall(c, m, "interrupt", { op: "interrupt", sessionId: lead.thread_id, reason: "stopped by the person" }, READ_TIMEOUT_MS).catch(() => {});
  await nodeCall(c, m, "stop", { op: "stop", sessionId: lead.thread_id, removeWorktree: false }, READ_TIMEOUT_MS).catch((error) => {
    console.info(`an archived project's lead was not stopped now: ${(error as Error).message}`);
  });
}

/** `project_archive`: any project archives; archived, its lead is stopped and starts again only once it is back. */
export async function archive(c: Ctx, caller: Caller, input: In<"project_archive">): Promise<Out<"project_archive">> {
  const r = refOf(input);
  requireRole(caller, "operate", r.machineId);
  const on = input.archived !== false;
  const before = await inTx(c, (tx) => summaryOf(tx, r));
  if (on === (before.archivedAt !== undefined)) return { project: before };
  await inTx(c, async (tx) => {
    await tx`insert into project_settings (machine_id, project_id, archived_ms, archived_by, issues_since_ms)
      values (${r.machineId}, ${r.projectId}, ${on ? c.clock.now() : null}, ${on ? (caller.person?.personId ?? null) : null}, ${issuesSince(c)})
      on conflict (team_id, machine_id, project_id) do update set archived_ms = excluded.archived_ms, archived_by = excluded.archived_by, issues_since_ms = excluded.issues_since_ms`;
    // As the lead's own archiving takes it with its event: an order being written from an issue is there first, or sees this.
    await eventsFirst(tx);
    await settleTrains(tx, [r]);
  });
  if (on) await stopLead(c, r);
  return await inTx(c, async (tx) => {
    const project = await summaryOf(tx, r);
    await changed(tx, c.clock, project, `${project.title} ${on ? "archived" : "back"}`);
    return { project, next: on ? "Its chat, memory and folder stay; project_archive with archived false brings it back." : "Its lead starts with the next chat message." };
  });
}

async function sitesOf(tx: Tx, r: ProjectRef) {
  const rows = await tx<{ site: string; allowed_ms: string; allowed_by: string }[]>`
    select site, allowed_ms, allowed_by from project_sites where machine_id = ${r.machineId} and project_id = ${r.projectId} order by site`;
  return rows.map((row) => ({ site: row.site, allowedAt: isoMs(Number(row.allowed_ms)), allowedBy: row.allowed_by }));
}

export async function sites({ tx, caller }: Call, input: In<"project_sites">): Promise<Out<"project_sites">> {
  const r = refOf(input);
  requireRole(caller, "read", r.machineId);
  const [proj, list] = await together(projectGet(tx, r), sitesOf(tx, r));
  if (!proj) throw unknownProject(r);
  return { sites: list, ...(list.length === 0 ? { next: "None yet: its first fetch or visit to a site asks the person, and approving it adds the site." } : {}) };
}

export async function siteRevoke({ tx, caller }: Call, input: In<"project_site_revoke">): Promise<Out<"project_site_revoke">> {
  const r = refOf(input);
  requireRole(caller, "operate", r.machineId);
  await summaryOf(tx, r);
  const site = siteOf(input.site) ?? input.site;
  await tx`delete from project_sites where machine_id = ${r.machineId} and project_id = ${r.projectId} and site = ${site}`;
  return { sites: await sitesOf(tx, r), next: `Its next fetch or visit to ${site} asks again.` };
}

export async function approvals({ tx, caller }: Call, input: In<"project_approvals">): Promise<Out<"project_approvals">> {
  const r = refOf(input);
  requireRole(caller, "read", r.machineId);
  const page = { ...(input.limit === undefined ? {} : { limit: input.limit }), ...(input.before === undefined ? {} : { before: input.before }) };
  const [proj, mode, auto] = await together(projectGet(tx, r), approvalsOf(tx, r), autoApproved(tx, r, page));
  if (!proj) throw unknownProject(r);
  return { approvals: mode, ...auto };
}

/** A person sets how their project's risky actions are approved: only a person, never an agent, not even its own lead. */
export async function approvalsSet({ tx, caller, clock }: Call, input: In<"project_approvals_set">): Promise<Out<"project_approvals_set">> {
  const r = refOf(input);
  requireRole(caller, "operate", r.machineId);
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person decides what their bot does without asking.", `Change it in the app: ${botSettingsPath(undefined, "Rules", "Ask me before it acts")}.`);
  }
  // An older app's model and effort are taken and ignored: the checker runs on the hub's.
  return { approvals: await setApprovals(tx, clock, await summaryOf(tx, r), input.mode) };
}

/** Sets the project's approval mode, once the caller may (a person, or a lead making it stricter: ./tighten.ts). */
export async function setApprovals(tx: Tx, clock: Clock, project: ProjectSummary, mode: ApprovalMode, by?: string): Promise<ProjectApprovals> {
  const r = { machineId: project.machineId, projectId: project.projectId };
  await tx`insert into project_approvals (machine_id, project_id, mode) values (${r.machineId}, ${r.projectId}, ${mode})
    on conflict (team_id, machine_id, project_id) do update set mode = excluded.mode`;
  const set = await approvalsOf(tx, r);
  await changed(tx, clock, project, `${project.title}'s approvals: ${set.mode}${by === undefined ? "" : `, by ${by}`}`);
  return set;
}

/** "Forget browser sign-ins": the bot's saved set is the workspace's (src/browser/signins.ts), so no machine is asked.
 * A bot on fleetd's computers loses the profile it kept there before saved sign-ins too; one on a person's own machine
 * has its node drop its own at its next session (its epoch is past 0 now). */
export async function signinsForget(c: Ctx, caller: Caller, input: In<"project_signins_forget">): Promise<Out<"project_signins_forget">> {
  const r = refOf(input);
  requireRole(caller, "operate", r.machineId);
  await inTx(c, async (tx) => {
    const project = await summaryOf(tx, r);
    await forgetSignins(tx, r, c.clock.now());
    await changed(tx, c.clock, project, `${project.title}'s browser sign-ins forgotten`);
  });
  if (r.machineId === RUNNER_ID) {
    await dropLegacyProfile(c.service, c.team, r.projectId).catch((error: unknown) => {
      // Its next session drops it instead, as the epoch says it was forgotten.
      console.warn(`projects: ${c.team}: the browser profile ${r.projectId} kept before saved sign-ins wasn't deleted yet: ${failure(error)}`);
    });
  }
  return { ok: true, next: "Its next browser session, on any computer, starts signed out of every site." };
}

/** A JS string's first `n` UTF-16 units, as js_take cuts the query the node gets. */
const jsTake = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n));

/** `project_files`: the project's files on its machine whose path matches the query, for the app's @-mention. */
export async function projectFiles(c: Ctx, caller: Caller, input: In<"project_files">): Promise<Out<"project_files">> {
  requireRole(caller, "read", input.machineId);
  let out: Awaited<ReturnType<typeof nodeCall>>;
  try {
    out = await nodeCall(c, input.machineId, "read", { op: "list_files", projectId: input.projectId, query: jsTake(input.query ?? "", 200), limit: Math.min(50, Math.max(1, input.limit ?? 20)) }, 15_000);
  } catch (error) {
    throw fromMachine(error);
  }
  if (out.kind !== "files") throw fromMachine(MachineError.failed(input.machineId, "read", "the node sent no file list"));
  const paths = out.paths.filter((p) => p.length >= 1 && p.length <= 1000).slice(0, 50);
  return { paths, ...(out.truncated ? { truncated: true } : {}) };
}
