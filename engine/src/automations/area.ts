// Automations, their webhooks and push (the hub's hub/automations and hub/push): what the area serves. The work is in
// ./automations.ts (automations and their runs), ./webhook.ts (the public route), ./push.ts (phones and the relay)
// and ./tools.ts; what it needs of other areas is in ./seams.ts.
//
// The hub's loops: its scheduler is the job `automations.fire`, one per schedule, and what it does at an order's
// end is `automations.settle`; the lead a run opened an order for is started by `automations.wake`, after the run
// commits. Its watchers' follower and sweep are the jobs ./watchers.ts adds for each look. Its push follower is `follow`, run by the instance holding the team's lease when the team has new events.
import type { AutomationRun } from "fleetd/contracts";
import { type Area, outsideJob, type Run, seeing } from "../area.ts";
import { onOrderEnded } from "../orders/workstreams.ts";
import { type Ctx, FIRE, fireJob, get, orderEnded, runEvent, SETTLE, settleProject, WAKE } from "./automations.ts";
import { mailJobs, NEW_MAIL } from "./mail.ts";
import { mailHook } from "./mail_deliveries.ts";
import { BADGES, behind, follow, followInBackground, refreshBadges } from "./push.ts";
import { type Seams, seams as served } from "./seams.ts";
import { tools } from "./tools.ts";
import { watcherJobs } from "./watchers.ts";
import { hook } from "./webhook.ts";
import { each, everyBot, ITS_BOT, keyless } from "../seeing.ts";
import { byBot, viewing } from "../viewer.ts";

// An order's end, in its transaction, ends its run and delivers what waited for it (the hub follows workstream.done
// and .state).
onOrderEnded((tx, projectRef, workstreamId, clock) => orderEnded({ tx, clock, seams: served }, projectRef, workstreamId));

const complain = (what: string, error: unknown) => console.error(`${what}: ${error instanceof Error ? error.message : String(error)}`);

export function automationsArea(seams: Seams): Area {
  const ctx = (run: Run): Ctx => ({ tx: run.tx, clock: run.clock, seams });
  return {
    name: "automations",
    abilities: [NEW_MAIL],
    tools: tools(seams),
    // The automation, or the mailbox, a delivery is for says whose bot it is.
    routes: keyless(everyBot("a delivery's own secret says which automation it is for"), [hook(seams), mailHook(seams)]),
    jobs: {
      ...each(everyBot("an automation is found by its id, and mail before it is known which bot's it is"), {
        ...watcherJobs(seams),
        ...mailJobs(seams),
        [BADGES]: outsideJob(({ service, team }, job) => refreshBadges(service, team, seams, job.data as Record<string, true>, job.attempts)),
        [FIRE]: (run, job) => fireJob(ctx(run), job.data as { automationId: string; dueMs: number }, job.attempts),
        // The lead is started with no transaction held (a launch waits on a machine): the job hands it over, and its
        // answer is told in a transaction of its own. An instance that stops meanwhile leaves the lead to the order's
        // own wake (orders' intake wakes it), and the run's event unsaid.
        async [WAKE](run, job) {
          const { automationId, runId } = job.data as { automationId: string; runId: string };
          const c = ctx(run);
          const a = await get(c, automationId);
          const [found] = await run.tx<{ data: AutomationRun }[]>`select data from automation_runs where run_id = ${runId}`;
          const w = found?.data.workstreamId;
          if (!a || !found || w === undefined) return;
          const { service, team } = run;
          void viewing(byBot(a.projectRef), async () => {
            let lead: string;
            try {
              const started = await seams.autoStart(service, team, a.projectRef, w);
              lead = "message" in started ? `it waits for the lead: ${started.message}` : started.kind === "running" ? "the lead has it" : "the lead started with it";
            } catch (error) {
              lead = `it waits for the lead: ${(error as Error).message}`;
            }
            await service.db.transaction(team, (tx) => runEvent({ tx, clock: service.clock, seams }, a, found.data, `opened ${w}; ${lead}`));
          }).catch((error) => complain("automation lead", error));
        },
      }),
      [SETTLE]: seeing(ITS_BOT, (run, job) => settleProject(ctx(run), (job.data as { projectRef: { machineId: string; projectId: string } }).projectRef)),
    },
    loops: ["automations", "push", "watchers"],
    events(service, team) {
      const run = (t: string) => follow(service, t, seams).then(
        () => {},
        (error) => complain("push", error),
      );
      if (team !== undefined) return followInBackground(service, () => run(team));
      followInBackground(service, () =>
        behind(service).then(
          async (teams) => void (await Promise.all(teams.map(run))),
          (error) => complain("push", error),
        ),
      );
    },
  };
}

export const area: Area = automationsArea(served);
