// One tool call, whoever makes it (`/mcp`, and the apps' channel through `Service.call`): the hub's decoding and
// role check, then the area's handler. A call is one transaction as the caller's team: what it writes and the
// events that tell of it commit together, or not at all when it refuses. A tool declared `outside` holds none.
//
// It runs as its caller (src/viewer.ts), and a bot it names is looked up first, for all tools alike: one that isn't
// there for this caller, missing or limited to others, is the same "No bot X on Y.", before the tool or anything that
// watches it runs, so nothing is written that names it.
import { invalidInput } from "fleetd/hub/mcp/rpc";
import { internalError, ToolError } from "fleetd/shared/errors";
import { DecodeError, decodeInput, TOOL_LIST, TOOLS as roles, type ToolName } from "fleetd/tools";
import type { ProjectRef } from "fleetd/contracts";
import { amendmentContract, REVIEW_AMEND } from "./train/planned.ts";
import { forTool } from "./db.ts";
import { type Ask, byKey, type Caller, isHuman, type Observed, type Refusal, requireRole, type Service, type Tx, unknownProject, viewing } from "./area.ts";
import { ANSWERS_ITSELF, botsNamed } from "./named.ts";
import { askedBy, labelOf } from "./sees.ts";
import { botKey, viewerText } from "./viewer.ts";
import { words } from "./plugs.ts";
import { SUPPORT_EMAIL } from "fleetd/apps/billing";

const TOOLS = new Map(TOOL_LIST.map(({ name, scope }) => [name as string, { name, scope }]));
if (amendmentContract) {
  const name = REVIEW_AMEND as ToolName;
  TOOLS.set(name, { name, scope: roles[name].scope });
}

/**
 * Tools a release took out, by name prefix, with what an older app that still calls one is told (the hub's registry
 * REMOVED): `not_found`, which those apps read as a hub without it.
 */
const REMOVED: [prefix: string, gone: string][] = [
  ["telegram_", "Telegram was removed from fleetd."],
  ["revyl_", "Revyl was removed from fleetd."],
];

/**
 * Whether the areas let the frame serve `team` what it asks (`Area.admit`): the first refusal, or undefined. An admit
 * that throws is logged and admits.
 */
