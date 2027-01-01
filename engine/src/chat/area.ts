// Chat, agent messages, approvals and requests (the hub's hub/chat, chat_pins, chat_sections, sidebar_order,
// approvals, attention and steer's agent_messages): what the area serves. A project's chat is in ./messages.ts and
// its tools in ./flow.ts, its search in ./find.ts, its pinned messages in ./pins.ts, a person's inbox in ./inbox.ts, a person's chat list in
// ./prefs.ts, requests, approved commands and sign-in forms' dismissal and sweep in ./requests.ts, a session's tool prompts in ./prompts.ts (what they
// reach elsewhere in ./prompt_hooks.ts), a command's check in ./cmd.ts, the event follower in ./follow.ts, and what
// it reaches in other areas in ./ports.ts.
//
// For other areas: `ensureChat`, `add`, `finish` and `showItem` land messages in a chat; `systemLine` writes fleetd's
// own line (MCP servers) and `sendAsAgent` a message to a lead as one of fleetd's agents (orders' bridge between
// projects); `needsYou`, `messageAt`, `openRequest` and `openRequests` read it (push); `byId`, `setRemembered`,
// `setMemoryRefreshed` and `rememberedMessages` are memory's, `setSetupChanged` projects'; `create` and `closeOpen`
// open and close requests; `cmdCheck` runs a command on a machine; `whenWaits` hears a chat turn to waiting on the
// person; `LEAD_CALLS` (./lead_calls.ts) are the lead's
// calls the leads area dispatches.
import m202612261815_chat_unread from "../../migrations/202612261815_chat_unread.sql" with { type: "text" };
import m202701012234_chat_inbox from "../../migrations/202701012234_chat_inbox.sql" with { type: "text" };
import { type Area, type Job, outside, outsideJob, type Run } from "../area.ts";
import { activityById, activityBySource, type ChatActivityEventData, type ChatActivityKind, type ChatActivityTone, emitActivityEvent, isChatVisible, isWaitingChatItem, type MemoryChange, type NewActivity, recordActivity, recordMemoryChanges } from "./activity.ts";
import { cmdCheck, unclaimedResult } from "./cmd.ts";
import { agentMessages, chatAskDismiss, chatHistory, chatSend, chatStartNow, chatStop, ensureChat, noteSent, nudgeClear, projectStop, sendAsAgent, systemLine } from "./flow.ts";
import { chatFind, FIND_INDEX_JOB, indexJob } from "./find.ts";
import { FIND_MOVED_JOB, findMovedJob } from "./find_moved.ts";
import { FOLLOW_JOB, follow, HELD_JOB, heldJob, wake } from "./follow.ts";
import { INBOX_JOB, inboxAnswer, inboxJob, inboxList, inboxSet, inboxUndo } from "./inbox.ts";
import { chatMentions, personCanSee } from "./mentions.ts";
import { add, byId, finish, messageAt, needsYou, rememberedMessages, setMemoryRefreshed, setRemembered, setSetupChanged, showItem, whenWaits } from "./messages.ts";
import { messagePin, messagePins } from "./pins.ts";
import { ports } from "./ports.ts";
import { pinsGet, pinsSet, readsGet, readsSet, sectionsGet, sectionsSet, sidebarGet, sidebarSet } from "./prefs.ts";
import { PROMPT_JOB, promptAnswerJob, promptJob } from "./prompts.ts";
import { approvalAnswer, closeOpen, create, FILL_EXPIRY_JOB, fillExpiry, GATED_CHECK_JOB, GATED_RUN_JOB, TASK_CHECK_JOB, TASK_RUN_JOB, gatedCheck, gatedResult, gatedRun, openRequest, openRequests, PROMPT_ANSWER_JOB, requestsList, secretSubmit, signInDismiss } from "./requests.ts";
import { each, everyBot, ITS_BOT } from "../seeing.ts";

