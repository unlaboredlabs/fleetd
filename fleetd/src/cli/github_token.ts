// `fleetd github-token renew`: what an agent's `git` or `gh` wrapper (node/order_token.ts) runs when its order's
// `GH_TOKEN` is a placeholder GitHub refuses. It asks the node, for the session it runs in (FLEETD_THREAD_ID), to have
// the workspace renew the order's token now (`github_token_renew`); the node holds the new one before this ends, and
// the wrapper reads it from the order's script. Never prints a token: only why one couldn't be had.
import { sendToNode } from "./agent_mcp/socket.ts";

const USAGE = "usage: fleetd github-token renew (run by an agent's git or gh, with FLEETD_NODE_SOCK set)";
/** The hub's renewal asks GitHub, then hands the token to this machine: well within this. */
const TIMEOUT_MS = 60_000;
/** A node restarting: not waited for long, as git waits on this. */
const CONNECT_WAIT_MS = 5_000;

export async function run(argv: string[], send: typeof sendToNode = sendToNode): Promise<number> {
  const sock = process.env.FLEETD_NODE_SOCK;
  if (argv.length !== 1 || argv[0] !== "renew" || !sock) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const thread = process.env.FLEETD_THREAD_ID;
  const frame = { t: "browser_call", id: `github-token-${process.pid}`, cwd: process.cwd(), call: { op: "github_token_renew" }, ...(thread ? { threadId: thread } : {}) };
  let answer: Record<string, unknown>;
  try {
    answer = await send(sock, frame, TIMEOUT_MS, CONNECT_WAIT_MS);
  } catch (error) {
    process.stderr.write(`fleetd: couldn't ask the workspace for a GitHub token: ${String(error)}\n`);
    return 1;
  }
  const error = answer.error as { message?: unknown } | undefined;
  if (error) {
    process.stderr.write(`fleetd: the workspace didn't renew the order's GitHub token: ${String(error.message ?? "it refused")}\n`);
    return 1;
  }
  const result = (answer.result ?? {}) as { renewed?: unknown; problem?: unknown };
  if (result.renewed === "yes") return 0;
  process.stderr.write(`fleetd: the workspace didn't renew the order's GitHub token${typeof result.problem === "string" && result.problem ? `: ${result.problem}` : ""}\n`);
  return 1;
}
