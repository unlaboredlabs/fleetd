// Where Move to the cloud can go: each of the person's cloud workspaces this app already holds a key for, read with
// that key (no new sign-in): its facts as the workspace picker shows them (GET /accounts/v1/team) and whether it takes
// a move now (GET /transfer/v1/imports/check, which opens nothing). A key the workspace no longer takes is said as
// `signed_out`, so the sheet asks to sign in only then. An older cloud without the check is judged by its bot count,
// or by the move sign-in's own list of empty teams; the hub's own check before it packs has the last word.
import { z } from "zod";
import type { MoveTakes, MoveTarget, WorkspaceChoice } from "../../shared/cloud";
import type { HubId } from "../../shared/hubs";
import { ACCOUNTS_TEAM_INFO_PATH } from "../../shared/contracts";
import { orderedWorkspaces, readTeamInfo, type TeamInfo } from "../../shared/workspaces";
import type { Fetch } from "../pairing/hubHttp";
import { call, type KeyedTeam } from "./invites";

const Check = z.object({
  empty: z.boolean(),
  why: z.string().max(64).optional().catch(undefined),
  maxBytes: z.number().min(0).optional().catch(undefined),
});

const takesOf = (why: string | undefined): MoveTakes => (why === "busy" ? "busy" : why === "forbidden" ? "not_owner" : "has_data");

/** What one workspace is, read with this app's key there (GET /accounts/v1/team), and how that call went. */
async function readInfo(fetch: Fetch, team: KeyedTeam): Promise<{ info: TeamInfo; status?: number | undefined }> {
  const answer = await call(fetch, team, "GET", ACCOUNTS_TEAM_INFO_PATH);
  const read = answer.ok ? readTeamInfo(answer.body) : null;
  const fallback = { name: team.name, address: new URL(team.origin).host };
  const info = read === null ? fallback : { ...read, address: read.address ?? fallback.address };
  return { info, status: answer.ok ? undefined : answer.status };
}

/** One workspace: what it is, and whether it takes a move now. */
export async function moveTarget(fetch: Fetch, hub: HubId, team: KeyedTeam, emptyAtSignIn: boolean): Promise<MoveTarget> {
  const [read, check] = await Promise.all([readInfo(fetch, team), call(fetch, team, "GET", "/transfer/v1/imports/check")]);
  const base = { hub, ...read.info };
  const facts = read.info;
  if (check.ok) {
    const c = Check.safeParse(check.body);
    if (c.success) return { ...base, takes: c.data.empty ? "yes" : takesOf(c.data.why), ...(c.data.maxBytes === undefined ? {} : { maxBytes: c.data.maxBytes }) };
  }
  const status = check.ok ? undefined : check.status;
  if (status === 401 || read.status === 401) return { ...base, takes: "signed_out" };
  if (status === 403) return { ...base, takes: "not_owner" };
  if (!check.ok && status === undefined) return { ...base, takes: "offline" };
  // A cloud without the check: its bot count says, else the move sign-in's list of empty teams.
  if (facts.bots !== undefined) return { ...base, takes: facts.bots === 0 ? "yes" : "has_data" };
  return { ...base, takes: emptyAtSignIn ? "yes" : "has_data" };
}

const rank = (t: MoveTarget) => (t.takes === "yes" ? 0 : t.takes === "signed_out" ? 2 : 1);

/**
 * Every workspace, those that take a move first; within each, the picker's own order: the most recently used, then
 * ones with bots, then the longest joined.
 */
export async function moveTargets(fetch: Fetch, teams: ReadonlyArray<{ hub: HubId; team: KeyedTeam; emptyAtSignIn: boolean }>): Promise<MoveTarget[]> {
  const all = await Promise.all(teams.map((t) => moveTarget(fetch, t.hub, t.team, t.emptyAtSignIn)));
  return all.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (b.usedMs ?? -1) - (a.usedMs ?? -1) ||
      Number((b.bots ?? 0) > 0) - Number((a.bots ?? 0) > 0) ||
      (a.joinedMs ?? Infinity) - (b.joinedMs ?? Infinity) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * The account's workspaces for the picker after sign-in, each read with this app's key there, in the pickers' order
 * (shared/workspaces.ts). One that can't be read still lists, by the name and address this app has.
 */
export async function workspaceChoices(fetch: Fetch, teams: ReadonlyArray<{ hub: HubId; team: KeyedTeam }>): Promise<WorkspaceChoice[]> {
  return orderedWorkspaces(await Promise.all(teams.map(async (t) => ({ hub: t.hub, ...(await readInfo(fetch, t.team)).info }))));
}
