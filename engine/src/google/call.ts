// `google_tool`: one call of an agent's `fleetd mcp-relay --server google` (fleetd/hub/google/tools lists what it may
// be). The agent names a connection of its bot's, a tool and its arguments: which account it runs on is found here on
// every call, from the session that made it, as that session's servers are. Its machine adds the address the session
// was told that connection is (`account`). So a connection turned off, taken from the bot, disconnected or signed in to
// another account is out of reach at the next call, and no id or key of Composio's is ever sent to a machine.
//
// A send, a share or a removal runs unasked only for a bot in YOLO. For any other it takes the grant left when its
// prompt was allowed (./store.ts), checked here on every call. What no mode lets go out, a password or a key in a
// mail, is refused here too.
import { ComposioError, composioUser } from "fleetd/hub/google/composio";
import { MAIL_NEVER_SENDS } from "fleetd/hub/automations/mail";
import { googleAbout, googleAction, googleAsks, googleCall, grantKey } from "fleetd/hub/google/tools";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { floor } from "fleetd/hub/project_lead/review";
import { ToolError } from "fleetd/shared/errors";
import type { McpServer, ProjectRef, ToolAbout } from "fleetd/contracts";
import type { Service, Tx } from "../area.ts";
import { fromMail } from "../leads/requester.ts";
import { failure } from "../log.ts";
import { forBot, get, serversFor, signedIn } from "../mcp_servers/store.ts";
import { ownGoogle } from "../plugs/own.ts";
import { composio, countGoogleCall, googleOpen } from "../plugs/sign_in.ts";
import { approvalsOf } from "../projects/project_lead.ts";
import { isGoogle, SCOPE } from "./server.ts";
import { paused, signedOut } from "./sign_out.ts";
import { askedOf, grant, keepSession, type Live, live, promptPrefix, useGrant } from "./store.ts";

export type Answer = { content: { type: "text"; text: string }[]; isError?: true };
const TICK = "Nothing was read, sent or changed. A person connects Google again in Connections and ticks every box on Google's page.";
const refused = (text: string): Answer => ({ content: [{ type: "text", text }], isError: true });

/** Whether a call waits to be allowed: a send, a share or a removal. */
const asks = (tool: string, args: Record<string, unknown>): boolean => {
  const action = googleAction(tool, args);
  return action !== undefined && googleAsks(action);
};

/** Whether the session's kind of agent gets the server ("Agents get it too"). */
const hasRole = (server: McpServer, agent: LeadCaller["agent"], kind: string | undefined): boolean =>
  agent.kind === "lead" ? server.roles.lead : agent.kind === "task" && (kind === "write" ? server.roles.writers : server.roles.reviewers);

/** The Google connection `name` as the bot has it: undefined for one disconnected, turned off or not given to it, or a
 * server of its own by that name. Held until its account is read: what is checked on it is then true of the account the
 * call runs on, and no sign-in puts another there in between. */
async function connectionOf(tx: Tx, project: ProjectRef, name: string): Promise<McpServer | undefined> {
  const named = (await serversFor(tx, project)).find((s) => s.name === name);
  const server = named && isGoogle(named) ? await get(tx, SCOPE, named.name, true) : undefined;
  return server?.enabled && forBot(server, project) ? server : undefined;
}

async function kindOf(tx: Tx, agent: LeadCaller["agent"]): Promise<string | undefined> {
  if (agent.kind !== "task") return undefined;
  const [row] = await tx<{ kind: string | null }[]>`select data->>'kind' as kind from tasks where n = ${Number(agent.taskId.slice(1))}`;
  return row?.kind ?? undefined;
}

