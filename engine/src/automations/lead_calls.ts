// The lead's automation calls (the hub's automations/calls.ts): create, list, update (pause and resume too), delete,
// run now, the runs and confirm, on the caller's own project. The leads area dispatches them (`LEAD_CALLS`, imported
// by src/leads/calls.ts) after the hub's policy, which keeps them from a task. The lead never sees a webhook secret:
// a person adds a webhook in the app. No lead call marks an automation `confirmed`, and a lead's change to what it
// runs or when unsets the mark.
import type { AutomationMail, AutomationSchedule, AutomationWatch } from "fleetd/contracts";
import { MAIL_NAME, MAIL_PROMPT } from "fleetd/hub/automations/mail";
import { fromCall } from "fleetd/hub/automations/model";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import type { Service } from "../area.ts";
import { leadLine, leadMayAdmin } from "../projects/admin_only.ts";
import { create, type Ctx, type Edit, list, open, own, pause, remove, runs, runWithPayload, update, zoneOfPerson } from "./automations.ts";
import { isCheckIn, WEBHOOK_BODY_MAX } from "./hub.ts";
import { mailAccounts, mailAsked, mailThere } from "./mail.ts";
import { type Seams, seams as served } from "./seams.ts";
import { MAIL_NEXT, mailPauseNext } from "./tools.ts";
import { deploysRefusal, reposRefusal } from "./watchers.ts";
import { botSettingsPath } from "../settings_path.ts";

type ScheduleCall = { cron?: string; at?: string; tz?: string };
type Handler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** How many runs automation_runs lists without a runId. */
const RUNS_LISTED = 20;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const pauseNext = (paused: boolean) => (paused ? "Paused: its schedule and webhook start nothing until you resume it." : "Resumed: its schedule goes on from now.");

/**
 * The calls as the leads area dispatches them, each in a transaction of its own as the caller's team. `seams` is read
 * when a call comes, not when the module loads: the leads area and this one import each other's functions.
 */
