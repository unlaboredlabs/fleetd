// Intake, briefs and closes. A workstream's brief is a plain record the
// lead sets and edits; every write is an event, so the history shows each version.
import type { Brief, ChatMessage, KnownHubEventType, PersonRef, IntakeChannel, ProjectRef, Workstream, WorkstreamState } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { onClose } from "../checklist/index.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs, parseMs } from "../store/time.ts";
import { leadWakes } from "./seams.ts";
import { checkQueued, leadWiring, unlanded } from "./ports.ts";
import { isClosed, LeadRecords } from "./records.ts";
import { askedBy } from "./requested_by.ts";
import { mailTurn, turnAskers, turnChips } from "./inputs.ts";
import { getOn, refOf } from "../people/store.ts";
import { setRequested } from "./requested.ts";
import { titleOf } from "./stored.ts";
import { briefSteps, proofOn } from "./steps.ts";
import { stallNow } from "./incident.ts";

export type IntakeInput = {
  projectRef: ProjectRef;
  text: string;
  clientRequestId: string;
  channel: IntakeChannel;
  automationRevision?: string;
  /** An agent keyId, "human" or "lead:<machineId>/<projectId>". */
  by: string;
  /** The lead's `requestedBy`: the person's own chat message in this bot that asked for the order. */
  requestedBy?: string;
  /** An automation's: the person who made it (`Automation.askedBy`), who asked for its orders. */
  startedBy?: PersonRef;
  /** A new mail started it (`Workstream.fromMail`). One the lead opens in such work's turn is so by itself. */
  fromMail?: true;
};

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;


export const noProject = (r: ProjectRef) =>
  new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, `Call project_get with machineId ${r.machineId} and no projectId.`);

export class Workstreams {
  private readonly records: LeadRecords;

  constructor(private readonly hub: Hub) {
    this.records = new LeadRecords(hub.db);
  }

  private nowIso(): string {
    return isoMs(nowMs(this.hub.clock));
  }

  private event(w: Workstream, type: KnownHubEventType, summary: string, data: Record<string, unknown>): void {
    events(this.hub).append({ at: w.updatedAt, type, machineId: w.projectRef.machineId, projectId: w.projectRef.projectId, summary, data });
  }

  /** The caller's own workstream, or a refusal that says why. */
  private own(caller: ProjectRef, id: string): Workstream {
    const w = this.records.workstreamGet(id);
    if (!w) throw new ToolError("not_found", `There is no workstream ${id}.`, "Use a workstream id from the digest at the top of your last wake.");
    if (!sameProject(w.projectRef, caller)) throw new ToolError("forbidden", `${id} belongs to another bot.`, "Use a workstream id from your own digest.");
    return w;
  }

  /** Creates a draft workstream for the intent and wakes the lead. Idempotent per clientRequestId. */
  intake(input: IntakeInput): { workstreamId: string } {
    return this.create(input, true);
  }

  /**
   * An order opened with its brief at once, no intent wake (the train's, for a PR labelled `fleetd-train`). Once per
   * clientRequestId while that order is open; after it closed (its PR closed, then reopened), a new one. A stopped
   * one is final: it is answered, `stopped`, and no order opens.
   */
  openBriefed(input: IntakeInput, brief: Brief): { workstreamId: string; stopped?: true } {
    for (let n = 1; ; n++) {
      const { workstreamId } = this.open(n === 1 ? input : { ...input, clientRequestId: `${input.clientRequestId}#${n}` });
      const w = this.records.workstreamGet(workstreamId);
      // A person stopped it: that is final for its PR, which the train then takes off by its label.
      if (w?.state === "stopped") return { workstreamId, stopped: true };
      if (w && isClosed(w.state)) continue;
      this.briefCreate(input.projectRef, workstreamId, brief);
      return { workstreamId };
    }
  }

  /** A `brief` without a workstream opens one: the same draft, with no intent wake. `asked` is a project message's handle. */
  open(input: IntakeInput, asked?: string): { workstreamId: string } {
    return this.create(input, false, asked);
  }

