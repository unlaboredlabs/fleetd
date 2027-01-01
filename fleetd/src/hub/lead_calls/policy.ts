// Who may start and steer agents: enforced on every lead call by the hub,
// whatever a prompt says or a tool list offers. A lead is depth 0 and its tasks depth 1; nothing goes deeper, so a
// task's agent never starts another agent, but for a writer's helper (`helper_start`): a read task in the writer's
// order that starts nothing. A lead may have any number of tasks open: those past its bot's max agents queue and start
// by themselves as slots free.
import { ToolError } from "../../shared/errors.ts";
import { MAIL_KEEPS_TO_ITSELF, MAIL_NEVER_SENDS } from "../automations/mail.ts";
import type { CallerAgent, LeadCall } from "./types.ts";

/** A lead's tasks are depth 1; a call that would start an agent below that is refused. */
export const MAX_DEPTH = 1;

/** The calls a task's agent makes. Only a lead closes work. */
export const WORKER_OPS: readonly string[] = [
  "review_verdict",
  "ask_lead",
  "task_list",
  "agent_message",
  "monitor_wake",
  "brief_read",
  "decisions_search",
  "review_read",
  "wait_ci",
  "pull_request",
  "chat_file",
  "artifact_publish",
  "artifact_read",
  "attachment_read",
  "job_key",
  "job_run",
  "job_show",
  "job_cancel",
  "job_list",
  "vault_items",
  "vault_store",
  "share_port",
  // A writer's helper (tasks/helpers.ts): a read task with no fleetd tools, so it goes no deeper.
  "helper_start",
];
/** Calls whose result the agent's side reads and puts in words of its own (cli/agent_mcp, cli/mac_tool), so a field added to it never reaches the model. */
const REWORDED_OPS: readonly string[] = ["attachment_read", "personal_computer", "vault_store", "job_key", "mac", "monitor"];
/**
 * Whether a lead's call's result may say that the person waits: not its words to them, a call its node makes, or a
 * result reworded on the way, as one with a `message` is (the model sees only that: `browserResult`).
 */
export const saysWaiting = (op: string, result: Record<string, unknown>): boolean =>
  op !== "reply" && op !== "nudge" && op !== "monitor_wake" && !NODE_OPS.includes(op) && !REWORDED_OPS.includes(op) && typeof result.message !== "string";
/** The calls a task's node makes for it: its browser sessions (node/browser), and a project's purchases in them. */
export const NODE_OPS: readonly string[] = [
  "browser_session",
  "browser_recording_part",
  "browser_takeover",
  "browser_signins_get",
  "browser_signins_put",
  "purchase_open",
  "purchase_claim",
  "purchase_filled",
  "secure_input_open",
  "secure_input_claim",
  "secure_input_filled",
  "sign_in_open",
  "vault_fill",
  "vault_filled",
  "vault_items",
  "session_route",
  "session_step",
  "mac_where",
  "mac_send",
  "mcp_oauth_renew",
  "google_tool",
  "github_token_renew",
];
/** The calls that start an agent. */
export const SPAWN_OPS: readonly string[] = ["task_spawn"];
/** The only calls of a nightly memory refresh's session (hub/memory/refresh). */
export const MEMORY_REFRESH_OPS: readonly string[] = ["memory_read", "remember", "forget"];

const MAIL_CHANGES_NONE = "A new mail started this work, and automations change or run by hand only when the person asks in chat.";
const MAIL_TEACHES_NONE = "A new mail started this work, so it changes nothing the bot remembers. Tell the person; it can be remembered once they say so in chat.";
const MAIL_SETS_NONE = "A new mail started this work, so it changes nothing about how the bot works. Tell the person; it can be done once they say so in chat.";
/** What work a mail started can't do, in any approval mode: it reaches out, or leaves a change that lasts: in what
 * starts by itself, what the bot remembers or how it works. What only asks the person first isn't here. */
const NOT_FROM_MAIL: Readonly<Record<string, string>> = {
  project_message: MAIL_NEVER_SENDS,
  purchase_open: MAIL_NEVER_SENDS,
  vault_fill: MAIL_NEVER_SENDS,
  vault_share: MAIL_NEVER_SENDS,
  confirm_step: MAIL_NEVER_SENDS,
  secure_input_open: MAIL_NEVER_SENDS,
  personal_computer: MAIL_NEVER_SENDS,
  automation_create: MAIL_CHANGES_NONE,
  automation_update: MAIL_CHANGES_NONE,
  automation_delete: MAIL_CHANGES_NONE,
  automation_run: MAIL_CHANGES_NONE,
  remember: MAIL_TEACHES_NONE,
  forget: MAIL_TEACHES_NONE,
  decide: MAIL_SETS_NONE,
  skill_save: MAIL_SETS_NONE,
  skill_install: MAIL_SETS_NONE,
  project_setup: MAIL_SETS_NONE,
  repo_add: MAIL_SETS_NONE,
  repo_create: MAIL_SETS_NONE,
  repo_remove: MAIL_SETS_NONE,
  vault_store: MAIL_SETS_NONE,
};