export { LEAD_CALLS } from "./lead_calls.ts";
export { activityById, activityBySource, add, byId, type ChatActivityEventData, type ChatActivityKind, type ChatActivityTone, closeOpen, cmdCheck, create, emitActivityEvent, ensureChat, finish, isChatVisible, isWaitingChatItem, type MemoryChange, messageAt, needsYou, type NewActivity, noteSent, openRequest, openRequests, personCanSee, recordActivity, recordMemoryChanges, rememberedMessages, sendAsAgent, setMemoryRefreshed, setRemembered, setSetupChanged, showItem, systemLine, whenWaits };
export { hiddenChats } from "./prefs.ts";
export { orderPerson, requestFor, requestForMany } from "./whom.ts";
export { chatStates, cardItems, openCardRows, visibleChat } from "./messages.ts";

export const area: Area = {
  name: "chat",
  tools: {
    chat_send: {
      inside: input => input.chips?.length ? undefined : chatSend,
      outside: async (call, input) => {
        const check = await ports(call.service).prepareChipCheck?.(call.team, input.chips!);
        return call.service.db.transaction(call.team, tx => chatSend({ ...call, tx }, input, check));
      },
    },
    chat_history: chatHistory,
    chat_find: chatFind,
    chat_mentions: chatMentions,
    chat_message_pins: messagePins,
    chat_message_pin: messagePin,
    chat_stop: chatStop,
    chat_start_now: chatStartNow,
    project_stop: projectStop,
    chat_nudge_clear: nudgeClear,
    chat_ask_dismiss: chatAskDismiss,
    chat_reads_get: readsGet,
    chat_reads_set: readsSet,
    chat_pins_get: pinsGet,
    chat_pins_set: pinsSet,
    chat_sections_get: sectionsGet,
    chat_sections_set: sectionsSet,
    sidebar_order_get: sidebarGet,
    sidebar_order_set: sidebarSet,
    inbox_set: inboxSet,
    inbox_list: inboxList,
    inbox_answer: inboxAnswer,
    inbox_undo: inboxUndo,
    agent_messages: agentMessages,
    requests_list: requestsList,
    approval_answer: approvalAnswer,
    sign_in_dismiss: signInDismiss,
    // It waits on the sink's node: no transaction is held meanwhile.
    secret_submit: outside(secretSubmit),
  },
  jobs: {
    ...each(everyBot("a computer's bots are all told that it is back, and a request or a message is found by its id alone"), {
      [FOLLOW_JOB]: (run) => follow(run),
      [HELD_JOB]: heldJob,
      [GATED_RUN_JOB]: gatedRun,
      [GATED_CHECK_JOB]: gatedCheck,
      [TASK_RUN_JOB]: gatedRun,
      [TASK_CHECK_JOB]: gatedCheck,
      [FILL_EXPIRY_JOB]: fillExpiry,
      [FIND_MOVED_JOB]: (run, job) => findMovedJob(run, job.data as { after?: number }),
      // Each waits on a machine (a proposal's check, a prompt's answer): no transaction is held meanwhile.
      [PROMPT_ANSWER_JOB]: outsideJob(promptAnswerJob),
      [PROMPT_JOB]: outsideJob(promptJob),
    }),
    ...each(ITS_BOT, {
      [FIND_INDEX_JOB]: (run: Run, job: Job) => indexJob(run, job.data as { machineId: string; projectId: string }),
      [INBOX_JOB]: outsideJob(inboxJob),
    }),
  },
  node: each(everyBot("a command's result names the request it answers, not the bot"), { gated_result: gatedResult, cmd_result: unclaimedResult }),
  sends: ["cmd_check", "gated_run", "gated_resume", "gated_task_target", "gated_task_run"],
  loops: ["chat", "approvals"],
  events: wake,
  migrations: [{ name: "202612261815_chat_unread", sql: m202612261815_chat_unread }, { name: "202701012234_chat_inbox", sql: m202701012234_chat_inbox }],
};
