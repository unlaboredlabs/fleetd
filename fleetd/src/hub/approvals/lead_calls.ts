// The lead's calls that open and withdraw requests:
// `gated_run`, `request_secret` and `request_withdraw`, through the lead-call registry.
import type { HumanRequest, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { type LeadCaller, leadCalls } from "../lead_calls/index.ts";
import { requireOrderAccount } from "../leads/order_account.ts";
import { store } from "../store/hub_store.ts";
import { vault } from "../vault/index.ts";
import { holders, holdersHint } from "../vault/share.ts";
import { namedInstead } from "../vault/share_call.ts";
import { approvals, GATED_DEFAULT_TIMEOUT_SEC, type GatedRunInput, type RequestSecretCall } from "./index.ts";
import { CARD_REPLY, reusedNext } from "./outcome.ts";
import { resolveTask } from "./task_target.ts";
import { parseSecretSink, secretEnvName } from "./sink.ts";

const resultOf = (r: HumanRequest, next: string) => ({ requestId: r.requestId, state: r.state, next: r.state === "open" ? `${next} ${CARD_REPLY}` : next });

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The workstream a call names must be its caller's project's. */
function checkWorkstream(hub: Hub, caller: LeadCaller, workstreamId: string | undefined): void {
  if (workstreamId === undefined) return;
  const n = /^W([1-9][0-9]{0,9})$/.exec(workstreamId)?.[1];
  const row =
    n === undefined
      ? undefined
      : hub.db.conn
          .query<{ machine_id: string; project_id: string }, [number]>("SELECT machine_id, project_id FROM workstreams WHERE n = ?")
          .get(Number(n));
  if (!row || row.machine_id !== caller.projectRef.machineId || row.project_id !== caller.projectRef.projectId) {
    throw new ToolError(
      "not_found",
      `There is no workstream ${workstreamId} in your bot.`,
      "Use a workstream id from the digest at the top of your last wake.",
    );
  }
  requireOrderAccount(hub, caller.projectRef, workstreamId);
}

/** The `gated_run` lead call: opens the approval holding exactly the lead's command. */
export async function gatedRunCall(hub: Hub, caller: LeadCaller, call: Record<string, unknown>) {
  const input: GatedRunInput = {
    argv: Array.isArray(call.argv) ? (call.argv as string[]) : [],
    cwd: str(call.cwd),
    class: str(call.class) ?? "",
    reason: str(call.reason) ?? "",
    secretEnv: Array.isArray(call.secretEnv) ? (call.secretEnv as GatedRunInput["secretEnv"]) : undefined,
    timeoutSec: typeof call.timeoutSec === "number" ? call.timeoutSec : GATED_DEFAULT_TIMEOUT_SEC,
    workstreamId: str(call.workstreamId),
  };
  const task = call.op === "gated_task_run" ? await resolveTask(hub, caller, input.workstreamId ?? "", str(call.taskId) ?? "") : undefined;
  const r = await approvals(hub).gatedRun(caller.projectRef, input, task);
  return resultOf(
    r,
    "carry on with other work: the person approves or denies it in chat, and the exit code and output tail arrive in a wake.",
  );
}

/** Registers the request calls, checking a named workstream belongs to the caller's project. */
/** The other bots that hold `name` as a variable of their own that doesn't reach `r` yet, with their titles. */
function elsewhereFor(hub: Hub, r: ProjectRef, name: string): { machineId: string; projectId: string; title: string }[] {
  const v = vault(hub);
  if (v.keys.locked || v.problem !== undefined) return [];
  const rows = v.store.select("kind = 'env' AND scope = 'project' AND env_name = ?", [name]);
  return holders(rows, name, r).flatMap((h) => {
    const p = store(hub).projectGet(h);
    return p && p.archivedAt === undefined ? [{ ...h, title: p.title }] : [];
  });
}

export function registerLeadCalls(hub: Hub): void {
  const calls = leadCalls(hub);
  calls.register("gated_run", async (caller, call) => {
    checkWorkstream(hub, caller, str(call.workstreamId));
    return gatedRunCall(hub, caller, call);
  });
  calls.register("gated_task_run", (caller, call) => gatedRunCall(hub, caller, call));
  calls.register("request_secret", async (caller, call) => {
    checkWorkstream(hub, caller, str(call.workstreamId) ?? parseSecretSink(str(call.sink) ?? "")?.order);
    const secret: RequestSecretCall = {
      key: str(call.key) ?? "",
      sink: str(call.sink) ?? "",
      text: str(call.text) ?? "",
      envName: str(call.envName),
      workstreamId: str(call.workstreamId),
      anyway: call.anyway === true,
    };
    if (!(secret.key.length <= 80 && /^[a-z0-9]+(\.[a-z0-9_-]+)*$/.test(secret.key)) || secret.text.length === 0) {
      throw new ToolError("invalid", "request_secret takes a key (a dotted slug), a sink and a text.");
    }
    // A variable other bots of the workspace have already: their lead shares it, nobody pastes it again. An order's
    // is looked for only once the bot's own kept answer to the key didn't serve: that one needs nobody.
    const name = secret.sink.startsWith("env:") || secret.sink.startsWith("order:") ? (secret.envName ?? secretEnvName(secret.key)) : undefined;
    const toOrder = secret.sink.startsWith("order:");
    const others = () => (name !== undefined && call.anyway !== true ? elsewhereFor(hub, caller.projectRef, name) : []);
    let elsewhere = toOrder ? [] : others();
    const shared = new Error("another bot has it");
    // An order's variable the bot's Vault keeps for the orders that name it: this order names it, nobody is asked.
    let named: Record<string, unknown> | undefined;
    const order = toOrder ? parseSecretSink(secret.sink)?.order : undefined;
    const r =
      elsewhere.length > 0
        ? undefined
        : await approvals(hub)
            .requestSecret(caller.projectRef, secret, () => {
              if (name !== undefined && order !== undefined && call.anyway !== true) named = namedInstead(hub, caller, name, order);
              if (named) throw shared;
              if (toOrder) elsewhere = others();
              if (elsewhere.length > 0) throw shared;
            })
            .catch((e) => {
              if (e !== shared) throw e;
              return undefined;
            });
    if (named) return named;
    if (!r) return { elsewhere, next: holdersHint(name ?? "", elsewhere.map((b) => b.title)) };
    if (r.state === "stored" && r.evidence?.includes("; moved to ") === true) return resultOf(r, `Moved the kept answer to ${secret.sink}. Delivery is queued; no new entry is needed.`);
    if (r.state === "stored") return resultOf(r, reusedNext(secret.sink));
    return resultOf(r, "carry on: the person enters it in chat, and only its fingerprint arrives in a wake.");
  });
  calls.register("request_withdraw", async (caller, call) => {
    const r = await approvals(hub).withdraw(caller.projectRef, caller.by, str(call.requestId) ?? "");
    return resultOf(r, "withdrawn.");
  });
}
