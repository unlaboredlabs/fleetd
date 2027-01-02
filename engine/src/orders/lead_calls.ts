// The lead calls this area answers (the hub's leads/calls.ts `brief_create` and `close`, checklist/calls.ts
// `checklist`, and the bridge's `project_message` and `factory_status`). The leads area's dispatcher has already decoded
// the call, found the caller's project and checked its policy; each handler acts only on that project, in
// transactions of its own, answers without `op`, and throws the hub's ToolError to refuse.
import type { Brief, ModelChip } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { briefSteps } from "fleetd/hub/leads/steps_text";
import { ToolError } from "fleetd/shared/errors";
import { unambiguousChips } from "fleetd/shared/model_chips";
import type { Service, Tx } from "../area.ts";
import { fromMail, orderPeople } from "../leads/requester.ts";
import { getPerson, refOf } from "../people/store.ts";
import { checkQueued } from "../train/changes.ts";
import type { TrainGithub } from "../train/host.ts";
import { TRAIN } from "../train/deps.ts";
import { type FactoryStatusCall, factoryStatus, mayUse, type ProjectMessageCall, projectMessage } from "./bridge.ts";
import { checklistCall } from "./checklist.ts";
import { citedRequest } from "./cited.ts";
import type { IncidentBrief } from "./incident.ts";
import { SOURCES, type Sources } from "./sources.ts";
import { bindChips, brief, closeOrder, type IntakeInput, open } from "./workstreams.ts";

export type LeadCall = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Each order a lead opens is a new one: a fresh key, never deduped. */
const requestId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");

async function asker(tx: Tx, caller: LeadCaller, id?: string) {
  if (id !== undefined) return citedRequest(tx, caller, id);
  const chips: ModelChip[][] = [];
  const people = await orderPeople(tx, caller, true, chips);
  const cite = "Give requestedBy: the id of the person's own message that asked for it.";
  if (!people) throw new ToolError("invalid", "This turn can't be read whole: say whose ask this order is.", `${cite} Work no person asked for opens from a later turn.`);
  if (!people.size) return {};
  const ids = [...people];
  const askers = await Promise.all(ids.map(person => person ? getPerson(tx, person) : undefined));
  const words = askers.map((person, index) => person?.name ?? ids[index]).join(" and ");
  if (askers.length > 1) throw new ToolError("invalid", `This turn holds ${words}'s words: say whose ask this order is.`, cite);
  const [person] = askers;
  if (!person || person.removedAt) throw new ToolError("forbidden", `${words} is no longer in this workspace: nothing opens on their ask.`);
  const agreed = unambiguousChips(chips);
  if (!agreed) {
    throw new ToolError("invalid", "This turn has messages with different model chips. Give requestedBy for the message this order is for.", cite);
  }
  return { startedBy: refOf(person), chips: agreed };
}

/** The calls, on `sources`; LEAD_CALLS is the service's. */
export function leadCalls(sources: Sources, reader: Pick<TrainGithub, "pull"> = TRAIN.github): Readonly<Record<string, LeadCall>> {
  return {
    brief_create: async (service, team, caller, call) => {
      // `incident` and `recurred` are optional: a call may come without them (./incident.ts).
      const c = call as { workstreamId?: string; text?: string; brief?: IncidentBrief; asked?: string; requestedBy?: string; recurred?: boolean };
      if (!c.brief || !Array.isArray(c.brief.doneWhen)) throw new ToolError("invalid", "Invalid brief_create call: brief needs its doneWhen lines.");
      const set = c.brief;
      return service.db.transaction(team, async (tx) => {
        // With a workstream, `asked` is an ask folded into it; opening one, the ask it is for.
        if (c.workstreamId !== undefined) {
          const chips = c.requestedBy !== undefined ? (await asker(tx, caller, c.requestedBy)).chips : undefined;
          const result = await brief(tx, service.clock, caller.projectRef, c.workstreamId, set, c.asked, sources, caller, c.recurred === true);
          if (chips?.length) await bindChips(tx, c.workstreamId, chips);
          return result;
        }
        // Steps it would refuse are refused before the order opens, so a lead's retry leaves no orphan draft behind.
        briefSteps(set as Brief, await sources.proofOn(tx, caller.projectRef));
        const opened = { ...await asker(tx, caller, c.requestedBy), projectRef: caller.projectRef, text: c.text ?? "", clientRequestId: requestId(), channel: "lead", by: caller.by, ...((await fromMail(tx, caller)) ? { fromMail: true as const } : {}) } satisfies IntakeInput;
        const { workstreamId } = await open(tx, service.clock, opened, c.asked, sources);
        return brief(tx, service.clock, caller.projectRef, workstreamId, set, undefined, sources);
      });
    },

    close: async (service, team, caller, call) => {
      const c = call as { workstreamId?: string; why?: string; recovered?: string; blocker?: string };
      if (typeof c.workstreamId !== "string" || typeof c.why !== "string" || !c.why) throw new ToolError("invalid", "Invalid close call: give workstreamId and why.");
      const [id, why] = [c.workstreamId, c.why];
      await checkQueued(reader, service, team, caller.projectRef, id);
      const { waited, ...closed } = await service.db.transaction(team, (tx) => closeOrder(tx, service.clock, caller.projectRef, id, why, caller.by, sources, { recovered: c.recovered, blocker: c.blocker }));
      // Its agents still at it stop once the close is in: a task that ends meanwhile finds its order done.
      const { stopped, running, messages } = await sources.stopLeftovers(service, team, caller.projectRef, closed.workstreamId, `Cancelled: ${closed.workstreamId} was closed (${why}).`);
      let next = closed.next;
      if (stopped.length > 0) next += ` Stopped its agents still at it: ${stopped.join(", ")}.`;
      if (messages.length) next += ` ${messages.join(" ")}`;
      if (running.length > 0) next += ` ${running.join(", ")} could not be stopped yet: call stop_agent on each shortly.`;
      if (waited.length > 0) next += ` Dropped the CI and merge waits of ${waited.join(", ")}: they won't wake, so nobody confirms those runs or merges.`;
      return { ...closed, next };
    },

    checklist: (service, team, caller, call) => service.db.transaction(team, (tx) => checklistCall(tx, service.clock, caller.projectRef, caller.by, call)),

    project_message: (service, team, caller, call) =>
      service.db.transaction(team, async (tx) => {
        await mayUse(tx, caller.projectRef, sources);
        return projectMessage(tx, service, caller.projectRef, call as unknown as ProjectMessageCall, sources);
      }),

    factory_status: (service, team, caller, call) =>
      service.db.transaction(team, async (tx) => {
        await mayUse(tx, caller.projectRef, sources);
        return factoryStatus(tx, service, caller.projectRef, call as unknown as FactoryStatusCall, sources);
      }),
  };
}

export const LEAD_CALLS = leadCalls(SOURCES);