export function leadCalls(seamsOf: () => Seams): Readonly<Record<string, Handler>> {
  const as = <T>(service: Service, team: string, work: (c: Ctx) => Promise<T>) =>
    service.db.transaction(team, (tx) => work({ tx, clock: service.clock, seams: seamsOf() }));
  /** A schedule without a zone runs in `existingTz` (on edit) or the requester's zone (on create). */
  const schedule = async (c: Ctx, personId: string, call: unknown, existingTz?: string): Promise<AutomationSchedule> => {
    const s = call as ScheduleCall;
    const tz = s.tz ?? existingTz ?? (await zoneOfPerson(c.tx, personId, c.seams));
    return fromCall(s, () => tz);
  };
  return {
    automation_create: async (service, team, caller, call) => {
      const watch = call.watch as AutomationWatch | undefined;
      // The daily check-in is the person's to switch on, in the bot's settings.
      if (isCheckIn(watch)) {
        throw new ToolError("forbidden", "Only the person switches the daily check-in on.", "Tell them it is in the bot's settings, under Automations (on the phone, the bot's Info).");
      }
      if (call.mail === undefined && (call.name === undefined || call.prompt === undefined)) {
        throw new ToolError("invalid", "An automation needs a name and a prompt.", "Give both; only New mail has its own.");
      }
      // GitHub is asked with no transaction held.
      if (watch?.kind === "deploys") await deploysRefusal(service, team, seamsOf(), caller.projectRef);
      if (watch?.kind === "other" && typeof call.prompt === "string") await reposRefusal(service, team, seamsOf(), call.prompt);
      return as(service, team, async (c) => {
        const r = caller.projectRef;
        const actor = await leadMayAdmin(c.tx, caller, "automations");
        const when = call.schedule === undefined ? undefined : await schedule(c, actor.personId, call.schedule);
        const [automation] = await create(c, {
          projectRef: r,
          name: str(call.name) ?? MAIL_NAME,
          prompt: str(call.prompt) ?? MAIL_PROMPT,
          ...(when === undefined ? {} : { schedule: when }),
          ...(watch === undefined ? {} : { watch, schedule: { tz: when?.tz ?? (await zoneOfPerson(c.tx, actor.personId, c.seams)) } }),
          ...(call.mail === undefined ? {} : { mail: await mailAsked(c.tx, service, team, r, call.mail as AutomationMail) }),
          webhook: false,
          by: caller.by,
          askedBy: actor,
          confirmed: false,
        });
        await leadLine(c.tx, c.clock, actor, r, `Added the automation "${automation.name}"`);
        const s = automation.schedule;
        let next: string;
        if (automation.mail !== undefined) next = MAIL_NEXT;
        else if (automation.watch !== undefined) {
          next =
            `It first looks at ${automation.nextRunAt ?? "its next run"} and opens no order: it says one line in the chat only when ` +
            "something is off, and its row in the person's Automations shows what its looks cost.";
        } else if (automation.nextRunAt !== undefined && s?.at !== undefined) {
          next = `It runs once, at ${s.at} ${s.tz}, and opens an order for you then; it shows in the person's automations list until it has run. automation_delete cancels it.`;
        } else if (automation.nextRunAt !== undefined) {
          next =
            `Its first run is at ${automation.nextRunAt}; each run opens an order for you. A webhook trigger is added by a ` +
            `person in the app (${botSettingsPath(undefined, "Automations")}), where its secret URL is shown once.`;
        } else next = "It runs when you call automation_run or a person presses Run now; a schedule or a webhook makes it run by itself.";
        return { automation, next };
      });
    },
    automation_list: (service, team, caller) =>
      as(service, team, async (c) => {
        const found = await list(c, caller.projectRef);
        const mail = await mailAccounts(c.tx, service, team, caller.projectRef);
        return { automations: found, ...(mail === undefined ? {} : { mailAccounts: mail }), ...(found.length === 0 ? { next: "No automations yet; automation_create makes one." } : {}) };
      }),
    automation_update: (service, team, caller, call) =>
      as(service, team, async (c) => {
        const id = str(call.automationId) ?? "";
        const mine = await own(c, caller.projectRef, id);
        // A lead may pause the check-in or move its time zone, never switch it on or change what it does.
        if (isCheckIn(mine.watch)) {
          const s = call.schedule as ScheduleCall | undefined;
          const zoneOnly = s !== undefined && typeof s.tz === "string" && s.cron === undefined && s.at === undefined;
          const badKey = Object.entries(call).some(([k, v]) => v !== undefined && !["op", "automationId", "paused", "schedule"].includes(k));
          const okPause = call.paused === undefined || call.paused === true;
          const okSchedule = call.schedule === undefined || zoneOnly;
          if (badKey || !okPause || !okSchedule || (call.paused !== true && call.schedule === undefined)) {
            throw new ToolError("forbidden", "Only the person changes the daily check-in.", "Pausing it or changing its time zone is all a lead may do; the person switches it in the bot's settings.");
          }
        }
        const actor = await leadMayAdmin(c.tx, caller, "automations");
        const when: Edit["schedule"] = call.removeSchedule === true ? null : call.schedule !== undefined ? await schedule(c, actor.personId, call.schedule, mine.schedule?.tz) : undefined;
        // What it runs, or when, changed: the person's go-ahead covers only what they saw.
        const changesRun = call.prompt !== undefined || when !== undefined || call.mail !== undefined;
        let [automation] = await update(
          c,
          id,
          {
            ...(call.name === undefined ? {} : { name: call.name as string }),
            ...(call.prompt === undefined ? {} : { prompt: call.prompt as string }),
            ...(when === undefined ? {} : { schedule: when }),
            ...(call.watch === undefined ? {} : { watch: call.watch as AutomationWatch }),
            ...(call.mail === undefined ? {} : { mail: await mailAsked(c.tx, service, team, caller.projectRef, call.mail as AutomationMail) }),
            ...(changesRun ? { confirmed: false } : {}),
          },
          caller.by,
        );
        const paused = typeof call.paused === "boolean" ? call.paused : undefined;
        if (paused === false && mine.mail !== undefined) await mailThere(c.tx, service, team);
        if (paused !== undefined) automation = await pause(c, id, paused, caller.by);
        await leadLine(c.tx, c.clock, actor, caller.projectRef, `Changed the automation "${automation.name}"`);
        return { automation, ...(paused === undefined ? {} : { next: mine.mail === undefined ? pauseNext(paused) : mailPauseNext(paused) }) };
      }),
    // Its card, if the person approved it, already marked it: this call only says how it stands.
    automation_confirm: (service, team, caller, call) =>
      as(service, team, async (c) => {
        const automation = await own(c, caller.projectRef, str(call.automationId) ?? "");
        const next = automation.confirmed
          ? "The person lets it run on its own: its runs count as their go-ahead for what its prompt names."
          : "Not confirmed: only the person confirms it, on the card this call shows them in the bot's chat, or by editing it " +
            "in the app. Its runs still ask as any other action does.";
        return { automation, next };
      }),
    automation_delete: (service, team, caller, call) =>
      as(service, team, async (c) => {
        const id = str(call.automationId) ?? "";
        const gone = await own(c, caller.projectRef, id);
        const actor = await leadMayAdmin(c.tx, caller, "automations");
        await leadLine(c.tx, c.clock, actor, caller.projectRef, `Deleted the automation "${gone.name}"`);
        await remove(c, id, caller.by);
        return { automationId: id, next: "Deleted; orders its runs opened stay open." };
      }),
    automation_run: (service, team, caller, call) =>
      as(service, team, async (c) => {
        const id = str(call.automationId) ?? "";
        const mine = await own(c, caller.projectRef, id);
        const [, run] = await open(c, id, { kind: "manual", by: caller.by });
        // Its why is in a person's words; the lead gets the open order's id too.
        const busy = run.state === "skipped" ? (await runs(c, id, RUNS_LISTED)).find((x) => x.state === "running" && x.workstreamId !== undefined) : undefined;
        const next =
          run.workstreamId !== undefined
            ? `It opened ${run.workstreamId}; it reaches you as a new order.`
            : run.state === "running"
              ? mine.mail !== undefined ? "It looks for new mail now; what needs the person comes as an order." : "A watcher: it looks now and says one line in the chat only if something is off."
              : run.why !== undefined
                ? `Not run: ${run.why}${busy?.workstreamId === undefined ? "" : ` (${busy.workstreamId})`}.`
                : "";
        return { run, next };
      }),
    automation_runs: (service, team, caller, call) =>
      as(service, team, async (c) => {
        const id = str(call.automationId) ?? "";
        await own(c, caller.projectRef, id);
        const runId = str(call.runId);
        if (runId === undefined) return { runs: await runs(c, id, RUNS_LISTED) };
        const found = await runWithPayload(c, id, runId);
        if (!found) throw new ToolError("not_found", `${id} has no run ${runId}.`, "automation_runs without runId lists its runs.");
        const [run, payload] = found;
        return { runs: [run], ...(payload === null ? {} : { payload: [...payload].slice(0, WEBHOOK_BODY_MAX).join("") }) };
      }),
  };
}

/** What src/leads/calls.ts imports. */
export const LEAD_CALLS = leadCalls(() => served);
