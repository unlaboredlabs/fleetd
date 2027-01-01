// What a bot's agents leave to its lead. A bot whose "Ask me before it acts" is Every send or When unsure asks its person
// before anything is sent, shared, deleted or spent through a connection added under Custom MCP, and only its lead can
// ask: an approval card is a lead's. Its writers and reviewers get those connections too, and run with full access, so
// nothing they call ever asks. For them such a call is refused at once, where it is made, with one line that says to
// hand it to the lead; every other call, to the same connection or anything else, runs as it did.
//
// Which calls: the lead's own rule (hub/integrations/policy.ts `customAsks`), including treg. Which connections:
// the ones the hub named in the session's servers (`McpSessionConfig.asking`), read at each start of the agent, so a
// change of the setting reaches an agent at its next start.
//
// Where it is refused: a Claude agent by a PreToolUse hook (`hook`) whose matcher is the connection and the words a
// held name must hold, so a call of any other name starts no process; an agent on any other program by fleetd's
// own gateway, which all its calls to the bot's connections go through (cli/mcp_gateway.ts `call`).
import { CUSTOM_ASK_WORDS, customAsks, isTreg } from "../hub/integrations/policy.ts";
import type { ToolAction } from "../shared/contracts.ts";
import type { McpAgentRole, McpSessionConfig } from "../shared/sessions.ts";

/** The connections an agent leaves the sends of to its lead, and which kind of agent it is, for the line it reads. */
export type LeadOnly = { role: "writer" | "reviewer"; servers: string[]; treg?: string[] };

/** The subcommand a Claude agent's hook runs. */
export const HOOK_COMMAND = "lead-only-hook";

/** What an agent of `role` leaves to its lead among the servers its session was given: those of its role the hub
 * named as asking. None for a lead, a plain thread, or a bot on Never (the hub names none). */
export function leadOnly(role: McpAgentRole | undefined, config: McpSessionConfig | undefined): LeadOnly | undefined {
  if ((role !== "writer" && role !== "reviewer") || !config?.asking?.length) return undefined;
  const asking = new Set(config.asking);
  const servers = (config.servers ?? []).filter((s) => asking.has(s.name) && (role === "writer" ? s.roles.writers : s.roles.reviewers));
  if (!servers.length) return undefined;
  const treg = servers.filter(isTreg).map((s) => s.name);
  return { role, servers: servers.map((s) => s.name), ...(treg.length ? { treg } : {}) };
}

/** `value` as a LeadOnly, or undefined for anything else: what the gateway reads from its variable. */
export function parsed(value: unknown): LeadOnly | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { role, servers, treg } = value as { role?: unknown; servers?: unknown; treg?: unknown };
  if ((role !== "writer" && role !== "reviewer") || !Array.isArray(servers) || servers.length === 0 || !servers.every((s) => typeof s === "string")) return undefined;
  if (treg !== undefined && (!Array.isArray(treg) || !treg.every((s) => servers.includes(s)))) return undefined;
  return { role, servers, ...(treg?.length ? { treg } : {}) };
}

const NOT: Partial<Record<ToolAction, string>> = { send: "Not sent", share: "Not shared", delete: "Not deleted", spend: "Not paid" };

/**
 * The one line an agent reads in place of the call's answer, or undefined for a call that runs: any tool of another
 * server, and every tool of a held one whose verb doesn't send, share, delete or spend.
 */
export function refusal(held: LeadOnly, server: string, tool: string, input: unknown): string | undefined {
  if (!held.servers.includes(server)) return undefined;
  const act = customAsks(tool, input, held.treg?.includes(server));
  const not = act === undefined ? undefined : NOT[act];
  if (not === undefined) return undefined;
  const why = `${not}: this bot asks its person before anything is sent, shared, deleted or spent through a connection, and only its lead can ask.`;
  const call = `${tool} on ${server} with these arguments`;
  return held.role === "reviewer"
    ? `${why} A review needs no such call: go on without it, and if the lead should make it, name the exact call in your report: ${call}.`
    : `${why} Don't try another way. Hand it to your lead: put the exact call in your result, or tell the lead now with ask_lead: ${call}.`;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const anyCase = (word: string) => [...word].map((c) => `[${c}${c.toUpperCase()}]`).join("");

/**
 * The hook's matcher, a regular expression over claude's tool name: a tool of a held server whose name holds one of
 * the words no held call is without (CUSTOM_ASK_WORDS; `Message` and `MESSAGE` are the word too, and a name with a
 * letter outside ASCII is read by the hook itself). The words are a first sieve, not the rule: `message_history`
 * passes it and the hook lets it run.
 */
export function matcher(servers: string[]): string {
  const words = CUSTOM_ASK_WORDS.filter((w) => !CUSTOM_ASK_WORDS.some((o) => o !== w && w.includes(o)));
  return `^mcp__(?:${servers.map(escaped).join("|")})__[\\s\\S]*(?:${words.map(anyCase).join("|")}|[^\\x00-\\x7F])`;
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** The PreToolUse entry of a Claude agent's settings: `fleetd lead-only-hook` for the calls `matcher` lets through. A
 * hook that can't run (exit 2) refuses the call, with why on it, rather than letting a send go unasked; so does one
 * that stalls past its time or fails any other way (`onFailure`, claude 2.1.295 and later: without it claude makes
 * the call when a PreToolUse hook times out). */
export function hook(fleetd: string[], held: LeadOnly): { matcher: string; hooks: { type: "command"; command: string; timeout: number; onFailure: "block" }[] } {
  // A colon cannot occur in a server name. Keep the tag on the way to the hook, which has no server URLs.
  const names = held.servers.map((s) => held.treg?.includes(s) ? `treg:${s}` : s);
  const command = `${[...fleetd, HOOK_COMMAND, held.role, ...names].map(quote).join(" ")} || exit 2`;
  // treg's calls need no send or spend verb. Let the hook judge all its tools.
  const match = (held.treg?.length ? `^mcp__(?:${held.treg.map(escaped).join("|")})__|` : "") + matcher(held.servers);
  return { matcher: match, hooks: [{ type: "command", command, timeout: 30, onFailure: "block" }] };
}

/** The hook's answer to a PreToolUse event (`event`, as claude sends it): a refusal with its line, or undefined for a
 * call that runs. Thrown: the event can't be read. */
export function hookAnswer(event: string, held: LeadOnly): string | undefined {
  const { tool_name: name, tool_input: input } = JSON.parse(event) as { tool_name?: unknown; tool_input?: unknown };
  if (typeof name !== "string") throw new Error("the event names no tool");
  // The longest held server the name starts with: a server's own name may hold `__`.
  const server = [...held.servers].sort((a, b) => b.length - a.length).find((s) => name.startsWith(`mcp__${s}__`));
  if (server === undefined) return undefined;
  const why = refusal(held, server, name.slice(server.length + 7), input);
  if (why === undefined) return undefined;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } });
}
