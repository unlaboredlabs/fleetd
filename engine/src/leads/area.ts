// Leads, wakes, lead calls, steering and prompts (the hub's hub/leads, lead_calls, wakes, steer, prompts): what the
// area serves. Wakes are in ./wakes.ts, prompts in ./prompts.ts, the lead's channel (`lead_call`, answered by the
// area that owns each op) in ./calls.ts, a call sent again answered once in ./once.ts, waking a lead in ./lead_wakes.ts, the leads in ./leads.ts, their start in
// ./start.ts, the leads loop's follower of the event log in ./follow.ts, a lead's replies in its chat in
// ./mirror.ts, steering in ./steer.ts, one agent's messages to others in ./dm.ts and what chat hands a lead (a message, a Stop) in ./chat.ts; what they reach in other areas is in ./ports.ts.
//
// For other areas: `wakeLead(tx, clock, projectRef, trigger)` wakes a project's lead; `autoStart(service, team, r)`
// starts it for waiting orders; `leadOf(tx, service, r)`, `leads(tx, service)` and `leadWorking(tx, r)` read leads;
// `prompts(tx)` gives a team's prompts (`current` for the texts in effect, `pin` for what a session starts with).
import type { Area, Run } from "../area.ts";
import { activities, activityFeed, LIVE_PATH, onLive } from "./activity.ts";
import { LANES_PATH, leadLanes, onLanes, watchLive } from "./lanes.ts";
import { FRESH_JOB, freshJob, MARK_JOB, markSwitches, SWITCH_JOB, SWITCH_WAIT_JOB, switchJob } from "./fresh.ts";
import { COPY_JOB, copyJob } from "./copies.ts";
import { FOLDER_COPY_JOB, folderCopyJob } from "./folders.ts";
import { BACK_JOB, backJob } from "./back.ts";
import { FAILOVER_JOB, failover, MOVE_JOB, moveJob } from "./failover.ts";
import { drainCalls, onLeadCall } from "./calls.ts";
import { wakeRepeats } from "./once.ts";
import { CANCEL_JOB, cancelJob, chatMessage, chatSeam, MESSAGE_JOB, STOP_JOB, stopJob } from "./chat.ts";
import { FOLLOW_JOB, follow, START_WAITING_JOB, startsSettled, startWaiting, UNANSWERED_JOB, unansweredDue, wake } from "./follow.ts";
import { leadOf, leads, projectSet, workstreamList } from "./leads.ts";
import { IDLE_DUE_JOB, idleDue, leadWorking, MIRROR_JOB, mirror } from "./mirror.ts";
import { RECOVERY_MIRROR_JOB } from "./recovery.ts";
import { chatWake, FLUSH_JOB, START_RETRY_JOB, startRetry, wakeFlush, wakeLead } from "./lead_wakes.ts";
import { promptGet, prompts, promptsBeat, promptSet, promptsSettled, sessionPromptGet } from "./prompts.ts";
import { autoStart, leadStart } from "./start.ts";
import { recordLinkedStop } from "./requester.ts";
import { onStopped } from "../tasks/queue/index.ts";
import { steerSend, steerSink, steerWithdraw, SWEEP_JOB, sweep } from "./steer.ts";
import { WAKE_JOB, wakeCancel, wakeDue, wakeList, wakeSet } from "./wakes.ts";
import { each, everyBot, ITS_ASKER, ITS_BOT } from "../seeing.ts";

export { autoStart, leadOf, leads, leadWorking, prompts, wakeLead };

export const area: Area = {
  name: "leads",
  abilities: ["leads.legacy_draft_handoff", "leads.legacy_draft_parking", "leads.legacy_draft_stop", "leads.switch_wait"],
  tools: {
    wake_set: wakeSet,
    wake_list: wakeList,
    wake_cancel: wakeCancel,
    prompt_get: promptGet,
    prompt_set: promptSet,
    session_prompt_get: sessionPromptGet,
    workstream_list: workstreamList,
    project_set: projectSet,
    lead_start: leadStart,
    steer_send: steerSend,
    steer_withdraw: steerWithdraw,
  },
  jobs: {
    ...each(everyBot("they look over every bot's lead, or find one by a wake's or a computer's id"), { [WAKE_JOB]: wakeDue, [FOLLOW_JOB]: (run: Run) => follow(run), [START_WAITING_JOB]: startWaiting, [SWEEP_JOB]: (run: Run) => sweep(run), [MARK_JOB]: markSwitches, [FAILOVER_JOB]: failover, [BACK_JOB]: backJob }),
    ...each(ITS_BOT, { [FLUSH_JOB]: wakeFlush, [START_RETRY_JOB]: startRetry, [UNANSWERED_JOB]: unansweredDue, "leads.wake": chatWake, [MIRROR_JOB]: mirror, [RECOVERY_MIRROR_JOB]: mirror, [IDLE_DUE_JOB]: idleDue, [MESSAGE_JOB]: chatMessage, [STOP_JOB]: stopJob, [CANCEL_JOB]: cancelJob, [FRESH_JOB]: freshJob, [SWITCH_JOB]: switchJob, [SWITCH_WAIT_JOB]: switchJob, [COPY_JOB]: copyJob, [FOLDER_COPY_JOB]: folderCopyJob, [MOVE_JOB]: moveJob }),
  },
  node: each(everyBot("a computer's call says its session, and which bot that is has to be found; the call then runs as that bot"), { lead_call: onLeadCall }),
  sends: ["lead_result"],
  loops: ["leads", "prompts", "steer", "wakes"],
  events: (service, team, types) => {
    leadLanes(service).usageChanged(team, types);
    wake(service, team, types);
    wakeRepeats(service, team);
  },
  start: (service) => {
    steerSink(service);
    activityFeed(service);
    if (service.timers) leadLanes(service).start();
    chatSeam(service);
    onStopped(service).stopped = recordLinkedStop;
  },
  beat: async (service) => {
    activities(service).sweep();
    promptsBeat(service);
    await leadLanes(service).beat();
  },
  peer: each(ITS_ASKER, { [LIVE_PATH]: onLive, [LANES_PATH]: onLanes }),
  // The apps' chat watch: a lead's text never streams (only a turn's last text posts, as the turn ends),
  // so there are no deltas to send it.
  app: { chat: () => {}, live: watchLive },
  drain: async (service) => {
    leadLanes(service).stop();
    await Promise.all([drainCalls(service), promptsSettled(service), startsSettled(service), leadLanes(service).settled()]);
  },
};
