// `google_connect` and `google_key_set`, the app's calls; and `google_tool`, the node's call for an agent's relay that
// runs one of the fixed Google tools. The bot is the session's (never named by the agent), and every call looks the
// connection up again, so one disconnected, turned off or taken from the bot stops at once. What sends, shares or
// deletes runs only in YOLO mode, or once for an approval of exactly that call.
import type { ProjectRef, ToolAbout } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Registry } from "../api/registry.ts";
import { approvals } from "../approvals/index.ts";
import { leadCalls } from "../lead_calls/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { MAIL_NEVER_SENDS } from "../automations/mail.ts";
import { provided, verdict } from "../integrations/policy.ts";
import { hubBoxKey } from "../mcp_oauth/index.ts";
import { appReturn, returnAddress } from "../mcp_oauth/tools.ts";
import { forBot, mcpServers } from "../mcp_servers/index.ts";
import { mailWork } from "../leads/inputs.ts";
import { administrator } from "../people/tools.ts";
import { TaskRecords } from "../tasks/records.ts";
import { openSealed } from "../../shared/sealed_box.ts";
import { aboutGoogle, accountOf, ASK_SIGN_IN, ASK_TICK, connect, ENDED, type Ran, runGoogle, setKey } from "./index.ts";
import { googleAction, googleAsks, googleCall, grantKey } from "./tools.ts";

export function register(tools: Registry): void {
  tools.add("google_connect", async (hub, caller, input) => ({
    ...(await connect(hub, caller, await returnAddress(hub, caller, input.hubUrl), appReturn(input.returnTo), input)),
    next: "Open url in the person's browser. Once they come back, the team's server named by server shows connected (event mcp.oauth); an account that was connected already is signed in again on its own server instead.",
  }));
  tools.add("google_key_set", async (hub, caller, input) => {
    if (administrator(hub, caller) === undefined) {
      throw new ToolError("forbidden", "Only an owner's or admin's device sets the workspace's Composio key.", "Ask an owner or admin of the workspace.");
    }
    await setKey(hub, keyIn(hub, input.sealed), input.authConfigId?.trim() || undefined);
    return { ok: true as const };
  });
}

function keyIn(hub: Hub, sealed: string): string {
  let key: unknown;
  try {
    const plain = openSealed(hubBoxKey(hub), new Uint8Array(Buffer.from(sealed, "base64")));
    key = plain ? (JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)) as { key?: unknown }).key : undefined;
  } catch {
    key = undefined;
  }
  if (typeof key !== "string") throw new ToolError("invalid", "The key wasn't sealed to this workspace.", "Paste it again.");
  const text = key.trim();
  if (!/^[\x21-\x7e]{8,300}$/.test(text)) throw new ToolError("invalid", "That isn't a Composio key.", "Copy the whole key and paste it again.");
  return text;
}

/** How long an approval of one call stands: the session makes it as soon as it hears. */
const GRANT_MS = 10 * 60_000;
/** `accountId`: the connection it was approved for. Any other, even one of the same Google account, asks again. */
type Grant = { threadId: string; key: string; accountId: string; at: number };
const grants = (hub: Hub) => hub.area<Grant[]>("google_grants", () => []);

/** What the card of an asking call says of a thing it names by an id alone, asked of Google, as the account its server is
 * signed in to, for the person to read. */
export async function aboutCall(hub: Hub, project: ProjectRef, toolName: string, input: unknown): Promise<ToolAbout | undefined> {
  const server = provided(toolName, mcpServers(hub).serversFor(project));
  if (!server?.enabled || server.oauth?.status !== "connected") return undefined;
  return aboutGoogle(hub, server.name, toolName.slice(`mcp__${server.name}__`.length), input);
}

/** The approval step let `threadId` of `project` run `toolName` with `input`: a Google call that asks may run once, as
 * the account its server is signed in to. One asked for at `askedAt`, before that account had signed in, was for the
 * one before it and gets nothing. */
