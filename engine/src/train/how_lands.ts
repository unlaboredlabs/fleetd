// How a repo's changes land, a person's choice per repo (`repo_landing`): through pull requests, as without a row, or in
// fleetd without them. It is read once, as a new change is handed in; a change's own number says from then on which way
// it goes, so a choice moves nothing that is under way.
//
// Only `project_settings_set` with an admin's own key writes it, for every bot with the repo at once, as they share its
// train. "In fleetd" is taken only after a fresh look at the repo's rules and workflows (./how_lands_reads.ts, judged by the
// shared fleetd/hub/train/how_lands). The settings never wait on GitHub for that: they answer with the look kept on the
// row, one older than KEPT_MS is taken again beside the answer, and every open app is told when that changes the words.
//
// Not offered yet (`choice(service).offered`): what people and agents need around such a change comes first. Until then
// the settings say nothing of it and ask the database nothing more.
import type { Change, Landing, ProjectRef, ProjectRepo, RepoLanding } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { type LandingLook, landingNotes, lookAt, NOT_READ, otherHost } from "fleetd/hub/train/how_lands";
import { RULES_HELD } from "fleetd/hub/train/notes";
import { ToolError } from "fleetd/shared/errors";
import { isOwn, repoOfKey } from "fleetd/shared/git_host";
import { append, type Caller, isHuman, perInstance, type Service, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { onGithub } from "../hosts/index.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import type { LandingReads } from "./how_lands_reads.ts";
import { wake } from "./wake.ts";
import { warnHourly } from "./warn.ts";

/** How long a look at a repo answers the settings before an open takes it again. */
export const KEPT_MS = 10 * 60_000;

/** This instance's own; a test offers the choice and puts a stand-in in `reads`. */
export const choice = perInstance(() => ({ offered: false, reads: undefined as LandingReads | undefined, looking: new Map<string, Promise<unknown>>() }));

// Made at the first look, not as the module loads: the projects area's settings, which call this, load before the train's deps do.
async function readsOf(service: Service): Promise<LandingReads> {
  const held = choice(service);
  if (!held.reads) {
    const { landingReads } = await import("./how_lands_reads.ts");
    held.reads = landingReads();
  }
  return held.reads;
}

/** How new changes of `repo` land now. A value this version doesn't know is pull requests. */
export async function howLands(tx: Tx, repo: string): Promise<"pull_requests" | "fleetd"> {
  const [row] = await tx<{ how: string }[]>`select how from repo_landing where repo = ${repo.toLowerCase()}`;
  return row?.how === "fleetd" ? "fleetd" : "pull_requests";
}

/** The repos of `list` on a git host fleetd works with, lowercased, each once. */
const hosted = (list: ProjectRepo[]): string[] => [...new Set(list.flatMap((x) => (x.repoKey ? repoOfKey(x.repoKey.toLowerCase()) ?? [] : [])))];

/** One repo's choice, and its host's rules as last looked at. */
export type KeptLanding = { repo: string; how: Landing; set?: RepoLanding["set"]; look?: LandingLook; lookMs?: number };

/** What is kept for each of a bot's repos. */
export async function keptLandings(tx: Tx, repos: ProjectRepo[]): Promise<KeptLanding[]> {
  const names = hosted(repos);
  if (names.length === 0) return [];
  const rows = await tx<{ repo: string; how: string; set_by: string | null; set_ms: string | null; look: LandingLook | null; look_ms: string | null; name: string | null }[]>`
    select l.repo, l.how, l.set_by, l.set_ms, l.look, l.look_ms, p.name from repo_landing l left join people p on p.team_id = l.team_id and p.person_id = l.set_by
    where l.repo = any (string_to_array(${names.join("\n")}, E'\n'))`;
  return names.map((repo): KeptLanding => {
    const row = rows.find((r) => r.repo === repo);
    return {
      repo,
      how: row?.how ?? "pull_requests",
      ...(row?.set_by != null && row.name !== null ? { set: { at: isoMs(Number(row.set_ms)), by: { personId: row.set_by, name: row.name } } } : {}),
      ...(row?.look_ms != null && row.look ? { look: row.look, lookMs: Number(row.look_ms) } : {}),
    };
  });
}

/** The settings' answer of them, with a new look begun for each that has none or an old one (no transaction is open). */
export function landingsShown(service: Service, team: string, r: ProjectRef, kept: KeptLanding[], bot: { sharedWith: ReadonlyMap<string, string[]>; canSet: boolean; verifies: boolean }): RepoLanding[] {
  return kept.map(({ repo, how, set, look, lookMs }): RepoLanding => {
    const now = onGithub(repo) ? look : otherHost(repo);
    if (onGithub(repo) && (lookMs === undefined || service.clock.now() - lookMs >= KEPT_MS)) lookBeside(service, team, r, repo, look);
    const cant = now ? now.cant : NOT_READ;
    const notes = now ? landingNotes(now, bot.verifies) : [];
    const others = bot.sharedWith.get(repo) ?? [];
    return { repo, how, canSet: bot.canSet, ...(set ? { set } : {}), ...(cant ? { cant } : {}), ...(notes.length > 0 ? { notes } : {}), ...(others.length > 0 ? { sharedWith: others } : {}) };
  });
}

/** Keeps `look`, taken at `startedMs`; one begun later stays. */
async function keep(tx: Tx, repo: string, look: LandingLook, startedMs: number): Promise<boolean> {
  const kept = await tx`insert into repo_landing (repo, look, look_ms) values (${repo}, ${JSON.stringify(look)}::text::jsonb, ${startedMs})
    on conflict (team_id, repo) do update set look = excluded.look, look_ms = excluded.look_ms where repo_landing.look_ms is null or repo_landing.look_ms <= excluded.look_ms returning 1`;
  if (kept.length && !look.cant) await tx`delete from train_waits where repo = ${repo} and kind = 'landing_rule'`;
  return kept.length > 0;
}

const lookNow = async (service: Service, team: string, repo: string): Promise<LandingLook> => lookAt(repo, await (await readsOf(service)).facts(service, team, repo));

/** Refresh the answer shared by the settings and the train. A concurrent, newer read wins. */
async function refreshLook(service: Service, team: string, r: ProjectRef, repo: string, was?: LandingLook | null): Promise<LandingLook> {
  const started = service.clock.now();
  const now = await lookNow(service, team, repo);
  return service.db.transaction(team, async (tx) => {
    if (!(await keep(tx, repo, now, started))) {
      const [newer] = await tx<{ look: LandingLook }[]>`select look from repo_landing where repo = ${repo}`;
      return newer!.look;
    }
    if (!Bun.deepEquals(now, was)) {
      await append(tx, service.clock, { at: isoMs(service.clock.now()), type: "project.settings", machineId: r.machineId, projectId: r.projectId, summary: `fleetd looked at how ${repo}'s changes can land`, data: { landing: repo } });
    }
    return now;
  });
}

/** Only direct changes wait on a new restriction, even after a switch back to PRs. Share one read
 * per minute while polling, but ask again before preparing the branch and before moving main. */
export async function landingHold(service: Service, team: string, change: Change, fresh = false): Promise<string | undefined> {
  if (!isOwn(change.prNumber)) return;
  const { repo, projectRef: r } = change;
  const { db, clock } = service;
  const started = clock.now();
  const [row] = await db.transaction(team, (tx) => tx<{ look: LandingLook | null; look_ms: string | null }[]>`
    select look, look_ms from repo_landing where repo = ${repo}`);
  let look = row?.look;
  if (fresh || !look || started - Number(row?.look_ms) >= 60_000 || change.lastError === RULES_HELD + NOT_READ.line) {
    try {
      look = await refreshLook(service, team, r, repo, look);
    } catch (error) {
      warnHourly(service, `landing ${team}\0${repo}`, (error as Error).message, `train: ${repo}'s rules not read: ${(error as Error).message}`);
      return RULES_HELD + NOT_READ.line;
    }
  }
  const { cant } = look;
  if (!cant) return;
  // One notice per affected bot for the whole pause, including across pushes and restarts.
  await db.transaction(team, async (tx) => {
    const first = await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
      values (${`landing:${repo}:${r.machineId}/${r.projectId}`}, 'landing_rule', ${repo}, ${cant.line}, ${started}, 'told')
      on conflict do nothing returning 1`;
    if (first.length) await wake(tx, clock, r, `Changes without pull requests in ${repo} are on hold. ${cant.line} Tell the person once. The train will resume on its own when the rule allows it.`);
  });
  return RULES_HELD + cant.line;
}

function lookBeside(service: Service, team: string, r: ProjectRef, repo: string, was: LandingLook | undefined): void {
  const { looking } = choice(service);
  const key = `${team}\u0000${repo}`;
  if (looking.has(key)) return;
  const look = refreshLook(service, team, r, repo, was)
    .catch((error: Error) => warnHourly(service, `landing ${key}`, error.message, `train: ${repo}'s rules not read for how its changes land: ${error.message}`))
    .finally(() => looking.delete(key));
  looking.set(key, look);
}

export const landingNext = (repo: string, how: Landing) =>
  how === "fleetd"
    ? `New changes of ${repo} land in fleetd from now on, without pull requests. Those under way end as they began, and pull requests from people outside land as before.`
    : `New changes of ${repo} land through pull requests from now on. Those under way end as they began.`;

/**
 * Sets how `repo`'s changes land from now on, once the caller is known to administer the bot (projects/admin_only.ts);
 * `repos` are the bot's and `bots` every live bot with the repo. Tells the apps and leads of each; the call's `next`.
 */
export async function setLanding(service: Service, team: string, caller: Caller, asked: { repo: string; how: Landing }, repos: ProjectRepo[], botsWith: (tx: Tx, repo: string) => Promise<ProjectRef[]>): Promise<string> {
  const { how } = asked;
  const repo = asked.repo.toLowerCase();
  if (how !== "pull_requests" && how !== "fleetd") throw new ToolError("invalid", `${how} isn't a way changes land.`, "Give pull_requests or fleetd.");
  const person = isHuman(caller) ? caller.person : undefined;
  if (!person) throw new ToolError("forbidden", "Only a person picks how a repo's changes land.", "Ask an owner or admin to set How changes land in the bot's settings.");
  if (!hosted(repos).includes(repo)) throw new ToolError("invalid", `${asked.repo} is not one of this bot's repos.`, "Give one of its repos.");
  if (how === "fleetd") {
    const started = service.clock.now();
    const look = onGithub(repo)
      ? await lookNow(service, team, repo).catch((error: Error): LandingLook => {
          warnHourly(service, `landing ${team}\u0000${repo}`, error.message, `train: ${repo}'s rules not read for how its changes land: ${error.message}`);
          throw new ToolError("failed", NOT_READ.line);
        })
      : otherHost(repo);
    if (onGithub(repo)) await service.db.transaction(team, (tx) => keep(tx, repo, look, started));
    if (look.cant) throw new ToolError("invalid", look.cant.line);
  }
  await service.db.transaction(team, async (tx) => {
    const changed = await tx`insert into repo_landing (repo, how, set_by, set_ms) values (${repo}, ${how}, ${person.personId}, ${service.clock.now()})
      on conflict (team_id, repo) do update set how = excluded.how, set_by = excluded.set_by, set_ms = excluded.set_ms where repo_landing.how <> excluded.how returning 1`;
    if (changed.length === 0) return;
    const summary = how === "fleetd" ? `${repo}'s changes land without pull requests now` : `${repo}'s changes land through pull requests now`;
    await forEveryBot(tx, "how a repo's changes land is every bot's that has it", async () => {
      for (const bot of await botsWith(tx, repo)) {
        await append(tx, service.clock, { at: isoMs(service.clock.now()), type: "project.settings", machineId: bot.machineId, projectId: bot.projectId, summary, data: { repo, how } });
        await wakeLead(tx, service.clock, bot, { kind: "line", line: "quiet", text: `${caller.name} set How changes land for ${repo}: ${landingNext(repo, how)}` });
      }
    });
  });
  return landingNext(repo, how);
}
