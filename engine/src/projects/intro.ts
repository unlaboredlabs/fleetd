// A new bot's lead says hello (the hub's hub/projects/intro.ts). Its project.added remembers which hello, even if
// the lead can't start until later. Unless the person wrote first, the lead retries once
// - its machine comes online (the leads loop's `machine.online`), or fleetd's computers become available again:
//   an INTRO_JOB for that machine;
// - its first repo comes in (./repos.ts `attachCheckout`);
// - a workspace key tests well (claude_account_test, gemini_key_test): an INTRO_JOB for every machine.
import { randomUUID } from "node:crypto";
import type { ProjectAddedData, ProjectRef } from "fleetd/contracts";
import { acquireLease, addJob, failure, outsideJob, releaseLease, type Service, soonKind, type Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { ensureChat } from "../chat/flow.ts";
import { held } from "../chat/messages.ts";
import { leadGet } from "../leads/lead_wakes.ts";
import { prompts } from "../leads/prompts.ts";
import { isConnectModel, isSwitchOnModel } from "../leads/no_model.ts";
import { autoStart } from "../leads/start.ts";
import { projectGet } from "./store.ts";
import { CLONE_TIMEOUT_MS } from "./discover.ts";

type Hello = NonNullable<ProjectAddedData["hello"]>;

const attaching = (r: ProjectRef) => `intro-repo:${JSON.stringify([r.machineId, r.projectId])}:`;

/** Concurrent attachments can reach different instances. Keep each visible from preflight through the clone. */
export async function pendingRepo(service: Service, team: string, r: ProjectRef) {
  const name = attaching(r) + randomUUID();
  const holder = service.instance.id;
  const tracked = await service.db.transaction(team, async (tx) => {
    const [pending] = await introsWaiting(tx, r.machineId, r.projectId);
    if (!pending?.wait) return false;
    const seconds = CLONE_TIMEOUT_MS / 1000 + 300;
    await acquireLease(tx, name, holder, seconds);
    await tx`update project_settings set intro_repo_requested = true where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    await addJob(tx, INTRO_JOB, r, seconds);
    return true;
  });
  return async (attached: boolean) => {
    if (!tracked) return;
    await service.db.transaction(team, (tx) => releaseLease(tx, name, holder));
    if (!attached) void resumeIntro(service, team, r);
  };
}

/** The job that starts the intros held on a machine (`machineId`), or on every machine (none). */
export const INTRO_JOB = "projects.intros";
// A person waits on it: the first read is what Get started shows them.
soonKind(INTRO_JOB);

/** Queues the held intros' start, once this transaction commits: on `machineId`, or every machine. */
export const resumeLater = (tx: Tx, machineId?: string) => addJob(tx, INTRO_JOB, machineId === undefined ? {} : { machineId });

/** Starts a new bot's lead on its intro turn; `again`, a held one retried. Never throws: the bot is made either way. */
export async function startIntro(service: Service, team: string, r: ProjectRef, hello: Hello, waitForRepo = false, again = false): Promise<void> {
  try {
    const prompt = await service.db.transaction(team, async (tx) => {
      const project = await projectGet(tx, r);
      if (!project) return undefined;
      if (waitForRepo && !project.repos?.length) {
        const [failed] = await tx`select 1 from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and intro_repo_requested and not exists (select 1 from leases where starts_with(name, ${attaching(r)}) and expires_at > now())`;
        if (!failed) return undefined;
      }
      if (await leadGet(tx, r) || (await held(tx, r)).length) return undefined;
      await ensureChat(tx, service.clock, r);
      return (await prompts(tx).current(r)).render("lead.intro", {
        project: project.title,
        which: hello === "first" ? "the first bot in this workspace" : "a later bot in this workspace",
      });
    });
    if (prompt === undefined) return;
    const out = await autoStart(service, team, r, prompt, false, { kind: "background", hello: true });
    if (out.kind === "held") {
      console.info(`projects: the intro of ${r.machineId}/${r.projectId} waits: ${out.message}`);
      if (!again) {
        const text = isSwitchOnModel(out.error) ? "Switch on a model and I’ll start." : isConnectModel(out.error) ? "Connect a model and I’ll start." : "The lead will say hello as soon as it can start.";
        await service.db.transaction(team, (tx) => recordActivity(tx, service.clock, r, { kind: "lead", label: "Waiting to start intro", detail: text, text }));
      }
    }
  } catch (error) {
    console.warn(`projects: the intro of ${r.machineId}/${r.projectId} was not started: ${failure(error)}`);
  }
}

/** The bots made with an intro whose lead never started, on `machineId` or any machine: no lead yet, so nobody wrote
 * either. */
async function introsWaiting(tx: Tx, machineId?: string, projectId?: string) {
  return tx<{ machineId: string; projectId: string; hello: Hello; wait: boolean }[]>`
    select e.machine_id as "machineId", e.project_id as "projectId", coalesce(e.data #>> '{data,hello}', 'first') as hello,
      coalesce(e.data #>> '{data,intro}' = 'true', false) as wait
    from events e join projects p using (team_id, machine_id, project_id)
    left join leads l using (team_id, machine_id, project_id)
    where e.type = 'project.added' and l.thread_id is null
      and not exists (select 1 from events started where started.machine_id = e.machine_id and started.project_id = e.project_id and started.type = 'lead.started')
      and (e.data #>> '{data,hello}' is not null or e.data #>> '{data,intro}' = 'true')
      ${machineId === undefined ? tx`` : tx`and e.machine_id = ${machineId}`}
      ${projectId === undefined ? tx`` : tx`and e.project_id = ${projectId}`}`;
}

/** Starts `r`'s intro if it waits: its first repo just came in. */
export async function resumeIntro(service: Service, team: string, r: ProjectRef): Promise<void> {
  const [pending] = await service.db.transaction(team, (tx) => introsWaiting(tx, r.machineId, r.projectId));
  if (pending) await startIntro(service, team, r, pending.hello, pending.wait, true);
}

/** INTRO_JOB: the intros held on its machine (or every machine) started, one after another. */
export const introJob = outsideJob(
  async ({ service, team }, job) => {
    const { machineId, projectId } = job.data as Partial<ProjectRef>;
    const waiting = await service.db.transaction(team, async (tx) => {
      if (machineId && projectId) await tx`delete from leases where starts_with(name, ${attaching({ machineId, projectId })}) and expires_at <= now()`;
      return introsWaiting(tx, machineId, projectId);
    });
    for (const { machineId, projectId, hello, wait } of waiting) await startIntro(service, team, { machineId, projectId }, hello, wait, true);
  },
);