  /**
   * Who asked for an order the lead opens: the author of the message it names (`requestedBy`), whenever it was sent and
   * whatever else the turn took in. With none named, the one person who asked for something in the turn (`turnAskers`):
   * the order runs on their accounts, never on the workspace's key or the owner's because the lead named nobody. A turn
   * no person's word entered opens shared work; one that can't be read opens none without a named message.
   */
  private askerOf(input: IntakeInput): { person: PersonRef; message?: ChatMessage } | undefined {
    const r = input.projectRef;
    const cite = "Give requestedBy: the id of the person's own message that asked for it.";
    if (input.requestedBy !== undefined) return askedBy(this.hub, r, input.requestedBy);
    const people = turnAskers(this.hub, r);
    if (!people) throw new ToolError("invalid", "This turn can't be read whole: say whose ask this order is.", `${cite} Work no person asked for opens from a later turn.`);
    if (!people.length) return undefined;
    const words = people.map((id) => getOn(this.hub.db.conn, id)?.name ?? id).join(" and ");
    if (people.length > 1) throw new ToolError("invalid", `This turn holds ${words}'s words: say whose ask this order is.`, cite);
    const p = getOn(this.hub.db.conn, people[0]!);
    if (!p || p.removedAt) throw new ToolError("forbidden", `${words} is no longer in this workspace: nothing opens on their ask.`);
    return { person: refOf(p) };
  }

  private create(input: IntakeInput, wake: boolean, asked?: string): { workstreamId: string } {
    if (!store(this.hub).projectGet(input.projectRef)) throw noProject(input.projectRef);
    // Who asked: the author of the message the lead names, whenever it was sent and whatever else its turn took in.
    const asker = input.channel === "lead" ? this.askerOf(input) : input.startedBy ? { person: input.startedBy } : undefined;
    const { workstream, created } = this.records.workstreamCreate({
      projectRef: input.projectRef,
      title: titleOf(input.text),
      text: input.text,
      channel: input.channel,
      by: input.by,
      at: this.nowIso(),
      clientRequestId: input.clientRequestId,
      ...(input.automationRevision ? { automationRevision: input.automationRevision } : {}),
      ...(asker ? { startedBy: asker.person } : {}),
      ...(input.fromMail || (input.channel === "lead" && mailTurn(this.hub, input.projectRef)) ? { fromMail: true as const } : {}),
      ...(input.channel === "lead" ? { chips: asker?.message ? asker.message.chips ?? [] : turnChips(this.hub, input.projectRef) } : {}),
    });
    const id = workstream.workstreamId;
    if (created && input.channel === "lead") {
      const atMs = asker?.message && parseMs(asker.message.createdAt);
      setRequested(this.hub.db, workstream, atMs == null ? { atMs: parseMs(workstream.createdAt) ?? nowMs(this.hub.clock), basis: "opened" } : { atMs, basis: "chat" });
    }
    if (created) {
      const data = { workstreamId: id, ...(asked !== undefined ? { asked } : {}), ...(asker?.message ? { requestedBy: asker.message.messageId } : {}) };
      this.event(workstream, "workstream.created", `New intent ${id}: ${workstream.title}`, data);
    }
    if (created && wake) leadWakes(this.hub).trigger(input.projectRef, { kind: "intent", workstreamId: id, text: input.text });
    return { workstreamId: id };
  }

  /**
   * `brief` from the lead of `caller`: sets the brief of a draft and starts it, or edits it. `folded` is a project
   * message the lead folds into it, said in a `workstream.state` event of its own.
   */
  briefCreate(
    caller: ProjectRef,
    workstreamId: string,
    given: Brief,
    folded?: string,
    recurred?: boolean,
  ): { workstreamId: string; state: WorkstreamState; next: string } {
    if (recurred) return this.recur(caller, workstreamId, given, folded);
    const w = this.own(caller, workstreamId);
    const id = w.workstreamId;
    if (isClosed(w.state)) throw new ToolError("invalid", `${id} is ${w.state}; its brief can no longer change.`);
    // An incident stays one until it closes: an edit that leaves `incident` out (an older caller's) keeps the stored one.
    const kept = given.incident === undefined && w.brief?.incident !== undefined ? { ...given, incident: w.brief.incident } : given;
    // Steps only while the bot checks changes on screens: off, they are dropped, and the lead hears so.
    const { brief, dropped } = briefSteps(kept, proofOn(this.hub, w.projectRef));
    const running = `${dropped ? "Steps dropped: this bot doesn't check changes on screens. " : ""}Spawn its agents with \`spawn_agent\` for ${id}.`;
    if (folded !== undefined) this.event(w, "workstream.state", `${id} takes ask ${folded}`, { workstreamId: id, state: w.state, asked: folded });
    if (w.brief !== undefined && JSON.stringify(w.brief) === JSON.stringify(brief)) return { workstreamId: id, state: w.state, next: `Unchanged. ${running}` };
    // A draft starts running: it stays open, now with a brief.
    const starts = w.brief === undefined;
    const next: Workstream = { ...w, brief, updatedAt: this.nowIso() };
    this.records.workstreamPut(next);
    if (starts) {
      this.event(next, "workstream.running", `${id} is running: ${w.title}`, { workstreamId: id });
      return { workstreamId: id, state: w.state, next: `Brief set. ${running} Start all independent parts this turn.` };
    }
    this.event(next, "workstream.state", `${id} brief edited`, { workstreamId: id, state: w.state, briefEdited: true });
    return { workstreamId: id, state: w.state, next: `Brief edited. ${running}` };
  }

