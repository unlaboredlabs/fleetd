// A session call from the vault to a machine's node (the hub's link/node_port.ts over its executor's `call`):
// `project_env` and `order_env_drop` for a delivery, the Claude accounts' and 1Password's calls. It goes over the
// machine's link, whichever instance holds it, and fails as the hub's executor does (ExecutorError), so a tool
// words it with the hub's `fromExecutor`.
import { ExecutorError, type NodeOperation } from "fleetd/hub/executor/error";
import { CLAUDE_PAGE_WAIT_SEC, NodeCommandError } from "fleetd/hub/link/commands";
import { fromExecutor } from "fleetd/hub/link/node_errors";
import type { SessionResult } from "fleetd/shared/sessions";
import type { Service, Tx } from "../area.ts";
import { links } from "../link/area.ts";

/** The node gave no answer: it isn't linked, its link dropped or it stayed silent. */
const unreached = (e: unknown) => e instanceof NodeCommandError && (e.reason === "offline" || e.reason === "lost" || e.reason === "no_reply");

/** Whether `e` says the node is away, so asking it again now would only wait again. */
export const away = (e: unknown) => unreached(e) || (e instanceof ExecutorError && unreached(e.cause));

/**
 * One session call to `machineId`'s node: its output. A caller inside a transaction hands it over as `tx` (who
 * holds the link is read in it).
 */
export async function nodeCall(
  service: Service,
  team: string,
  machineId: string,
  operation: NodeOperation,
  call: { op: string } & Record<string, unknown>,
  waitMs: number,
  options: { tx?: Tx } = {},
): Promise<Record<string, unknown>> {
  let reply: { result?: SessionResult };
  try {
    reply = (await links(service).request(team, machineId, { t: "session_call", id: "", call } as never, { waitSec: waitMs / 1000, ...options })) as { result?: SessionResult };
  } catch (e) {
    const failed = e instanceof NodeCommandError && e.reason === "offline" ? ExecutorError.notConnected(machineId) : ExecutorError.failed(machineId, operation, e instanceof Error ? e.message : String(e));
    failed.cause = e;
    throw failed;
  }
  const result = reply.result;
  if (result && "err" in result) throw ExecutorError.failed(machineId, operation, result.err.message || "no reason given", result.err.fix);
  return (result && "ok" in result ? result.ok : {}) as Record<string, unknown>;
}

/** Each session call a tool of this area sends: the executor's operation it reports under, and how long it waits (the hub's link/node_port.ts). */
const CALLS: Record<string, [NodeOperation, number]> = {
  claude_account_secret: ["project", 15_000],
  gemini_key: ["project", 15_000],
  connection_key: ["project", 15_000],
  tool_options: ["project", 15_000],
  tool_variable: ["project", 15_000],
  // One real start of a tool, installed first where it isn't: on fleetd's computers on one made for it.
  tool_try: ["project", 230_000],
  xai_key: ["project", 15_000],
  xai_key_test: ["read", 60_000],
  onepassword_token: ["project", 15_000],
  claude_account_test: ["read", 100_000],
  gemini_key_test: ["read", 60_000],
  claude_signin: ["read", 100_000],
  // A sign-in's start makes a computer and starts agy on it, with room for the link.
  model_signin: ["read", 150_000],
  // A ChatGPT sign-in's renewal gives Codex a minute (fleetd's node/actions/model_signin.ts RENEW_WAIT_MS).
  model_signin_renew: ["read", 90_000],
  // Add a model ID's one tiny call: Claude Code on a machine's own login answers within its 90 s (fleetd's node/actions/model_test.ts).
  model_test: ["read", 100_000],
  onepassword_test: ["read", 230_000],
  onepassword_cards: ["read", 230_000],
  // The hosted machine reads 1Password on a computer it makes for the call: the Test's room for it.
  vault_import_search: ["read", 230_000],
  vault_import_read: ["read", 230_000],
};

/** One session call from a tool to `m`'s node, outside any transaction: its output, or a ToolError in the executor's words. */
export async function sessionCall({ service, team }: { service: Service; team: string }, m: string, call: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
  const [operation, usual] = CALLS[call.op] ?? ["read", 15_000];
  // A sign-in's page: the machine may install Claude Code first.
  const waitMs = call.op === "claude_signin" && call.code === undefined ? CLAUDE_PAGE_WAIT_SEC * 1000 : usual;
  try {
    return await nodeCall(service, team, m, operation, call, waitMs);
  } catch (e) {
    throw fromExecutor(e);
  }
}