/** Refuses such a call when `fromMail` says a mail started the caller's work, and one that `leaves` it for an order that may send. */
export function checkMailWork(call: LeadCall, fromMail: () => boolean, leaves: () => boolean): void {
  const why = Object.hasOwn(NOT_FROM_MAIL, call.op) ? NOT_FROM_MAIL[call.op] : HANDS_ON.includes(call.op) && leaves() ? MAIL_KEEPS_TO_ITSELF : undefined;
  if (why !== undefined && fromMail()) throw new ToolError("forbidden", why);
}

/** The calls that start, brief or steer an order's work (leads/inputs.ts `leavesMail`). */
const HANDS_ON: readonly string[] = ["task_spawn", "task_message", "agent_message", "brief_create"];

export const depth = (agent: CallerAgent) => (agent.kind === "task" ? 1 : 0);

/** Whether `agent` may make the call `op`; the refusal's `fix` says why and what to do instead. Throws the refusal. */
export function check(agent: CallerAgent, op: string): void {
  switch (agent.kind) {
    case "task": {
      const task = agent.taskId;
      if (SPAWN_OPS.includes(op) && depth(agent) + 1 > MAX_DEPTH) {
        throw new ToolError(
          "forbidden",
          `${task} is a task, and a task's agent can't start agents: fleetd runs one level, a lead and its tasks.`,
          "Do this work yourself. If it is too big for one task, say so with ask_lead: your lead decides whether to split it.",
        );
      }
      if (!WORKER_OPS.includes(op) && !NODE_OPS.includes(op)) {
        throw new ToolError(
          "forbidden",
          `${op} is a lead's call, and ${task} is a task.`,
          "A task reports its review verdict (report), asks its lead (ask_lead), reads its brief (brief_read), " +
            "decisions (decisions_search), its PRs' reviews (review_read) and its bot's agents (agents), writes to another agent (agent_message), and may upload an image or file for your " +
            "lead to show (chat_file), publish a report (publish_artifact), read one of your bot's (artifact_read), save a file the human attached (attachment_read) or " +
            "wait on CI (wait_ci). Put anything else in your result or ask your lead.",
        );
      }
      return;
    }
    case "memory_refresh":
      if (!MEMORY_REFRESH_OPS.includes(op)) {
        throw new ToolError(
          "forbidden",
          `${op} isn't a call of the nightly memory refresh, which only reads and writes memory.`,
          "Use memory_read, remember and forget only, then end your turn.",
        );
      }
      return;
    case "person":
    case "lead":
      if (op === "ask_lead") {
        throw new ToolError(
          "invalid",
          "ask_lead is a task's question for its lead, and this call comes from no task.",
          "A lead asks the human with ask.",
        );
      }
      // A verdict binds the train's review of the lead's own work: only the review task records it.
      if (agent.kind === "lead" && op === "review_verdict") {
        throw new ToolError(
          "forbidden",
          "review_verdict is a review task's own verdict, and a lead records none: the train's review checks the " +
            "lead's own work.",
          "Have the writer fix open findings, or request an independent recheck. Only reviewers can confirm fixes.",
        );
      }
      if (op === "brief_read") {
        throw new ToolError(
          "invalid",
          "brief_read reads a task's own brief, and this call comes from no task.",
          "A lead reads its workstreams' briefs in its state block.",
        );
      }
      if (op === "pull_request") {
        throw new ToolError("forbidden", "Only an agent in an order can use pull_request.", "Have the order's writer handle its PR.");
      }
      if (op === "wait_ci") {
        throw new ToolError(
          "invalid",
          "wait_ci wakes the task that asked, and this call comes from no task.",
          "A lead hears of its PRs' CI from the train; to watch another run, spawn a read task that waits on it.",
        );
      }
      if (op === "agent_message") {
        throw new ToolError(
          "invalid",
          "agent_message is one agent's message to another, and this call comes from no task.",
          "A lead steers its agents with message_agent.",
        );
      }
  }
}

/** `check`, and what only the call itself says. */
export function checkCall(agent: CallerAgent, call: LeadCall): void {
  check(agent, call.op);
  // A call from no session carries no person's identity: it starts and continues no work, and answers no review.
  if (agent.kind === "person" && ["task_spawn", "task_message", "change_enqueue", "review_plan"].includes(call.op)) {
    throw new ToolError("forbidden", "A local shell has no workspace identity to start or continue work.", "Send your request from the signed-in app.");
  }
  if (agent.kind === "person" && call.op === "review_choose") {
    throw new ToolError("forbidden", "A local shell has no workspace identity to answer a review.", "Choose on the PR in the signed-in app.");
  }
  // A tidy reads and writes only its person's own memory.
  if (agent.kind === "memory_refresh" && agent.person !== undefined) {
    const scope = call.scope ?? (call.op === "memory_read" ? "project" : undefined);
    if (scope !== "user") {
      throw new ToolError(
        "forbidden",
        "The tidy of a person's own memory only reads and writes theirs: it never touches a bot's memory.",
        "Use scope user, then end your turn.",
      );
    }
    return;
  }
  // The refresh adds to a person's own memory, but never changes or removes what is there.
  const userMdChanged =
    (call.op === "remember" && call.scope === "user" && call.replaces != null) ||
    (call.op === "forget" && call.scope === "user");
  if (agent.kind === "memory_refresh" && userMdChanged) {
    throw new ToolError(
      "forbidden",
      "The nightly refresh only adds to user memory: it never replaces or removes an entry there.",
      "Add the lesson as a new user memory entry, or leave user memory as it is.",
    );
  }
}
