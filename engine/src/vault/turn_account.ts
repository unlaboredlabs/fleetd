import type { ClaudeAccount, ThreadRef } from "fleetd/contracts";
import { accountFromKey, modelAccountKey, type Setup } from "fleetd/hub/claude_accounts/setup";
import { CAP_ACCOUNT_SLOTS, CAP_KEY_FALLBACK, CAP_MODEL_TURN_ACCOUNT, CAP_TURN_ACCOUNT } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionCall } from "fleetd/shared/sessions";
import { together, type Tx } from "../area.ts";
import { offHomeAgent } from "../machines/own.ts";
import { setThreadAccountKey } from "./thread_accounts.ts";
import { setup as claudeSetup, whoseForLead, whoseForTask } from "./claude_accounts.ts";
import { setup as modelSetup } from "./model_accounts.ts";

export type TurnAccount = Pick<Extract<SessionCall, { op: "send" }>, "claudeAccount" | "modelAccount" | "keyFallback" | "usageRetry">;

export function turnAccount(setup: Setup, account: ClaudeAccount, machine: string, caps: readonly string[], retry = false): TurnAccount {
  const provider = setup.provider;
  const send: TurnAccount = provider === "claude" ? { claudeAccount: account } : { modelAccount: { provider, account } };
  if (account.kind === "person" && caps.includes(CAP_KEY_FALLBACK) && setup.keyFallback(account.personId, machine)) send.keyFallback = true;
  if (retry && (provider === "google" || provider === "xai" || provider === "openai" && machine === RUNNER_ID)) send.usageRetry = true;
  return send;
}

export async function directTurn(tx: Tx, thread: ThreadRef, retry = false) {
  const next = await continuation(tx, thread, retry);
  if (next.key && thread.machineId !== RUNNER_ID) await setThreadAccountKey(tx, thread.machineId, thread.threadId, next.key);
  return next;
}

export async function continuation(tx: Tx, thread: ThreadRef, retry: boolean, parkedKey?: string): Promise<{ key?: string; wait?: string; send?: TurnAccount }> {
  const { machineId, threadId } = thread;
  const [wait, [row]] = await together(
    offHomeAgent(tx, thread),
    tx<{ account: string; capabilities: string[]; workstream_id: string | null }[]>`
      select a.account, m.capabilities, t.workstream_id from thread_accounts a
      join machine_links m on m.machine_id = a.machine_id
      left join tasks t on t.thread_id = a.thread_id and t.data #>> '{threadRef,machineId}' = a.machine_id
      where a.machine_id = ${machineId} and a.thread_id = ${threadId} limit 1`,
  );
  if (wait) return { wait };
  // One on an added endpoint (`@…:local`) runs on no one's account: there is no other to move it to.
  if (!row || row.account.startsWith("@") || parkedKey !== undefined && parkedKey !== row.account) return {};
  const current = accountFromKey(row.account.split(":").at(-1)!);
  if (current?.kind !== "person") return {};
  const prefix = row.account.split(":")[0];
  const provider = prefix === "openai" || prefix === "google" || prefix === "xai" ? prefix : undefined;
  const caps = row.capabilities ?? [];
  if (!caps.includes(CAP_ACCOUNT_SLOTS) || !caps.includes(provider ? CAP_MODEL_TURN_ACCOUNT : CAP_TURN_ACCOUNT)) {
    return current.accountId ? { wait: "Update fleetd on this computer to run work on this account." } : {};
  }
  const setup = provider ? await modelSetup(tx, provider) : await claudeSetup(tx);
  if (parkedKey && !setup.room(current, machineId)?.limited) return {};
  const whose = row.workstream_id ? await whoseForTask(tx, setup, row.workstream_id) : whoseForLead(current.personId, setup);
  const on = setup.runsOn(whose, machineId, retry ? { retry: row.account } : row.account);
  if (on.kind === "refused") return { wait: on.message };
  if (on.kind !== "account") return { wait: setup.words.refusal(setup.names.get(current.personId) ?? "the person who asked") };
  if (parkedKey && setup.room(on.account, machineId)?.limited) return {};
  return { key: modelAccountKey(setup.provider, on.account), send: turnAccount(setup, on.account, machineId, caps, retry) };
}