export async function googleTool(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Answer> {
  const { threadId, agent, projectRef } = caller;
  if (threadId === undefined || (agent.kind !== "lead" && agent.kind !== "task")) {
    throw new ToolError("forbidden", "google_tool is an agent's call, and this one comes from no agent's session.");
  }
  const name = String(call.tool);
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  // Off the list, or with arguments its tool can't take: said before it uses a grant or a call of the month.
  const fits = googleCall(name, args);
  if (!fits.ok) return refused(fits.message);
  const at = { machineId: caller.via ?? projectRef.machineId, sessionId: threadId };
  const open = await googleOpen(service, team);
  const found = await service.db.transaction(team, async (tx): Promise<Live | Answer> => {
    const server = await connectionOf(tx, projectRef, String(call.server));
    if (!server || !hasRole(server, agent, await kindOf(tx, agent))) {
      return refused("This bot has no Google connection for you: it was disconnected, turned off or not given to it, in Connections.");
    }
    const account = await live(tx, server.name);
    if (!signedIn(server) || !account) {
      // An import brings the server and not its account.
      if (signedIn(server)) await signedOut(tx, service, server.name, "its sign-in ended");
      return refused("Google is signed out: a person connects it again in Connections.");
    }
    // An agent told one address never acts as another, signed in there since it started. A machine's older node says none.
    const told = call.account;
    if (told !== undefined && String(told).toLowerCase() !== server.oauth?.account?.toLowerCase()) {
      return refused(`This connection is now ${server.oauth?.account}, no longer ${String(told)}, so nothing was done. Tell the person if you still need ${String(told)}.`);
    }
    if (!open) return refused(ownGoogle()?.off.call ?? "Google is off for this workspace right now.");
    if (server.oauth?.missing?.includes(fits.app)) return refused(`${fits.app} wasn't allowed when this Google account signed in. ${TICK}`);
    if (asks(name, args) && (await fromMail(tx, caller))) return refused(MAIL_NEVER_SENDS);
    const never = asks(name, args) ? floor({ ...args, tool: `${promptPrefix(server.name)}${name}` }) : undefined;
    if (never !== undefined) return refused(never);
    if (asks(name, args) && (await approvalsOf(tx, projectRef)).mode !== "yolo" && !(await useGrant(tx, at, account.accountId, grantKey(name, args), service.clock.now()))) {
      return refused(
        agent.kind === "lead"
          ? "This wasn't approved, so nothing was sent or changed. Call the tool itself, with exactly these arguments, and wait for the answer to its approval."
          : "This bot's agents can't send, share or remove without a person's approval, so nothing was sent or changed. Say in your result what should be sent: the bot's lead can ask for it.",
      );
    }
    return account;
  });
  if ("content" in found) return found;
  const left = await countGoogleCall(service, team);
  if (left === undefined) return refused("Google is paused for this workspace until the 1st (UTC): it used all its Google calls for this month. Nothing was read, sent or changed. Tell the person.");
  if (left === 0) await service.db.transaction(team, (tx) => paused(tx, service));
  try {
    const { personId, ...account } = found;
    const done = await composio(service).execute({ ...account, userId: composioUser(team, personId), tool: name, arguments: args });
    if (done.session !== found.session) await service.db.transaction(team, (tx) => keepSession(tx, found.accountId, done.session));
    return { content: [{ type: "text", text: done.text }] };
  } catch (error) {
    if (!(error instanceof ComposioError)) throw error;
    switch (error.kind) {
      case "expired":
        await service.db.transaction(team, async (tx) => {
          // Another account connected meanwhile stays as it is.
          if ((await live(tx, String(call.server)))?.accountId === found.accountId) await signedOut(tx, service, String(call.server), "Google ended the sign-in");
        });
        return refused("Google is signed out: a person connects it again in Connections.");
      case "rate":
        return refused("Google is taking too many calls right now. Wait a minute, then call again.");
      case "scope":
        return refused(`${error.message} ${TICK}`);
      case "refused":
      case "gone":
        return refused(error.message);
      case "failed":
        // No answer isn't a no: a send tried again could go out twice.
        return refused(googleAction(name, args) === "read" ? error.message : "Google didn't answer in time, so this may or may not have been done. Look in Google before you try it again.");
      default:
        console.error(`google: Composio refused a call (${error.kind}): see README.md, "Google connection"`);
        if (ownGoogle()) return refused(error.message);
        return refused("Google calls are paused on fleetd's side right now, not because of this workspace. Try again later, and tell the person if it stays so.");
    }
  }
}

/** A prompt's tool as its connection and the tool's own name. A connection's name has no `__` (./server.ts `nameForNew`). */
const toolOf = (toolName: string): string[] => /^mcp__(.+?)__(.+)$/.exec(toolName) ?? [];

/**
 * What the card of a lead's waiting prompt says of a thing its input names by an id alone (the mail a reply answers, a
 * changed event, a shared file), asked of Google for the person to read: nothing is sent or changed, and the call stays
 * as it was asked. It runs on the account the prompt asked to use, that of the connection its tool names, while the bot
 * has it. Undefined for a call that names all it does itself, which asks Google nothing, and whenever Google doesn't
 * say: the card then says it couldn't be looked up, and the call itself, once allowed, says what is wrong. The approval
 * step waits 2 seconds at most (fleetd's `LOOK_UP_MS`).
 */
export async function aboutCall(service: Service, team: string, project: ProjectRef, sessionId: string, prompt: { requestId: string; toolName: string; input?: unknown }): Promise<ToolAbout | undefined> {
  const [, name, tool] = toolOf(prompt.toolName);
  const args = (prompt.input ?? {}) as Record<string, unknown>;
  const fits = tool === undefined ? undefined : googleCall(tool, args);
  if (name === undefined || tool === undefined || !fits?.ok || googleAbout(tool, args) === undefined || !(service.config.composio || ownGoogle())) return undefined;
  try {
    const account = await service.db.transaction(team, async (tx) => {
      const server = await connectionOf(tx, project, name);
      if (!server?.roles.lead || !signedIn(server) || server.oauth?.missing?.includes(fits.app)) return undefined;
      const asked = await askedOf(tx, name, sessionId, { ...prompt, input: args });
      const now = await live(tx, name);
      return now?.accountId === asked ? now : undefined;
    });
    // The month's last call is left for the bot's own.
    if (!account || (await countGoogleCall(service, team, 1)) === undefined) return undefined;
    const { personId, ...at } = account;
    const { about, session } = await composio(service).about({ ...at, userId: composioUser(team, personId), tool, arguments: args });
    if (session !== undefined && session !== at.session) await service.db.transaction(team, (tx) => keepSession(tx, at.accountId, session));
    return about;
  } catch (error) {
    // Google's own words can name what was asked for: only the kind is logged.
    console.warn(`google: what a card names wasn't looked up (${error instanceof ComposioError ? error.kind : failure(error)})`);
    return undefined;
  }
}

/** A tool prompt of a session was allowed (by a rule, the checker or a person): one of the Google tools that waits for
 * that gets its grant, before the session hears of it. The grant is on the account it asked to use, that of the
 * connection its tool names, so neither another one nor one connected there since sends anything on its word. */
export async function promptAllowed(tx: Tx, service: Service, at: { machineId: string; sessionId: string }, prompt: { requestId: string; toolName: string; input?: unknown }): Promise<void> {
  const [, server, name] = toolOf(prompt.toolName);
  const args = (prompt.input ?? {}) as Record<string, unknown>;
  if (server === undefined || name === undefined || !asks(name, args)) return;
  const accountId = await askedOf(tx, server, at.sessionId, { requestId: prompt.requestId, toolName: prompt.toolName, input: args });
  if (accountId !== undefined) await grant(tx, at, accountId, grantKey(name, args), service.clock.now());
}

export const LEAD_CALLS = { google_tool: googleTool } as const;
