// The repo's own skills, read from the project's machine (the hub's hub/skills/tools.ts `repoSkills` and skill_get's
// `read_file`): a session call through the tasks area's executors, which reach the machine from any instance, with
// no transaction open. The hub asks its executors whether the node is connected and what it can; here that is the
// machine's link row, which whichever instance holds its socket keeps. Both follow the lead to where it runs now, its
// checkout there (`project_checkouts`), as the hub's `activeCheckout` does.
//
// A person's page never waits on the computer for a list it has given before (a remote read can take several seconds):
// it opens with the bot's last one, kept in its row (`project_settings.repo_skills`), and each open
// reads the computer again beside the answer. When that read finds another list, or fails where the last didn't,
// `skills.changed` tells the open apps, which list again: a skill added or removed shows by itself, and a failure is
// said above the last list, never hidden by it. A bot or an agent asks once and gets no event, so it waits for the
// fresh list, as everyone does while none is kept for this checkout.
import type { ProjectRef } from "fleetd/contracts";
import { CAP_SKILLS } from "fleetd/shared/node_link";
import type { RepoSkill } from "fleetd/shared/sessions";
import { perInstance, type Service, together, type Tx } from "../area.ts";
import { type Looks, lookAgain } from "../follower.ts";
import { leadTarget } from "../leads/runs_on.ts";
import { machineLink } from "../link/rows.ts";
import { ExecutorError, executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { fromExecutor } from "../tasks/reads/session.ts";
import { warnHourly } from "../train/warn.ts";
import { type RepoSkills, skillsChanged } from "./skills.ts";

/** Where the bot's repo is checked out now: the machine its lead runs on, and the bot's id on that machine. */
const activeCheckout = (service: Service, team: string, r: ProjectRef): Promise<ProjectRef> => service.db.transaction(team, (tx) => leadTarget(tx, r));

/** A bot's repo skills as its row keeps them: of which checkout, as of when, and why a later read of them failed. */
type Kept = { on: ProjectRef; skills: RepoSkill[]; asOf: number; why?: string };

/** The bot's kept list, when it is of the checkout `on`. */
async function keptOf(tx: Tx, bot: ProjectRef, on: ProjectRef): Promise<Kept | undefined> {
  const [row] = await tx<{ kept: Kept | null }[]>`select repo_skills as kept from project_settings where machine_id = ${bot.machineId} and project_id = ${bot.projectId}`;
  const kept = row?.kept;
  return kept && kept.on.machineId === on.machineId && kept.on.projectId === on.projectId ? kept : undefined;
}

/** The skills that were added, removed or described anew between two lists, by name. */
function differing(a: RepoSkill[], b: RepoSkill[]): string[] {
  const said = (s: RepoSkill) => JSON.stringify([s.path, s.name, s.origin, s.description]);
  const [before, after] = [new Set(a.map(said)), new Set(b.map(said))];
  return [...new Set([...a.filter((s) => !after.has(said(s))), ...b.filter((s) => !before.has(said(s)))].map((s) => s.name))];
}

/** The list as the computer says it now; why it couldn't, in its own words, never the hub's wrapping of them ("the node
 * on … refused or failed the read request"). */
async function ask(service: Service, team: string, on: ProjectRef): Promise<RepoSkill[] | string> {
  try {
    const out = await executors(service).call(team, on.machineId, "read", { op: "skills_list", projectId: on.projectId }, READ_TIMEOUT_MS);
    return (out as { kind?: string; skills?: RepoSkill[] }).kind === "skills" ? ((out as { skills: RepoSkill[] }).skills ?? []) : [];
  } catch (error) {
    return error instanceof ExecutorError && error.extra.nodeMessage !== undefined ? error.extra.nodeMessage : (error as Error).message;
  }
}

/** The list read now and kept, and the open apps told when it isn't what the kept one showed. */
async function readNow(service: Service, team: string, bot: ProjectRef, on: ProjectRef): Promise<RepoSkill[] | string> {
  const asOf = service.clock.now();
  const said = await ask(service, team, on);
  await service.db.transaction(team, async (tx) => {
    await tx`select 1 from project_settings where machine_id = ${bot.machineId} and project_id = ${bot.projectId} for update`;
    const was = await keptOf(tx, bot, on);
    // One that began later was kept meanwhile, or it failed with no list to say so over: nothing to keep.
    if ((was && was.asOf > asOf) || (typeof said === "string" && !was)) return;
    const now: Kept = typeof said === "string" ? { on, skills: was!.skills, asOf, why: said } : { on, skills: said, asOf };
    await tx`insert into project_settings (machine_id, project_id, repo_skills)
      select machine_id, project_id, ${JSON.stringify(now)}::text::jsonb from projects where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
      on conflict (team_id, machine_id, project_id) do update set repo_skills = excluded.repo_skills`;
    if (!was) return;
    const names = differing(was.skills, now.skills);
    if (names.length > 0 || was.why !== now.why) await skillsChanged(tx, service.clock, bot, names, "its repo");
  });
  return said;
}

/** Each bot's read beside an answer under way on this instance; `again` once another open came while it ran. */
const reading = perInstance((): Looks => new Map());

/** Once the reads under way on this instance end (tests). */
export async function skillReadsDone(service: Service): Promise<void> {
  await Promise.all([...reading(service).values()].map((r) => r.done));
}

/** Reads the list beside an answer: one at a time for a bot, and once more for the opens that came while it ran, whose
 * change it may have been too early to see. */
function readBeside(service: Service, team: string, bot: ProjectRef, on: ProjectRef): void {
  const key = [team, bot.machineId, bot.projectId, on.machineId, on.projectId].join("\u0000");
  void lookAgain(
    reading(service),
    key,
    async () => void (await readNow(service, team, bot, on)),
    (error) => warnHourly(service, `repo skills ${key}`, (error as Error).message, `skills: ${bot.projectId}'s repo skills not kept: ${(error as Error).message}`),
  );
}

export const repoSkills = perInstance(
  (): RepoSkills => ({
    async list(service, team, bot, wait) {
      const { r, link, kept } = await service.db.transaction(team, async (tx) => {
        const r = await leadTarget(tx, bot);
        const [link, kept] = await together(machineLink(tx, r.machineId), wait ? Promise.resolve(undefined) : keptOf(tx, bot, r));
        return { r, link, kept };
      });
      if (!link?.linked) return { skills: [], why: "No machine is online, so its repo's skills aren't listed." };
      if (!link.capabilities.includes(CAP_SKILLS)) return { skills: [], why: "The machine running this bot is too old to list its repo's skills; update fleetd there." };
      if (!kept) {
        const said = await readNow(service, team, bot, r);
        return typeof said === "string" ? { skills: [], why: said } : { skills: said };
      }
      readBeside(service, team, bot, r);
      return { skills: kept.skills, ...(kept.why === undefined ? {} : { why: `Its repo's skills are shown as last listed. ${kept.why}` }) };
    },
    async readFile(service, team, bot, path) {
      const r = await activeCheckout(service, team, bot);
      try {
        const out = await executors(service).call(team, r.machineId, "read", { op: "read_file", projectId: r.projectId, path }, READ_TIMEOUT_MS);
        return (out as { kind?: string; contents?: string }).kind === "file" ? (out as { contents?: string }).contents : undefined;
      } catch (error) {
        throw fromExecutor(error);
      }
    },
  }),
);