  /**
   * `brief` with `recurred`: the lead judged a new report the same failure as the open incident `workstreamId`. Stamped
   * on the order (no progress: its stall clock goes on), its brief edited as given, and the answer says its step that
   * is stalled now, which is then not woken for again.
   */
  private recur(caller: ProjectRef, workstreamId: string, given: Brief, folded?: string): { workstreamId: string; state: WorkstreamState; next: string } {
    const w = this.own(caller, workstreamId);
    const id = w.workstreamId;
    if (isClosed(w.state)) throw new ToolError("invalid", `${id} is ${w.state}.`, "Open a new order with `brief`, with brief.incident, for the failure that came back.");
    if (w.brief?.incident === undefined) {
      throw new ToolError("invalid", `${id} is no incident order.`, "Set brief.incident (the report and the retry that proves recovery) to make it one; recurred is for an incident's repeat.");
    }
    const edited = this.briefCreate(caller, id, given, folded);
    const now = this.own(caller, id);
    this.records.workstreamPut({ ...now, recurredAt: this.nowIso() });
    this.event(now, "workstream.state", `${id}: the same failure was reported again`, { workstreamId: id, state: now.state });
    const stall = stallNow(this.hub, { ...now, recurredAt: this.nowIso() });
    const step = stall
      ? stall.line
      : `${id}: its work is moving; tell its running agents the failure recurred, and keep its retry as the proof.`;
    return { workstreamId: id, state: now.state, next: `Recorded the recurrence on ${id}; no new order. ${step} ${edited.next}` };
  }

