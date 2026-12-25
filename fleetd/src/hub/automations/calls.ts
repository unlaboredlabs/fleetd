// The lead's automation calls: create, list, update (pause and resume too), delete, run now, the runs and confirm,
// scoped to the caller's project by its session. The lead never sees a
// webhook secret: a person adds a webhook in the app, which shows its URL once. A task can make none of these.
//
// No lead call marks an automation `confirmed` (the person's go-ahead on its runs): only the person does, in the app or
// on the card `automation_confirm` brings them, which approvals files and settles. A lead's change to what it runs or
// when unsets the mark.
import type { AutomationMail, AutomationWatch, PersonRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { ofPerson } from "../leads/zone.ts";
import { type LeadCall, type LeadCaller, leadCalls } from "../leads/seams.ts";
import { botAdminRefusal, requireLeadForAdmin } from "../api/bot_admin.ts";
import { mailAccounts } from "../google/index.ts";
import { isCheckIn } from "../watchers/checkin.ts";
import { automations, type Edit, fromCall, WEBHOOK_BODY_MAX } from "./index.ts";
import { MAIL_NAME, MAIL_PROMPT, mailWords } from "./mail.ts";
import { botSettingsPath } from "../../shared/settings_path.ts";

/** A schedule in the lead's calls: a tz left out is the person's (`AutomationScheduleCall`). */
type AutomationScheduleCall = { cron?: string; at?: string; tz?: string };

export const OPS = [
  "automation_create",
  "automation_list",
  "automation_update",
  "automation_delete",
  "automation_run",
  "automation_runs",
  "automation_confirm",
] as const;

/** How many runs `automation_runs` lists without a runId. */
const RUNS_LISTED = 20;

const pauseNext = (paused: boolean, mail?: AutomationMail) =>
  mail !== undefined
    ? paused ? "Paused: it hears of no mail until you resume it." : `Resumed: it hears about ${mailWords(mail)} that comes from now on.`
    : paused ? "Paused: its schedule and webhook start nothing until you resume it." : "Resumed: its schedule goes on from now.";

export function registerLeadCalls(hub: Hub): void {
  for (const op of OPS) leadCalls(hub).register(op, (caller, call) => answer(hub, caller, call));
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

export async function answer(hub: Hub, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  const a = automations(hub);
  const r = caller.projectRef;
  const by = caller.by;
  // A schedule without a zone runs in the person's (D288).
  let person: PersonRef | undefined;
  const personZone = () => ofPerson(hub.db, person?.personId).tz;
  const id = str(call.automationId) ?? "";
  // A lead changes them only for an owner or admin, as the app does (W926).
  if (call.op === "automation_create" || call.op === "automation_update" || call.op === "automation_delete") {
    if (caller.agent.kind !== "lead") throw botAdminRefusal("automations");
    person = requireLeadForAdmin(hub, r, "automations");
  }
  switch (call.op) {
    case "automation_create": {
      // The daily check-in is the person's to switch on, in the bot's settings.
      if (isCheckIn(call.watch as AutomationWatch | undefined)) {
        throw new ToolError(
          "forbidden",
          "Only the person switches the daily check-in on.",
          "Tell them it is in the bot's settings, under Automations (on the phone, the bot's Info).",
        );
      }
      const schedule = call.schedule as AutomationScheduleCall | undefined;
      const mail = call.mail as AutomationMail | undefined;
      if (mail === undefined && (call.name === undefined || call.prompt === undefined)) {
        throw new ToolError("invalid", "An automation needs a name and a prompt.", "Give both; only New mail has its own.");
      }
      const [automation] = a.create({
        projectRef: r,
        name: (call.name as string | undefined) ?? MAIL_NAME,
        prompt: (call.prompt as string | undefined) ?? MAIL_PROMPT,
        ...(mail === undefined ? {} : { mail }),
        ...(schedule === undefined ? {} : { schedule: fromCall(schedule, personZone) }),
        ...(call.watch === undefined ? {} : { watch: call.watch as AutomationWatch, schedule: { tz: schedule?.tz ?? personZone() } }),
        webhook: false,
        by,
        ...(person ? { person } : {}),
        confirmed: false,
      });
      const s = automation.schedule;
      let next: string;
      if (automation.mail !== undefined) {
        next =
          `On: it hears about ${mailWords(automation.mail)} through ${automation.mail.account} that comes from now on. Tell the person so in one line. ` +
          "A mail that needs them opens an order for you; the rest stays in its runs, and nothing it starts is ever sent without them.";
      } else if (automation.watch !== undefined) {
        next =
          `It first looks at ${automation.nextRunAt ?? "its next run"} and opens no order: it says one line in the chat only when ` +
          "something is off, and its row in the person's Automations shows what its looks cost.";
      } else if (automation.nextRunAt !== undefined && s?.at !== undefined) {
        next =
          `It runs once, at ${s.at} ${s.tz}, and opens an order for you then; it shows in the person's automations list ` +
          "until it has run. automation_delete cancels it.";
      } else if (automation.nextRunAt !== undefined) {
        next =
          `Its first run is at ${automation.nextRunAt}; each run opens an order for you. A webhook trigger is added by a ` +
          `person in the app (${botSettingsPath(undefined, "Automations")}), where its secret URL is shown once.`;
      } else {
        next = "It runs when you call automation_run or a person presses Run now; a schedule or a webhook makes it run by itself.";
      }
      return { automation, next };
    }
    case "automation_list": {
      const list = a.list(r);
      const mailbox = mailAccounts(hub, r);
      return { automations: list, ...(mailbox.length === 0 ? {} : { mailAccounts: mailbox }), ...(list.length === 0 ? { next: "No automations yet; automation_create makes one." } : {}) };
    }
    case "automation_update": {
      const existing = a.own(r, id);
      // A lead may pause the check-in or move its time zone, never switch it on or change what it does.
      if (isCheckIn(existing.watch)) {
        const s = call.schedule as AutomationScheduleCall | undefined;
        const zoneOnly = s !== undefined && typeof s.tz === "string" && s.cron === undefined && s.at === undefined;
        const badKey = Object.entries(call).some(([k, v]) => v !== undefined && !["op", "automationId", "paused", "schedule"].includes(k));
        const okPause = call.paused === undefined || call.paused === true;
        const okSchedule = call.schedule === undefined || zoneOnly;
        if (badKey || !okPause || !okSchedule || (call.paused !== true && call.schedule === undefined)) {
          throw new ToolError("forbidden", "Only the person changes the daily check-in.", "Pausing it or changing its time zone is all a lead may do; the person switches it in the bot's settings.");
        }
      }
      const schedule: Edit["schedule"] =
        call.removeSchedule === true
          ? null
          : call.schedule !== undefined
            ? fromCall(call.schedule as AutomationScheduleCall, () => existing.schedule?.tz ?? personZone())
            : undefined;
      // What it runs, or when, changed: the person's go-ahead covers only what they saw.
      const changesRun = call.prompt !== undefined || schedule !== undefined || call.mail !== undefined;
      const edit: Edit = {
        ...(call.name === undefined ? {} : { name: call.name as string }),
        ...(call.prompt === undefined ? {} : { prompt: call.prompt as string }),
        ...(schedule === undefined ? {} : { schedule }),
        ...(call.watch === undefined ? {} : { watch: call.watch as AutomationWatch }),
        ...(call.mail === undefined ? {} : { mail: call.mail as AutomationMail }),
        ...(changesRun ? { confirmed: false } : {}),
      };
      let [automation] = a.update(id, edit, by);
      const paused = typeof call.paused === "boolean" ? call.paused : undefined;
      if (paused !== undefined) automation = a.pause(id, paused, by);
      if (paused !== undefined) return { automation, next: pauseNext(paused, automation.mail) };
      const heard = automation.mail !== undefined && call.mail !== undefined ? automation.mail : undefined;
      return {
        automation,
        ...(heard === undefined ? {} : { next: `It hears about ${mailWords(heard)}${automation.paused ? " once it is resumed" : " that comes from now on"}. Tell the person so in one line.` }),
      };
    }
    // Its card, if the person approved it, already marked it: this call only says how it stands.
    case "automation_confirm": {
      const automation = a.own(r, id);
      const next = automation.confirmed
        ? "The person lets it run on its own: its runs count as their go-ahead for what its prompt names."
        : "Not confirmed: only the person confirms it, on the card this call shows them in the bot's chat, or by editing it " +
          "in the app. Its runs still ask as any other action does.";
      return { automation, next };
    }
    case "automation_delete":
      a.own(r, id);
      a.delete(id, by);
      return { automationId: id, next: "Deleted; orders its runs opened stay open." };
    case "automation_run": {
      a.own(r, id);
      const run = await a.run(id, { kind: "manual", by });
      // Its why is in a person's words; the lead gets the open order's id too.
      const open = run.state === "skipped" ? a.runs(id, RUNS_LISTED).find((x) => x.state === "running" && x.workstreamId !== undefined) : undefined;
      const next =
        run.workstreamId !== undefined
          ? `It opened ${run.workstreamId}; it reaches you as a new order.`
          : run.state === "running" && run.trigger === "manual" && a.get(id)?.mail !== undefined
            ? "It looks for new mail now: one that needs the person opens an order for you."
          : run.state === "running"
            ? "A watcher: it looks now and says one line in the chat only if something is off."
            : run.why !== undefined
              ? `Not run: ${run.why}${open?.workstreamId === undefined ? "" : ` (${open.workstreamId})`}.`
              : "";
      return { run, next };
    }
    case "automation_runs": {
      a.own(r, id);
      const runId = str(call.runId);
      if (runId !== undefined) {
        const found = a.runWithPayload(id, runId);
        if (!found) throw new ToolError("not_found", `${id} has no run ${runId}.`, "automation_runs without runId lists its runs.");
        const [run, payload] = found;
        return { runs: [run], ...(payload === null ? {} : { payload: [...payload].slice(0, WEBHOOK_BODY_MAX).join("") }) };
      }
      return { runs: a.runs(id, RUNS_LISTED) };
    }
  }
  throw new ToolError("invalid", `${call.op} is not an automation call.`);
}
