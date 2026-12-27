// The contract check joins a factory lab node to a throwaway team and calls its CLI, MCP and /app.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { callToolWith, fleetdCommand } from "../lab/harness.ts";
import { type Factory, withFactory } from "../lab/factory/kit.ts";
import type { Target } from "./target.ts";

export interface Fleet {
  readonly f: Factory;
  readonly humanKey: string;
  /** MCP as an admin (cap_set and the other hub-wide settings). */
  readonly admin: ReturnType<typeof callToolWith>;
  /** The tools MCP lists to that admin. */
  readonly toolNames: () => Promise<Array<string>>;
  /** `fleetd <args>` against this fleet's hub, as its machine's user. */
  readonly cli: (...args: Array<string>) => string;
}

export async function withFleet(dir: string, target: Target, body: (fleet: Fleet) => Promise<void>) {
  const team = await target.team(dir);
  await withFactory(dir, async (f) => {
    const env = { HOME: path.join(dir, "hub-user"), PATH: process.env.PATH ?? "", LANG: "C.UTF-8", USER: process.env.USER ?? "lab", FLEETD_HOME: dir };
    const cli = (...args: Array<string>) => execFileSync(...fleetdCommand(args), { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const humanKey = await team.key({ name: "contract", role: "admin", human: true });
    const client = new Client({ name: "fleetd-compare", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${f.hubUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${humanKey}` } } }) as Transport);
    try {
      const toolNames = async () => (await client.listTools()).tools.map((t) => t.name).sort();
      const fleet: Fleet = {
        f,
        humanKey,
        admin: callToolWith(() => client),
        toolNames,
        cli,
      };
      await body(fleet);
    } finally {
      await client.close().catch(() => undefined);
    }
  }, { hub: team });
}