  /**
   * `close` from the lead of `caller`: the workstream is done, with why, and its agents still at it are stopped.
   * Refused while any of its PRs is still in the train, or a secret or sign-in form of it is open in front of the
   * person (`orderForms`). An incident order closes only with `recovered` (the retry and what succeeded) or `blocker`
   * (what still stops it), never on a merge or a reply alone.
   */
  async close(
    caller: ProjectRef,
    workstreamId: string,
    why: string,
    by: string,
    proof: { recovered?: string; blocker?: string } = {},
  ): Promise<{ workstreamId: string; state: WorkstreamState; next: string }> {
    const order = this.own(caller, workstreamId);
    const id = order.workstreamId;
    const incident = order.brief?.incident;
    if (incident !== undefined && (proof.recovered === undefined) === (proof.blocker === undefined)) {
      throw new ToolError(
        "invalid",
        `${id} is an urgent incident: close it with recovered or blocker, one of them.`,
        `recovered: what "${incident.retry}" showed once retried after the fix. A merge, a deploy or an agent's reply isn't recovery: until the retry runs, keep it open or close with blocker saying what stops it.`,
      );
    }
    if (!isClosed(order.state)) await checkQueued(this.hub, caller, id);
    // The order and its PRs may have changed during the GitHub read. Check both again before writing.
    const w = this.own(caller, id);
    if (isClosed(w.state)) throw new ToolError("invalid", `${id} is already ${w.state}.`, "Open a new workstream if there is more to do.");
    const left = unlanded(this.hub, caller, id);
    if (left.length > 0) {
      throw new ToolError(
        "invalid",
        `${id} still has PRs in the train: ${left.join(", ")}.`,
        "Close it once they merge. To drop one, close the PR on GitHub and the train lets it go.",
      );
    }
    // A person may be typing into a secret or sign-in form of this order (an order's variable is refused once it
    // closed, an agent's sign-in form goes with its browser). Only its lead's `close` waits for them, as only the lead
    // can take one back: the train's own close and a person's stop never wait, and its forms go with it (closeEnded).
    const forms = by.startsWith("lead:")
      ? approvals(this.hub)
          .orderForms(caller, id)
          .map((r) => `${r.requestId} (${r.secureInput?.label ?? r.secret?.key})`)
      : [];
    if (forms.length > 0) {
      throw new ToolError(
        "invalid",
        `${id} still has a secret form open in front of the person: ${forms.join(", ")}.`,
        "Close it once they fill it in or skip it. If it is no longer needed, take it back with request_withdraw, then close.",
      );
    }
    const done: Workstream = {
      ...w,
      state: "done",
      updatedAt: this.nowIso(),
      ...(incident === undefined ? {} : { recovery: { at: this.nowIso(), ...(proof.recovered ? { recovered: proof.recovered } : { blocker: proof.blocker! }) } }),
    };
    this.records.workstreamPut(done);
    this.event(done, "workstream.done", `${id} is done: ${why}`, { workstreamId: id, reason: why, by });
    await approvals(this.hub).closeEnded(caller, id);
    const { stopped, running } = await this.stopLeftovers(caller, id, why);
    let next = "Closed.";
    if (done.recovery?.recovered) next += ` Tell the person what worked: ${done.recovery.recovered}`;
    if (done.recovery?.blocker) next += ` Tell the person it is not recovered, and what still blocks it: ${done.recovery.blocker}`;
    if (stopped.length > 0) next += ` Stopped its agents still at it: ${stopped.join(", ")}.`;
    if (running.length > 0) next += ` ${running.join(", ")} could not be stopped yet: call stop_agent on each shortly.`;
    // Its ended agents go on no more either: their order's variables, its GitHub token among them, go with it.
    const waited = leadWiring(this.hub).hooks.tasks?.endFor?.(caller, id) ?? [];
    if (waited.length > 0) {
      next += ` Dropped the CI and merge waits of ${waited.join(", ")}: they won't wake, so nobody confirms those runs or merges.`;
    }
    const reminder = onClose(this.hub, caller, id, by);
    if (reminder) next += `\n${reminder}`;
    return { workstreamId: id, state: "done", next };
  }

  /** Cancels the closed workstream's leftover agents: those it stopped, and those still live after. */
  private async stopLeftovers(r: ProjectRef, id: string, why: string): Promise<{ stopped: string[]; running: string[] }> {
    const tasks = leadWiring(this.hub).hooks.tasks;
    if (!tasks) return { stopped: [], running: [] };
    const leftovers = tasks.leftovers(r, id);
    const reason = `Cancelled: ${id} was closed (${why}).`;
    for (const t of leftovers) await tasks.cancel(r, t, reason);
    const still = new Set(tasks.leftovers(r, id));
    return { stopped: leftovers.filter((t) => !still.has(t)), running: leftovers.filter((t) => still.has(t)) };
  }
}

export const workstreams = (hub: Hub) => hub.area("lead_workstreams", (h) => new Workstreams(h));

/**
 * Order intake as other areas use it (the train's fixes, automations), `hub.area("intake")`: `intake` (and its alias
 * `submit`) opens an order once per clientRequestId and wakes the lead; `close` closes one as its lead's `close` does.
 * Both throw a ToolError to refuse.
 */
export type Intake = {
  intake(input: IntakeInput): { workstreamId: string };
  submit(input: IntakeInput): { workstreamId: string };
  /** Opens an order with its brief set at once, no intent wake (the train's for a labelled PR): `Workstreams.openBriefed`. */
  openBriefed(input: IntakeInput, brief: Brief): { workstreamId: string; stopped?: true };
  close(r: ProjectRef, workstreamId: string, reason: string, by: string): Promise<{ workstreamId: string; state: WorkstreamState; next: string }>;
};

/** Made at the leads area's start, so the name has one maker and areas that peek it find it. */
export const intake = (hub: Hub) =>
  hub.area<Intake>("intake", (h) => ({
    intake: (input) => workstreams(h).intake(input),
    submit: (input) => workstreams(h).intake(input),
    openBriefed: (input, brief) => workstreams(h).openBriefed(input, brief),
    close: (r, id, reason, by) => workstreams(h).close(r, id, reason, by),
  }));
