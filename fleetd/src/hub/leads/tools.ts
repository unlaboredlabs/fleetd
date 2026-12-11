// lead_start, project_set (the profiles a bot's agents may run on, its lead's own, who merges and how, its cheap-helpers
// switch) and workstream_list.
import { allows } from "../auth/index.ts";
import { mergeModeNext, setHowItMerges, setWhoMerges, whoMergesNext } from "../projects/settings.ts";
import { requireBotAdmin } from "../api/bot_admin.ts";
import { requireRole } from "../api/grants.ts";
import type { Registry } from "../api/registry.ts";
import { leadProfileOf, offered, picks } from "../projects/picks.ts";
import { cheapHelpersOn, setCheapHelpers } from "../project_lead/store.ts";
import { runsOnLabel } from "../projects/profiles.ts";
import { cheapOff } from "../tasks/cheap_rules.ts";
import { ToolError } from "../../shared/errors.ts";
import { store } from "../store/hub_store.ts";
import { leads } from "./index.ts";
import { unknownProject } from "./seams.ts";

export function register(tools: Registry): void {
  tools.add("lead_start", async (hub, caller, input) => {
    const restart = input.fresh === true;
    requireRole(caller, "operate", input.machineId);
    const r = { machineId: input.machineId, projectId: input.projectId };
    const lead = restart ? await leads(hub).restart(r) : await leads(hub).start(r);
    const next = restart
      ? `Fresh lead thread ${lead.threadId} (session ${lead.sessionGeneration}) started from the current digest; the old thread stays on the node as history.`
      : `Lead thread ${lead.threadId} is ${lead.state}. Write to it with chat_send; watch it with project_get or events_wait (lead.woken, request.opened).`;
    return { ...lead, next };
  });

  tools.add("project_set", async (hub, caller, input) => {
    requireRole(caller, "operate", input.machineId);
    const r = { machineId: input.machineId, projectId: input.projectId };
    const project = store(hub).projectGet(r);
    if (!project) throw unknownProject(r);
    if (input.merges !== undefined || input.mergeMode !== undefined) requireBotAdmin(hub, caller, r, "merges");
    if (input.cheapHelpers !== undefined) requireBotAdmin(hub, caller, r, "models");
    // On only where the models it runs on are: the catalog ships Sonnet and Haiku switched off.
    const off = input.cheapHelpers === true ? cheapOff(offered(hub)) : undefined;
    if (off !== undefined) throw new ToolError("invalid", `${off}.`, "Switch it on in Settings › AI, then turn cheap helpers on again.");
    const area = leads(hub);
    const said: string[] = [];
    if (input.merges !== undefined) {
      setWhoMerges(hub, caller, project, input.merges);
      said.push(whoMergesNext(input.merges));
    }
    if (input.mergeMode !== undefined) {
      setHowItMerges(hub, caller, project, input.mergeMode);
      said.push(mergeModeNext(input.mergeMode));
    }
    if (input.cheapHelpers !== undefined && input.cheapHelpers !== cheapHelpersOn(hub.db.conn, r)) {
      setCheapHelpers(hub.db.conn, r, input.cheapHelpers);
      console.info(`projects: ${r.projectId}'s cheap helpers turned ${input.cheapHelpers ? "on" : "off"}`);
    }
    if (input.cheapHelpers !== undefined) {
      said.push(
        input.cheapHelpers
          ? "Its routine jobs start on Sonnet, moving up to its Agents pick on a failure."
          : "Its cheap helpers are off: every job runs on its Agents pick.",
      );
    }
    // An app from before Settings › AI still sends what a bot allows: every model may run now, so it changes nothing.
    const allowed = area.allowedProfiles(r);
    if (input.leadProfile !== undefined || input.leadDefault === true) {
      const lead = area.setLeadProfile(r, project.title, input.leadDefault === true ? undefined : input.leadProfile);
      // Without a Restart asked too, it switches by itself at its next idle moment (leads.bot-model-pick-switches-at-idle),
      // in the background: the picker answers at once, not once the new session started.
      if (input.leadRestart !== true) void area.switchAtIdle(r);
      said.push(`Its lead runs on ${runsOnLabel(lead)}${input.leadRestart === true ? "" : " from its next idle moment, keeping its chat, memory and orders; leadRestart: true stops a turn under way and switches now"}.`);
    }
    if (input.leadRestart === true) {
      const due = await area.switchSoon(r);
      said.push(due ? "Its lead starts again on it now, its turn under way stopped first; it keeps its chat, memory and orders." : "It has no lead yet: its first message starts it.");
    }
    const own = picks(hub).get(r, "leads");
    return { profiles: allowed, ...(own ? { leadProfile: leadProfileOf(hub, r).name } : {}), next: said.join(" ") || "Nothing changed." };
  });

  tools.add("workstream_list", (hub, caller, input) => {
    if (input.machineId !== undefined) requireRole(caller, "read", input.machineId);
    const limit = input.limit ?? 50;
    const r = input.machineId !== undefined && input.projectId !== undefined ? { machineId: input.machineId, projectId: input.projectId } : undefined;
    const all = leads(hub)
      .records.workstreamsList({ limit: r ? limit + 1 : 1000, ...(r ? { projectRef: r } : {}), ...(input.state ? { state: input.state } : {}) })
      .filter(
        (w) =>
          allows(caller, "read", w.projectRef.machineId) &&
          (input.machineId === undefined || input.machineId === w.projectRef.machineId) &&
          (input.projectId === undefined || input.projectId === w.projectRef.projectId),
      );
    const truncated = all.length > limit;
    return { workstreams: all.slice(0, limit), ...(truncated ? { next: "Narrow the list with machineId, projectId or state.", truncated: true } : {}) };
  });
}