export function allowedOnce(hub: Hub, project: ProjectRef, threadId: string, toolName: string, input: unknown, askedAt: string): void {
  const server = provided(toolName, mcpServers(hub).serversFor(project));
  if (server === undefined) return;
  const tool = toolName.slice(`mcp__${server.name}__`.length);
  const action = googleAction(tool, input);
  if (action === undefined || !googleAsks(action)) return;
  const accountId = accountOf(hub, server.name)?.accountId;
  const signedInAt = server.oauth?.signedInAt;
  if (accountId === undefined || signedInAt === undefined || Date.parse(askedAt) <= Date.parse(signedInAt)) return;
  const now = hub.clock.now();
  const held = grants(hub);
  held.splice(0, held.length, ...held.filter((g) => now - g.at < GRANT_MS), { threadId, key: grantKey(tool, input), accountId, at: now });
}

function takeGrant(hub: Hub, name: string, threadId: string, key: string): boolean {
  const held = grants(hub);
  const accountId = accountOf(hub, name)?.accountId;
  const i = held.findIndex((g) => g.threadId === threadId && g.key === key && g.accountId === accountId && hub.clock.now() - g.at < GRANT_MS);
  if (i < 0) return false;
  held.splice(i, 1);
  return true;
}

async function run(hub: Hub, caller: LeadCaller, name: string, tool: string, args: unknown, as: string | undefined): Promise<Ran> {
  const no = (text: string): Ran => ({ text, isError: true });
  const { threadId, agent } = caller;
  if (threadId === undefined || (agent.kind !== "lead" && agent.kind !== "task")) {
    throw new ToolError("forbidden", "google_tool is a call of a bot's own agents, and this one comes from none.");
  }
  const server = mcpServers(hub)
    .serversFor(caller.projectRef)
    .find((s) => s.name === name);
  // Its own role, as its session was given it (tasks/ports.ts): a writer, or anyone who only reads.
  const its = agent.kind === "lead" ? "lead" : TaskRecords.get(hub.db.conn, agent.taskId)?.task.kind === "write" ? "writers" : "reviewers";
  const role = server?.roles[its];
  if (!server?.provider || !server.enabled || !role || !forBot(server, caller.projectRef)) {
    return no("Google isn't connected for you. Carry on without it and say so in your result.");
  }
  if (server.oauth?.status !== "connected") return no(`${server.oauth?.problem ?? ENDED} ${ASK_SIGN_IN}`);
  // The address its session was told this connection is: signed in to another since, it isn't the account it chose.
  const { account } = server.oauth;
  if (as !== undefined && as.toLowerCase() !== account?.toLowerCase()) {
    return no(`This connection is now ${account ?? "another Google account"}, no longer ${as}, so nothing was done. Tell the person if you still need ${as}.`);
  }
  const made = googleCall(tool, args);
  if (!made.ok) return no(made.message);
  if (server.oauth.missing?.includes(made.app)) return no(`${made.app} wasn't allowed when ${account ?? "this Google account"} signed in. ${ASK_TICK}`);
  // The same word the approval step has on a prompt, for the agents that have no prompts as well.
  const toolName = `mcp__${name}__${tool}`;
  const said = verdict(toolName, args, [server]);
  if (said === undefined || "block" in said) return no(said?.block ?? "Blocked by fleetd.");
  if ("ask" in said) {
    if (mailWork(hub, caller.projectRef, agent, threadId)) return no(MAIL_NEVER_SENDS);
    const { hooks } = approvals(hub).deps;
    const floor = hooks.floor({ ...(args as Record<string, unknown>), tool: toolName });
    if (floor !== undefined) return no(floor);
    const yolo = (await hooks.approvalSettings(caller.projectRef))?.mode === "yolo";
    if (!yolo && agent.kind !== "lead") {
      return no("This needs an approval, and only your lead can ask for one. Ask your lead to do it (ask_lead), with exactly what to send.");
    }
    if (!yolo && !takeGrant(hub, name, threadId, grantKey(tool, args))) return no("This needs an approval first, and this call has none. Make the call again as it should go out, so it can be approved.");
  }
  return runGoogle(hub, name, tool, args);
}

export function registerLeadCalls(hub: Hub): void {
  leadCalls(hub).register("google_tool", async (caller, call) => {
    const { text, isError } = await run(hub, caller, String(call.server), String(call.tool), call.arguments ?? {}, typeof call.account === "string" ? call.account : undefined);
    return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
  });
}
