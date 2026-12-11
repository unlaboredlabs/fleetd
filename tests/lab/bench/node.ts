// One tool call to this session's own fleetd node, over its socket: how the bench reads the workspace's past orders
// (`agents`, read only) and publishes its cases and card (`publish_artifact`) when it runs inside a fleetd agent. It
// never reaches a throwaway hub: those take their calls over MCP (run_case.ts).
import { randomUUID } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** Whether this process runs inside a fleetd agent's session, whose node answers `nodeTool`. */
export const inAgent = () => process.env.FLEETD_THREAD_ID !== undefined;

/** `op` (fleetd/src/cli/agent_mcp/tools.json names each tool's) with `args`: the node's result, or a thrown error. */
export const nodeTool = (op: string, args: Record<string, unknown> = {}, waitMs = 120_000): Promise<Record<string, any>> => {
  const sock = process.env.FLEETD_NODE_SOCK || path.join(os.homedir(), ".fleetd/node/node.sock");
  const frame: Record<string, unknown> = { t: "lead_call", id: `cli-${process.pid}-${randomUUID()}`, cwd: process.cwd(), call: { op, ...args } };
  if (process.env.FLEETD_THREAD_ID) frame.threadId = process.env.FLEETD_THREAD_ID;
  return new Promise((resolve, reject) => {
    const conn = net.connect(sock);
    let buffer = "";
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error(`${op}: no answer from the node in ${waitMs / 1000}s`));
    }, waitMs);
    conn.on("connect", () => conn.write(`${JSON.stringify(frame)}\n`));
    conn.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      conn.end();
      const answer = JSON.parse(buffer.slice(0, end)) as { result?: Record<string, any>; error?: { code: string; message: string } };
      if (answer.error) reject(Object.assign(new Error(`${op}: ${answer.error.message}`), { code: answer.error.code }));
      else resolve(answer.result ?? {});
    });
    conn.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
};