export function refusal(service: Service, team: string, ask: Ask): Refusal | undefined {
  for (const admit of service.registry.admits) {
    try {
      const refused = admit(service, team, ask);
      if (refused) return refused;
    } catch (error) {
      console.error(`admit failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return undefined;
}

/**
 * What a limit's trigger raises: a team's row that would go over one of its
 * limits. Whoever wrote it, through a tool or a route, the frame answers the same.
 */
const LIMIT_SQLSTATE = "FL001";
export const LIMIT_FIX = `Remove one first, or write to ${SUPPORT_EMAIL} for a higher limit.`;
/** A workspace full of people: how many it holds, and who to write to for more. */
export const peopleFix = (most: number) => `Workspaces hold up to ${most} people. Remove someone first, or write to ${SUPPORT_EMAIL} to have more.`;

/** A limit's error as the refusal the frame answers, or undefined for any other error. */
export function limitRefusal(error: unknown): Refusal | undefined {
  if (!(error instanceof Error) || (error as { errno?: unknown }).errno !== LIMIT_SQLSTATE) return undefined;
  // The trigger names the limit by its table, and the team as its migrations wrote it: people call projects bots, and
  // the team a workspace.
  const message = error.message.replace("limit of projects (", "limit of bots (").replace(/^This team has /, "This workspace has ");
  const people = /limit of people \((\d+)\)/.exec(message);
  return { status: 403, code: "failed", message, fix: people ? peopleFix(Number(people[1])) : LIMIT_FIX };
}

/**
 * A refusal, and an answer, as they leave for the caller: what fleetd says in them (a refusal, a `next` line, a
 * nudge's reason, a chat line not a person's) goes in the words a team may read, whatever line of a node's or of another
 * service's it carries (./plugs.ts `words`). A team's own content in an
 * answer (a skill's text, a memory, a vault label) goes as it is. A person reads them, or an agent that tells one.
 */
const said = (error: ToolError): ToolError => {
  const json = error.toJSON();
  const { line } = words();
  return new ToolError(json.code, line(json.message), json.fix === undefined ? undefined : line(json.fix), json.reason);
};
const answered = (value: unknown): unknown => words().answer(value);

/** A refusal as HTTP: its status, the hub's error JSON as the body, and when to try again on a 429. */
export function refusedResponse(refused: Refusal): Response {
  const headers: Record<string, string> = refused.retryAfterSeconds === undefined ? {} : { "retry-after": String(refused.retryAfterSeconds) };
  return Response.json(said(new ToolError(refused.code, refused.message, refused.fix, refused.reason)).toJSON(), { status: refused.status, headers });
}

/**
 * Tells the observers of a refused call, in a transaction of its own: the call's rolled back with the refusal. A
 * refusal before their plans (the key's role) plans them now. Never fails the refusal it tells of.
 */
async function refusedTold(service: Service, team: string, made: (Observed | undefined)[] | undefined, plan: (tx: Tx) => Promise<(Observed | undefined)[]>): Promise<void> {
  try {
    await service.db.transaction(team, async (tx) => {
      for (const p of made ?? (await plan(tx))) await p?.refused(tx);
    });
  } catch (error) {
    console.error(`a refusal's observers failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type CallOptions = {
  /** Verifies the caller's key inside the call's own transaction. */
  verify?: (tx: Tx) => Promise<Caller>;
  /** Called with the refreshed caller once `verify` succeeds. */
  onCaller?: (caller: Caller) => void;
};

class KeyRefused extends Error {
  constructor(readonly refusal: ToolError) {
    super(refusal.message);
  }
}

const samePermissions = (a: Caller, b: Caller): boolean =>
  a.keyId === b.keyId &&
  a.kind === b.kind &&
  a.person?.personId === b.person?.personId &&
  JSON.stringify(a.grants) === JSON.stringify(b.grants);

/**
 * Read-path tools whose handlers are safe to pipeline alongside `verify` in one round trip under a savepoint.
 * `tool.scope === "read"` alone is NOT sufficient because mutating tools like `pair_code_create`, `chat_pins_set`,
 * `sidebar_order_set`, and `person_leave` also carry `scope: "read"` (minimum role = read).
 */
const PIPELINED_READ_TOOLS = new Set([
  "fleetd_status",
  "status_get",
  "hub_info",
  "project_get",
  "people_list",
  "tasks_list",
  "task_get",
  "names_get",
  "sidebar_order_get",
  "chat_pins_get",
  "chat_reads_get",
  "chat_sections_get",
  "chat_history",
  "chat_message_pins",
  "chat_mentions",
  "inbox_list",
  "events_list",
  "workstream_list",
  "requests_list",
  "decisions_list",
  "decisions_search",
  "changes_list",
  "agents_list",
  "artifacts_list",
  "mcp_servers_get",
  "agent_messages",
  // Settings & workspace reads
  "audit_list",
  "ai_picks_get",
  "ai_setups_get",
  "ai_chip_catalog",
  "ai_presets_get",
  "ai_models_get",
  "ai_connections_get",
  "ai_connection_models_get",
  "tool_options_get",
  "claude_accounts_get",
  "model_accounts_get",
  "openai_status",
  "xai_status",
  "onepassword_get",
  "github_app_get",
  "machine_roles",
  "sandbox_get",
  "tailnet_get",
  "memory_get",
  "prompt_get",
  "session_prompt_get",
  "vault_status",
  "vault_list",
  "vault_get",
  "vault_audit",
  "project_repo_list",
  "project_sites",
  "project_purchases",
  "project_approvals",
  "project_avatar_get",
  "person_avatar_get",
  "replay_answer_get",
  // Bot, chat & analytics reads
  "project_asks",
  "checklist_get",
  "browser_sessions",
  "screens_count",
  "push_devices_list",
  "share_links_list",
  "wake_list",
  "time_spans",
  "time_breakdown",
  "time_insights",
]);

/** Whether calling the tool again right after changes nothing and asks nobody but the database (and the board's hosts): what a kept connection is warmed with. */
export const readsAgain = (name: string): boolean => name === "orders_board" || PIPELINED_READ_TOOLS.has(name);

const isTxAborted = (error: unknown): boolean => (error as { errno?: unknown } | null)?.errno === "25P02";

/** The bot a call names isn't there for its caller: `ToolError` is what they are told, and nobody else is. */
class NoSuchBot extends Error {
  constructor(readonly refusal: ToolError) {
    super(refusal.message);
  }
}

/** The key a call came with is another person's by now (a socket signed in anew while it waited): it starts over as them. */
class AnotherViewer extends Error {
  constructor(readonly caller: Caller) {
    super("the call's key belongs to somebody else");
  }
}

/** The database's refusal to write a row of a bot the viewer doesn't see. */
const hiddenWrite = (error: unknown): boolean => (error as { errno?: unknown } | null)?.errno === "42501" && error instanceof Error && error.message.includes("row-level security");

/**
 * The tool's answer or its refusal; undefined for a tool that isn't served. Its transactions that hold their
 * connection long name the tool in the log (src/db.ts `forTool`).
 */
export function callTool(
  service: Service,
  team: string,
  caller: Caller,
  name: string,
  input: unknown,
  options?: CallOptions,
): Promise<{ value: unknown; isError: boolean; unauthorized?: true } | undefined> {
  const as = (who: Caller) => viewing(askedBy(who, service.registry.tools.get(name)), () => called(service, team, who, name, input, options));
  return forTool(name, () => as(caller).catch((error: unknown) => (error instanceof AnotherViewer ? as(error.caller) : Promise.reject(error))));
}

async function called(
  service: Service,
  team: string,
  initialCaller: Caller,
  name: string,
  input: unknown,
  options?: CallOptions,
): Promise<{ value: unknown; isError: boolean; unauthorized?: true } | undefined> {
  const tool = TOOLS.get(name);
  const registered = tool && service.registry.tools.get(name);
  const refused = (error: ToolError, unauthorized?: true) => ({ value: said(error).toJSON(), isError: true, ...(unauthorized ? { unauthorized } : {}) });
  if (!tool) {
    const removed = REMOVED.find(([prefix]) => name.startsWith(prefix));
    return removed ? refused(new ToolError("not_found", removed[1], "Update the fleetd app: newer ones no longer offer it.")) : undefined;
  }
  if (!registered) return undefined;
  let decoded: unknown;
  try {
    decoded = decodeInput(name, input ?? {});
    if (name === "review_choose" && input && typeof input === "object" && "revision" in input) decoded = { ...(decoded as object), revision: input.revision };
    // Preserve this optional field until the shared steer_send decoder knows it. The handler
    // validates it under the task lock and still requires the human's own authority.
    if (name === "steer_send" && input && typeof input === "object" && "answerTo" in input) decoded = { ...(decoded as object), answerTo: input.answerTo };
  } catch (error) {
    if (!(error instanceof DecodeError)) throw error;
    return refused(invalidInput(name, error.message, "Check the arguments against the tool's input schema."));
  }
  const { db, clock, registry } = service;
  let caller = initialCaller;
  const makeCall = () => ({ team, caller, clock, service });
  const guard = async (tx: Tx) => {
    for (const check of registry.guards) await check({ ...makeCall(), tx }, tool.name, decoded);
  };
  // The observers' plans, made before the call (what it acts on may be gone after it), told how it ended.
  const watching = registry.observers.get(tool.name) ?? [];
  let plans: (Observed | undefined)[] | undefined;
  const plan = async (tx: Tx) => {
    const made: (Observed | undefined)[] = [];
    for (const o of watching) made.push(await o.plan({ ...makeCall(), tx }, tool.name, decoded));
    plans = made;
    return made;
  };
  // Nothing the transaction read or wrote as one viewer is used for another: it is undone, and the call starts over.
  const verifyInTx = async (tx: Tx): Promise<Caller> => {
    try {
      const fresh = await (options!.verify as (tx: Tx) => Promise<Caller>)(tx);
      if (viewerText(byKey(fresh)) !== viewerText(byKey(caller))) throw new AnotherViewer(fresh);
      return fresh;
    } catch (error) {
      if (error instanceof ToolError) throw new KeyRefused(error);
      throw error;
    }
  };
  // The bots the call names, and whether each is there for the caller: they see as themselves here, though the tool may
  // be the whole workspace's work and see every bot.
  const asked = ANSWERS_ITSELF.has(tool.name) ? [] : botsNamed(tool.name, decoded);
  const everyBot = labelOf(registered)?.sees === "system";
  const missing = async (tx: Tx): Promise<ProjectRef | undefined> => {
    const found = await Promise.all(
      asked.map((bot) => {
        const hidden = everyBot ? tx`fleetd_hidden(current_setting('fleetd.team')::uuid, ${viewerText(byKey(caller))}::text::jsonb)` : tx`current_setting('fleetd.hidden')`;
        return tx`select 1 from projects where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and not ${hidden}::jsonb ? ${botKey(bot)}`.execute();
      }),
    );
    return asked.find((_, i) => found[i]!.length === 0);
  };
  /** Refuses a call that names a bot that isn't there; on a machine the caller's key doesn't reach, that key's own refusal, as for a bot that is. */
  const thereOrRefused = (bot: ProjectRef | undefined): void => {
    if (!bot) return;
    try {
      requireRole(caller, tool.scope);
      requireRole(caller, tool.scope, bot.machineId);
    } catch (error) {
      throw error instanceof ToolError ? new NoSuchBot(error) : error;
    }
    throw new NoSuchBot(unknownProject(bot));
  };
  /** The key again, its role, and the bots the call names, in one round trip. */
  const admitted = async (tx: Tx): Promise<void> => {
    const [fresh, absent] = await Promise.all([options?.verify ? verifyInTx(tx) : caller, missing(tx)]);
    if (options?.verify) {
      caller = fresh;
      options.onCaller?.(caller);
    }
    thereOrRefused(absent);
    requireRole(caller, tool.scope);
  };
  try {
    const handler = "outside" in registered ? registered.inside?.(decoded as never) ?? registered : registered;
    if ("outside" in handler) {
      if (options?.verify || asked.length > 0 || registry.guards.length > 0 || watching.length > 0) {
        await db.transaction(team, async (tx) => {
          await admitted(tx);
          await plan(tx);
          await guard(tx);
        });
      } else {
        requireRole(caller, tool.scope);
      }
      const value = await handler.outside(makeCall(), decoded as never);
      // Its work is done and stays done: a line that can't be written is logged, never the call's failure.
      const made = plans;
      if (made?.some((p) => p)) {
        await db
          .transaction(team, async (tx) => {
            for (const p of made) await p?.ok(tx, value);
          })
          .catch((error: unknown) => console.error(`an observer of ${name} failed: ${error instanceof Error ? error.message : String(error)}`));
      }
      return { value: answered(value ?? null), isError: false };
    }
    const value = await db.transaction(team, async (tx) => {
      // For allowlisted read-path tools with no observers, pipeline key verification alongside the handler in one
      // round trip under a savepoint: if the key was revoked, the transaction rolls back and unauthorized is returned;
      // if permissions changed since the last check, roll back to the savepoint before re-running with the fresh caller.
      if (options?.verify && tool.scope === "read" && PIPELINED_READ_TOOLS.has(name) && watching.length === 0) {
        let initialRoleOk = true;
        try {
          requireRole(caller, tool.scope);
        } catch {
          initialRoleOk = false;
        }
        if (initialRoleOk) {
          const verifiedP = verifyInTx(tx);
          const sp = tx`savepoint call_speculative`;
          const savedP = typeof (sp as { execute?: () => unknown }).execute === "function" ? sp.execute() : sp;
          const runWork = async () => {
            await guard(tx);
            return await handler({ ...makeCall(), tx }, decoded as never);
          };
          // Sent before the handler's first statement, so what the handler breaks doesn't lose its answer.
          const absentP = missing(tx);
          const [verifiedRes, savedRes, absentRes, workRes] = await Promise.allSettled([verifiedP, savedP, absentP, runWork()]);
          if (verifiedRes.status === "rejected") {
            // If the handler aborted the transaction before verify ran, return the handler's own error, not verify's 25P02.
            if (!(verifiedRes.reason instanceof KeyRefused || verifiedRes.reason instanceof AnotherViewer) && isTxAborted(verifiedRes.reason) && workRes.status === "rejected") {
              throw workRes.reason;
            }
            throw verifiedRes.reason;
          }
          const fresh = verifiedRes.value;
          options.onCaller?.(fresh);
          if (absentRes.status === "fulfilled" && absentRes.value) {
            caller = fresh;
            thereOrRefused(absentRes.value);
          }
          if (samePermissions(caller, fresh)) {
            caller = fresh;
            if (workRes.status === "rejected") throw workRes.reason;
            if (savedRes.status === "rejected") throw savedRes.reason;
            if (absentRes.status === "rejected") throw absentRes.reason;
            return workRes.value;
          }
          if (savedRes.status === "rejected") throw savedRes.reason;
          // Roll back any speculative work (including aborted statements or lazy first-open writes) before re-running.
          await tx`rollback to savepoint call_speculative`;
          await tx`release savepoint call_speculative`;
          caller = fresh;
          requireRole(caller, tool.scope);
          if (absentRes.status === "rejected") thereOrRefused(await missing(tx));
          await guard(tx);
          return await handler({ ...makeCall(), tx }, decoded as never);
        }
      }
      await admitted(tx);
      await plan(tx);
      await guard(tx);
      const value = await handler({ ...makeCall(), tx }, decoded as never);
      for (const p of plans ?? []) await p?.ok(tx, value);
      return value;
    });
    return { value: answered(value ?? null), isError: false };
  } catch (error) {
    if (error instanceof AnotherViewer) throw error;
    if (error instanceof KeyRefused) return refused(error.refusal, true);
    if (error instanceof NoSuchBot) return refused(isHuman(caller) ? error.refusal.forPerson() : error.refusal);
    if (hiddenWrite(error)) {
      console.error(`tool call refused by a row rule: ${name}: ${(error as Error).message}`);
      // Limited since the call looked, or a bot it doesn't name.
      const bot = asked.length > 0 ? await db.transaction(team, missing).catch(() => undefined) : undefined;
      const none = bot ? unknownProject(bot) : new ToolError("not_found", "That isn't there.", "Read the list again: it was removed, or was never there.");
      return refused(isHuman(caller) ? none.forPerson() : none);
    }
    if (error instanceof ToolError && error.code === "forbidden" && watching.length > 0) await refusedTold(service, team, plans, plan);
    if (error instanceof ToolError) return refused(isHuman(caller) ? error.forPerson() : error);
    const limited = limitRefusal(error);
    if (limited) return refused(new ToolError(limited.code, limited.message, limited.fix));
    console.error(`tool call failed: ${name}: ${error instanceof Error ? error.message : String(error)}`);
    return refused(internalError());
  }
}
