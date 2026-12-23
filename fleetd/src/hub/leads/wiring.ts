// The leads area's ports over the hub: a lead launches through the
// executor on the account its project runs on, its wakes go through the offline write queue, its turn stops as the
// chat's Stop stops it, and the node's hello says whether it runs one lead per machine.
import type { ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_ASSISTANT, CAP_CONFIRM_START, CAP_LAUNCH_AHEAD, CAP_ONE_LEAD_MODE, CAP_SESSION_RESTORE } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { forLead as accountForLead, isRefusal, type NodeAccounts } from "../claude_accounts/index.ts";
import { CAP_CLAUDE_ACCOUNTS } from "../claude_accounts/tools.ts";
import { ExecutorError, executors, STOP_TIMEOUT_MS } from "../executor/index.ts";
import { interruptNow } from "../executor/projects.ts";
import { launch } from "../executor/sessions.ts";
import { offClaude } from "../model_accounts/index.ts";
import { fromExecutor } from "../executor/tools.ts";
import { link } from "../link/server.ts";
import { WriteError, writeQueue } from "../queue/index.ts";
import { store } from "../store/hub_store.ts";
import { leadWiring, type LaunchInput } from "./ports.ts";

/** claude_accounts `node_accounts`: whether the machine's node runs Claude accounts. */
function nodeAccounts(hub: Hub, m: string): NodeAccounts {
  const l = link(hub);
  return l.can(m, CAP_CLAUDE_ACCOUNTS) ? "runs" : l.lacks(m, CAP_CLAUDE_ACCOUNTS) ? "too_old" : "offline";
}

/** Sets the leads area's launch, send, interrupt and one-lead mode on `leadWiring(hub).ports`. */
export function wire(hub: Hub): void {
  const end = async (thread: { machineId: string; threadId: string }, superseded?: true) => {
    try {
      await executors(hub).call(thread.machineId, "stop", { op: "stop", sessionId: thread.threadId, ...(superseded ? { superseded } : {}) }, STOP_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof ExecutorError && error.kind === "thread_not_found") return;
      throw error instanceof ExecutorError ? fromExecutor(error) : error;
    }
  };
  Object.assign(leadWiring(hub).ports, {
    launch: async (machineId: string, input: LaunchInput, role: "lead" | "assistant", projectRef?: ProjectRef) => {
      if (input.switching && !link(hub).can(machineId, CAP_CONFIRM_START)) {
        throw new ToolError("invalid", `The computer ${machineId} cannot confirm the selected lead model.`, `Update fleetd on ${machineId} and reconnect it.`);
      }
      // An older node can't decode the assistant role and would drop its link on the launch.
      if (role === "assistant" && !link(hub).can(machineId, CAP_ASSISTANT)) {
        throw new ToolError(
          "invalid",
          `fleetd on ${machineId} is too old to run a bot.`,
          `Run fleetd update on ${machineId}; the bot's message waits until then.`,
        );
      }
      // An older node would start a turn with the start text alone.
      if (input.ahead && !link(hub).can(machineId, CAP_LAUNCH_AHEAD)) {
        throw new ToolError("invalid", `fleetd on ${machineId} is too old to start a lead ahead of its first message.`, `Run fleetd update on ${machineId}.`);
      }
      if (input.restore && !link(hub).can(machineId, CAP_SESSION_RESTORE)) {
        throw new ToolError("invalid", `fleetd on ${machineId} is too old to resume a moved lead.`, `Run fleetd update on ${machineId}.`);
      }
      // A lead's first turn runs on the account of whoever asked for it, else the hub's on `machineId`.
      const bot = projectRef ?? { machineId, projectId: input.projectId };
      const account = offClaude(input.choice.model) ? undefined : accountForLead(hub.db, (m) => nodeAccounts(hub, m), bot, machineId, input.payer);
      if (isRefusal(account)) throw new ToolError("invalid", account.message, account.fix);
      try {
        const out = await launch(hub, machineId, input, {
          role,
          leadChoice: input.choice,
          mcpRole: "lead",
          projectRef: bot,
          ...(account === undefined ? {} : { claudeAccount: account }),
          ...(input.payer !== undefined ? { payer: input.payer } : {}),
        });
        return out.threadId;
      } catch (error) {
        throw error instanceof ExecutorError ? fromExecutor(error) : error;
      }
    },
    send: async (thread: { machineId: string; threadId: string }, message: string, clientRequestId: string) => {
      try {
        return (await writeQueue(hub).send(thread, message, clientRequestId)).queued;
      } catch (error) {
        if (!(error instanceof WriteError)) throw error;
        if (error.kind === "MachineNotConnected") {
          throw new ToolError(
            "machine_offline",
            `Machine ${thread.machineId} has no live node link.`,
            "Wait for the machine to come back online, then try again.",
          );
        }
        // The node's own words and fix, e.g. claude not logged in and how to log it in.
        throw new ToolError("failed", error.message, error.kind === "NodeRequestFailed" ? error.fix : undefined);
      }
    },
    halt: (thread: { machineId: string; threadId: string }) => end(thread),
    retire: (thread: { machineId: string; threadId: string }) => end(thread, true),
    interrupt: async (thread: { machineId: string; threadId: string }) => {
      try {
        await interruptNow(hub, thread);
      } catch (error) {
        if (error instanceof ExecutorError && error.kind === "thread_not_found") return;
        throw error instanceof ExecutorError ? fromExecutor(error) : error;
      }
    },
    oneLeadMode: (machineId: string) => link(hub).can(machineId, CAP_ONE_LEAD_MODE),
    isOnline: (machineId: string) => {
      const m = store(hub).machineGet(machineId);
      return m !== undefined && m.status !== "offline" && executors(hub).isConnected(machineId);
    },
  });
}
