// The executor's session calls (`send`, `send_with`, `withdraw`,
// `answer`, `interrupt`, `interrupt_now`, `runner_info`, `runner_refusal`, and the run reads the tasks area uses).
import type { ClaudeAccount, DecidedBy, MachineId, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import { slots } from "../slots/index.ts";
import { speedOf } from "../../shared/ai_models.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { CAP_ACCOUNT_SLOTS, CAP_TURN_ACCOUNT, CAP_MODEL_TURN_ACCOUNT, CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_XAI_KEY, CAP_EXACT_MODEL, CAP_EXACT_REVIEW, CAP_KEY_FALLBACK, CAP_LEAD_GROUP, CAP_MODEL_ACCOUNTS, CAP_OPENCODE, CAP_PROFILE_NAMES, CAP_ROUTINE_JOINS, CAP_SYSTEM_PROMPT, CAP_USAGE_TAGS } from "../../shared/node_link.ts";
import { fromMail, type LeadInput, leadGroup, runInput, wireGroup } from "../leads/inputs.ts";
import { current, turnPayer } from "../leads/payer.ts";
import { accountKey, forLead, forTask, isRefusal, type NodeAccounts, type Whose } from "../claude_accounts/index.ts";
import { TaskRecords } from "../tasks/records.ts";
import type {
  McpSessionConfig,
  ModelAccount,
  PermissionDecision,
  RunnerInfo,
  SendMode,
  SkillBundle,
  WorktreeBase,
} from "../../shared/sessions.ts";
import { jsPrefix } from "../../shared/text.ts";
import { grokModel } from "../../node/runner/grok_spec.ts";
import { codexModel } from "../../node/runner/codex_spec.ts";
import type { Hub } from "../api/hub.ts";
import { accounts } from "../claude_accounts/tools.ts";
import { launchConnection } from "../connections/index.ts";
import { launchRules, leadAsking } from "../integrations/policy.ts";
import { link } from "../link/server.ts";
import { mcpServers } from "../mcp_servers/index.ts";
import { forLaunch, fromThreadKey, keyFallback, ModelAccountStore, offClaude, providerOf, threadKey as modelThreadKey } from "../model_accounts/index.ts";
import { getOn } from "../people/store.ts";
import { holdsSends } from "../project_lead/checker.ts";
import { type Chosen, profiles } from "../projects/profiles.ts";
import { gitTools } from "../../shared/git_agent.ts";
import * as repos from "../repos/store.ts";
import { Skills } from "../skills/index.ts";
import { store } from "../store/hub_store.ts";
import { sendRunId } from "./ids.ts";
import { ExecutorError, executors, LAUNCH_TIMEOUT_MS, READ_TIMEOUT_MS } from "./index.ts";
import { fromThread } from "./shell_mapper.ts";
import { type LaunchInput, type LaunchOptions, launchCall, oldNodeLaunch, type SessionRules } from "./launch_call.ts";

export { type LaunchGot, type LaunchInput, launchCall, type LaunchOptions, oldNodeLaunch, type SessionRules } from "./launch_call.ts";

export type SendOpts = { mode?: SendMode; steer?: string; riders?: string[]; taskAttempt?: number | undefined };
export type SendOutcome = { runId?: string; queued: boolean; differentText?: true };

/**
 * The project policy file's tool rules (hub/policy `Policies::get(r).tools`), set by the policy area when it starts;
 * until then a launch carries no project rules (D355: no import names a module not written yet).
 */
export const found: {
  toolRules?: (hub: Hub, r: ProjectRef) => Promise<SessionRules>;
  /** The vault's variables brought up to date on the machine before a launch (src/hub/vault/loops.ts sets it). */
  beforeLaunch?: (r: ProjectRef, order: string | undefined) => Promise<void>;
  /** The vault's `inject` audit row for a launch (src/hub/vault/loops.ts sets it). */
  injected?: (r: ProjectRef, order: string | undefined, threadId: string, run?: ProjectRef) => void;
} = {};

/** Per thread (`machine/thread`): its project and a digest of what it last got, so a send carries only changes. */
type Sent = { mcp: Map<string, [project: string, digest: string, bot?: ProjectRef, order?: string]>; mcpFixed: Set<string>; skills: Map<string, [string, string]> };
const SENT_MAX = 512;
const sent = (hub: Hub): Sent => hub.area("executor_sent", () => ({ mcp: new Map(), mcpFixed: new Set(), skills: new Map() }));
function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= SENT_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
function addBounded(set: Set<string>, key: string): void {
  if (set.has(key)) set.delete(key);
  else if (set.size >= SENT_MAX) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}
const digest = (v: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(v) ?? "").digest("hex");
const threadKey = (r: ThreadRef) => `${r.machineId}/${r.threadId}`;

/** Whether the machine's node lists a capability, unless it is known to lack it. */
const nodeCan = (hub: Hub, m: MachineId, cap: string) => !link(hub).lacks(m, cap);

function requireSlot(hub: Hub, machine: MachineId, op: "launch" | "send", account?: ClaudeAccount): void {
  if (account?.kind === "person" && account.accountId && !nodeCan(hub, machine, CAP_ACCOUNT_SLOTS)) {
    throw ExecutorError.failed(machine, op, `fleetd on ${machine} is too old to run on another account.`, `Run fleetd update on ${machine}.`);
  }
}

/** Why the machine's runner can't take sessions, or undefined when it can (logged in). */
export function runnerProblem(info: RunnerInfo): string | undefined {
  if (info.login === "logged_in" || info.installsOnUse === true) return undefined;
  return info.problem ?? "Claude Code is not logged in on this machine";
}

/** Whether a thread runs off Claude (on Antigravity, OpenAI or an added endpoint), by its model as the machine stream or the stored thread last had it. */
export function threadOffClaude(hub: Hub, r: ThreadRef): boolean {
  return offClaude(threadModel(hub, r));
}

export function threadModel(hub: Hub, r: ThreadRef): string | undefined {
  const tracked = executors(hub).tracked(r)?.summary.model;
  if (tracked !== undefined) return tracked;
  const stored = hub.db.conn.query<{ data: string }, [string, string]>("SELECT data FROM threads WHERE machine_id = ? AND thread_id = ?").get(r.machineId, r.threadId);
  if (stored) return fromThread(JSON.parse(stored.data)).model;
  // The launch ack may precede the session stream. An ahead lead's activation must not start waiting for Claude
  // on a computer that runs only its other provider. Use the acknowledged thread, never the editable pick.
  const launched = hub.db.conn.query<{ model: string | null }, [string, string]>(
    `SELECT json_extract(profile_launched, '$.model') AS model FROM leads WHERE coalesce(thread_machine, machine_id) = ? AND thread_id = ?`,
  ).get(r.machineId, r.threadId);
  return launched?.model ?? undefined;
}

/** The runtime `model` needs that the node linked on `m` runs a release without ("Codex"), or undefined: it has it, the
 * model needs none, or no node is linked to say. The same check refuses the launch or send below. */
export function missingRuntime(hub: Hub, m: MachineId, model: string | undefined): string | undefined {
  if (model && grokModel(model) && !nodeCan(hub, m, CAP_XAI_KEY)) return "Grok Build";
  if (isConnectionModel(model) && !nodeCan(hub, m, CAP_OPENCODE)) return "OpenCode";
  return model && codexModel(model) && !nodeCan(hub, m, CAP_CODEX) ? "Codex" : undefined;
}

/** A linked node that predates the migration may finish its runs but must not start another legacy runner. */
function requireRuntime(hub: Hub, m: MachineId, op: "launch" | "send", model: string | undefined): void {
  const missing = missingRuntime(hub, m, model);
  if (missing === "Grok Build") throw ExecutorError.failed(m, op, "This machine needs a fleetd update to run Grok Build.", "Update fleetd on the machine, then try again.");
  if (missing === "OpenCode") throw ExecutorError.failed(m, op, "This machine needs a fleetd update to run an added endpoint's models on OpenCode.", "Update fleetd on the machine, then try again.");
  if (missing !== undefined)
    throw ExecutorError.failed(m, op, "This machine needs a fleetd update to run OpenAI models on Codex.", "Update fleetd on the machine, then try again.");
}

/** What to run on the machine for a runner problem: a login, or the tested runner. */
export function runnerFix(info: RunnerInfo, machineId: string): string {
  return info.login === "logged_out"
    ? `On ${machineId}: ${info.proxy !== undefined ? "set the gateway's token claude uses" : "run claude and /login"}.`
    : `On ${machineId}: install the tested Claude Code (fleetd doctor says which).`;
}

/** The node's runner: version, login and conformance. */
export async function runnerInfo(hub: Hub, m: MachineId): Promise<RunnerInfo> {
  const out = await executors(hub).call(m, "read", { op: "runner_info" }, READ_TIMEOUT_MS);
  if (out.kind !== "runner_info") throw ExecutorError.failed(m, "read", "the node sent no runner info");
  const { kind: _kind, ...info } = out;
  executors(hub).rememberRunner(m, info);
  return info;
}

/** The runner's last reported problem as a refusal, with the fix to run on the machine. */
export function runnerRefusal(hub: Hub, m: MachineId, operation: "launch" | "send"): ExecutorError | undefined {
  const info = executors(hub).cachedRunner(m);
  if (!info) return undefined;
  const problem = runnerProblem(info);
  return problem === undefined ? undefined : ExecutorError.failed(m, operation, problem, runnerFix(info, m));
}

/** The servers of a session in project `r` (a bot's own folder, or a repo added to one), `bot` the bot it works for
 * when that isn't `r`: its "Ask me before it acts" decides what its agents leave to its lead, and so does an `order`
 * a new mail started. */
function mcpConfig(hub: Hub, r: ProjectRef, bot?: () => ProjectRef, order?: () => string | undefined): McpSessionConfig | undefined {
  try {
    return mcpServers(hub).sessionConfig(r, bot, () => {
      const id = order?.();
      return id !== undefined && fromMail(hub, id);
    }) as McpSessionConfig;
  } catch (error) {
    console.warn(`MCP servers of ${r.projectId} not read: ${(error as Error).message}`);
    return undefined;
  }
}

/** The hub skills a launch in the node project carries: the checkout's holders' first (W79), then its own. */
export function skillBundles(hub: Hub, r: ProjectRef): SkillBundle[] {
  const holders = repos.holders(hub.db.conn, r).map((h) => h.project);
  try {
    return Skills.of(hub).bundlesIn([...holders, r]) as SkillBundle[];
  } catch (error) {
    console.warn(`skills of ${r.projectId} not read: ${(error as Error).message}`);
    return [];
  }
}

/**
 * Launches a session and its first run. No new session goes to a runner the node says can't run it; on a Claude
 * account, only a runner that can't run at all refuses.
 */
export async function launch(hub: Hub, m: MachineId, input: LaunchInput, options: LaunchOptions = {}): Promise<{ threadId: string; base?: WorktreeBase }> {
  const ex = executors(hub);
  if (!ex.cachedRunner(m)) {
    try {
      await runnerInfo(hub, m);
    } catch {}
  }
  const cached = ex.cachedRunner(m);
  const runner = cached?.runner ?? "claude";
  const title = input.title?.trim() ? input.title.trim() : jsPrefix(input.prompt.trim().split("\n")[0] ?? "", 80);
  const nodeRef: ProjectRef = { machineId: m, projectId: input.projectId };
  const r = options.projectRef ?? store(hub).botForNodeProject(m, input.projectId) ?? nodeRef;
  let rules: SessionRules = { allow: [], deny: [] };
  if (found.toolRules) {
    try {
      rules = await found.toolRules(hub, nodeRef);
    } catch (error) {
      throw ExecutorError.failed(m, "launch", `the bot's policy file was not read: ${(error as Error).message}`);
    }
  }
  let chosen: Chosen | undefined;
  try {
    chosen = options.leadChoice ?? profiles(hub).chosen(input.profile);
  } catch {
    console.warn(`the profiles were not read; the runner's own runs (${input.profile})`);
  }
  // Antigravity and OpenAI run on their own sign-in or key, so the machine's Claude login never refuses them; nor run
  // they on a Claude account: on the provider's account the work's person chose (model_accounts), recorded as its
  // thread's account below.
  const model = options.model?.[0] ?? chosen?.model;
  requireRuntime(hub, m, "launch", model);
  if (providerOf(model) !== undefined) {
    const { claudeAccount: _, ...rest } = options;
    options = rest;
    const on = forLaunch(hub.db, model, options.orderId, m, () => (link(hub).can(m, CAP_MODEL_ACCOUNTS) ? "runs" : link(hub).lacks(m, CAP_MODEL_ACCOUNTS) ? "too_old" : "offline"), options.payer);
    if (on !== undefined && "message" in on) throw ExecutorError.failed(m, "launch", on.message, on.fix);
    if (on !== undefined) options = { ...options, modelAccount: on };
  }
  // An added endpoint's model runs on that endpoint's own key: on no account, and never on another endpoint's.
  const connection = launchConnection(hub, model, m);
  if (connection !== undefined) {
    if ("message" in connection) throw ExecutorError.failed(m, "launch", connection.message, connection.fix);
    const { claudeAccount: _, modelAccount: __, ...rest } = options;
    options = rest;
  }
  const refused = offClaude(model) ? undefined : runnerRefusal(hub, m, "launch");
  if (refused && (options.claudeAccount === undefined || !cached || cached.login !== "logged_out" || cached.conformanceOk !== true)) throw refused;
  // Work on a person's own plan goes on on the workspace's key once the plan hits its limit, where the key is theirs.
  const plan = options.modelAccount?.account ?? options.claudeAccount;
  requireSlot(hub, m, "launch", plan);
  if (plan?.kind === "person" && nodeCan(hub, m, CAP_KEY_FALLBACK) && keyFallback(hub.db, model, plan.personId, m)) options = { ...options, keyFallback: true };
  // A lead never asks for its integrations' reads, and never gets a tool the blocked list refuses. A custom connection
  // is allowed whole only on a bot set to Never: on one that asks, its calls go to the approval step (D2044), and the
  // launch names every connection of the lead (`asking`), so its claude asks for each one's tools whatever a settings
  // file in its folder allows (D2066). The setting is read only for a bot that has a connection.
  if (options.role === "lead" || options.role === "assistant") {
    try {
      const servers = mcpServers(hub).serversFor(r);
      const all = leadAsking(servers);
      const asking = all.length > 0 && holdsSends(hub.db.conn, r) ? all : [];
      const integrations = launchRules(servers, asking.length > 0);
      rules = { allow: [...rules.allow, ...integrations.allowed], deny: [...rules.deny, ...integrations.disallowed], ...(asking.length ? { asking } : {}) };
    } catch (error) {
      console.warn(`a lead's integration rules not read: ${(error as Error).message}`);
    }
  }
  const skills = skillBundles(hub, r);
  if (chosen && !nodeCan(hub, m, CAP_PROFILE_NAMES)) chosen = oldNodeLaunch(chosen);
  const chip = options.chip;
  if (chip && (!chosen || chosen.model !== chip.model || chosen.effort !== chip.effort || speedOf(chosen) !== chip.speed)) {
    throw ExecutorError.failed(m, "launch", "This agent's assigned model, effort or speed is no longer available. Restore the model chip and retry.");
  }
  const system = input.systemPrompt?.trimEnd();
  let systemPrompt: string | undefined;
  let prompt = input.prompt;
  if (system) {
    if (nodeCan(hub, m, CAP_SYSTEM_PROMPT)) systemPrompt = system;
    else prompt = `${system}\n\n${input.prompt}`;
  }
  if (prompt === "") throw ExecutorError.failed(m, "launch", "the prompt is empty");
  // An agent's bot is its task's (`usageProjectRef`), whichever of the bot's repos it works in.
  const bot = options.usageProjectRef ?? r;
  const mcp = options.mcp ?? (options.mcpRole !== undefined ? mcpConfig(hub, r, () => bot, () => options.orderId) : undefined);
  if (options.mcpRole === "lead" && !options.onlyTools) {
    const git = gitTools(repos.of(hub.db.conn, bot));
    if (git) options = { ...options, gitTools: git };
  }
  const call = launchCall(m, input, options, { title, runner, chosen, rules, skills, mcp, prompt, systemPrompt, connection });
  const sessionId = call.sessionId;
  // Recorded before the session runs, so its first limit already counts against its account.
  if (options.claudeAccount !== undefined || options.modelAccount !== undefined) {
    try {
      const s = accounts(hub);
      if (options.modelAccount !== undefined) s.setThreadAccountKey(m, sessionId, modelThreadKey(options.modelAccount));
      else s.setThreadAccount(m, sessionId, options.claudeAccount!);
    } catch (error) {
      throw ExecutorError.failed(m, "launch", `the thread's account was not recorded: ${(error as Error).message}`);
    }
  }
  // A new order's first sessions start with its person's variables: delivered now, not at the next sweep.
  try {
    await found.beforeLaunch?.(nodeRef, options.orderId);
  } catch (error) {
    console.warn(`vault: variables not brought up to date before a launch: ${(error as Error).message}`);
  }
  const usageBot = options.usageProjectRef ?? r;
  const tagged = hub.db.conn
    .query("SELECT 1 FROM project_env WHERE machine_id = ? AND project_id = ? AND name = 'CLIPROXY_USAGE_TAGS' AND kind = 'plain' AND value = '1'")
    .get(usageBot.machineId, usageBot.projectId);
  if (tagged) {
    if (!ex.isConnected(m)) throw ExecutorError.notConnected(m);
    if (!link(hub).can(m, CAP_USAGE_TAGS)) throw ExecutorError.failed(m, "launch", "This machine cannot tag model usage. Update its node and retry.");
    call.usageBotId = usageBot.projectId;
  }
  if (call.exactModel && !link(hub).can(m, CAP_EXACT_MODEL)) {
    if (!ex.isConnected(m)) throw ExecutorError.notConnected(m);
    throw ExecutorError.failed(m, "launch", "This machine cannot guarantee the assigned model chip. Update its node and retry.");
  }
  if (options.exactReview && !link(hub).can(m, CAP_EXACT_REVIEW)) {
    if (!ex.isConnected(m)) throw ExecutorError.notConnected(m);
    throw ExecutorError.failed(m, "launch", "This machine cannot guarantee the assigned review model and effort. Update its node and retry.");
  }
  // Again on the link the call goes out on: the node may have relinked older while the launch was prepared.
  requireRuntime(hub, m, "launch", model);
  const onHanded = input.beforeDispatch?.();
  const out = await ex.callPatient(m, "launch", { op: "launch", ...call }, LAUNCH_TIMEOUT_MS, onHanded);
  if ((call.exactModel || call.exactReview) && (out.kind !== "launched" || out.summary.model !== call.model || out.summary.effort !== call.effort)) {
    throw ExecutorError.failed(m, "launch", call.exactModel ? "The machine did not confirm the assigned model chip." : "The machine did not confirm the assigned review model and effort.");
  }
  if (options.leadChoice && (out.kind !== "launched" || out.summary.sessionId !== sessionId || out.summary.model !== model || out.summary.effort !== call.effort)) {
    // Retire only the id we minted, never a different session named by an invalid reply.
    await ex.call(m, "stop", { op: "stop", sessionId, superseded: true }, READ_TIMEOUT_MS).catch(() => {});
    throw ExecutorError.failed(m, "launch", "The computer did not start the selected lead model.", "Update fleetd on the computer and try again.");
  }
  const key = `${m}/${sessionId}`;
  const s = sent(hub);
  if (mcp !== undefined) setBounded(s.mcp, key, [input.projectId, digest(mcp), bot, options.orderId]);
  if (options.mcp !== undefined) addBounded(s.mcpFixed, key);
  setBounded(s.skills, key, [input.projectId, digest(skills)]);
  try {
    found.injected?.(r, options.orderId, sessionId, nodeRef);
  } catch (error) {
    console.warn(`vault: a launch's inject row not written: ${(error as Error).message}`);
  }
  return { threadId: sessionId, ...(out.kind === "launched" && out.base ? { base: out.base } : {}) };
}

/** The node run id a send with this request id gets. */
export { sendRunId };

/** The thread's project, from what it last got or its summary. */
function projectOfThread(hub: Hub, r: ThreadRef, last: [project: string, ...unknown[]] | undefined): string | undefined {
  if (last) return last[0];
  const tracked = executors(hub).tracked(r);
  if (tracked) return tracked.summary.projectId;
  const stored = hub.db.conn.query<{ data: string }, [string, string]>("SELECT data FROM threads WHERE machine_id = ? AND thread_id = ?").get(r.machineId, r.threadId);
  return stored ? fromThread(JSON.parse(stored.data)).projectId : undefined;
}

/** The thread's MCP servers when they differ from what it last got, and what to record once the send went. */
function changedMcp(hub: Hub, r: ThreadRef): [McpSessionConfig | undefined, [string, string, ProjectRef?, string?] | undefined] {
  const key = threadKey(r);
  const s = sent(hub);
  if (s.mcpFixed.has(key)) return [undefined, undefined];
  const last = s.mcp.get(key);
  const project = projectOfThread(hub, r, last);
  if (project === undefined) return [undefined, undefined];
  const bot = store(hub).botForNodeProject(r.machineId, project) ?? { machineId: r.machineId, projectId: project };
  // An agent's bot is its task's, as at its launch: the one that launch kept, as a message can follow a launch before
  // its task has the thread, then the task's. A lead's thread is in its bot's own project.
  // Read only for a bot with a custom connection, as before.
  let of = last?.[2];
  let order = last?.[3];
  const config = mcpConfig(
    hub,
    bot,
    () => (of ??= TaskRecords.byThread(hub.db.conn, r)?.task.projectRef ?? bot),
    () => (order ??= TaskRecords.byThread(hub.db.conn, r)?.task.workstreamId),
  );
  if (!config) return [undefined, undefined];
  const d = digest(config);
  return last?.[1] === d ? [undefined, undefined] : [config, [project, d, of, order]];
}

/** The thread's hub skills when they differ from what it last got. */
function changedSkills(hub: Hub, r: ThreadRef): [SkillBundle[] | undefined, [string, string] | undefined] {
  const s = sent(hub);
  const last = s.skills.get(threadKey(r));
  const project = projectOfThread(hub, r, last);
  if (project === undefined) return [undefined, undefined];
  const bot = store(hub).botForNodeProject(r.machineId, project) ?? { machineId: r.machineId, projectId: project };
  const bundles = skillBundles(hub, bot);
  const d = digest(bundles);
  return last?.[1] === d ? [undefined, undefined] : [bundles, [project, d]];
}

/** Why the lead of an archived project takes no turn (repos/mod.rs `archived_lead`, `archived_note`). */
function leadProject(hub: Hub, r: ThreadRef): ProjectRef | undefined {
  const lead = hub.db.conn
    .query<{ machine_id: string; project_id: string; switch_due: number }, [string, string]>(
      "SELECT machine_id, project_id, switch_due FROM leads WHERE coalesce(thread_machine, machine_id) = ? AND thread_id = ?",
    )
    .get(r.machineId, r.threadId);
  if (!lead) return undefined;
  if (lead.switch_due === 4) throw ExecutorError.failed(r.machineId, "send", "This lead's computer was removed.", "The new lead takes the next turn.");
  if (lead.switch_due === 3) throw ExecutorError.failed(r.machineId, "send", "This lead is switching models.", "The new lead takes the next turn.");
  const project = { machineId: lead.machine_id, projectId: lead.project_id };
  const held = repos.holders(hub.db.conn, project)[0];
  if (!held) return project;
  throw ExecutorError.failed(r.machineId, "send",
    `This bot is archived: its directory is repo ${held.repo.name} of bot ${held.project.projectId}.`,
    "Write to that bot's lead instead; project_repo_remove takes the repo out of it and brings this bot back.",
  );
}

export function sendWith(hub: Hub, r: ThreadRef, message: string, clientRequestId: string, opts: SendOpts = {}): Promise<SendOutcome> {
  return sendWithin(hub, r, message, sendRunId(r, clientRequestId), opts, true, clientRequestId.startsWith(`fleetd-usage:${r.machineId}/${r.threadId}:`));
}

/**
 * A plain send that waits at most READ_TIMEOUT_MS for the node, never PATIENCE_MS (executor `send_brief`): for a caller
 * that holds a lock others wait on.
 */
export const sendBrief = (hub: Hub, r: ThreadRef, message: string, clientRequestId: string) =>
  sendWithin(hub, r, message, sendRunId(r, clientRequestId), {}, false);

/** A Monitor already has a run id at the host. Keep it through dispatch, including a retry after link loss. */
export const sendMonitor = (hub: Hub, r: ThreadRef, message: string, runId: string) =>
  sendWithin(hub, r, message, runId, {}, false);

/** claude_accounts `node_accounts`: whether the machine's node runs Claude accounts. */
const nodeAccounts = (hub: Hub, m: string): NodeAccounts =>
  link(hub).can(m, CAP_CLAUDE_ACCOUNTS) ? "runs" : link(hub).lacks(m, CAP_CLAUDE_ACCOUNTS) ? "too_old" : "offline";

/**
 * The Claude account a turn on Claude thread `r` runs on, where its node takes one per turn (CAP_TURN_ACCOUNT): a
 * lead's (of `project`), whoever asked for the turn (leads/payer.ts); a task's, whoever asked for its order. Recorded
 * as the thread's before it goes, as a launch's is. Undefined: the account the thread runs on, or the machine's own login. A payer with
 * no account to run on refuses the turn in plain words, never runs it on someone else's.
 */
function turnAccount(hub: Hub, r: ThreadRef, project: ProjectRef | undefined, input: LeadInput | undefined, retry: boolean): ClaudeAccount | undefined {
  if (threadOffClaude(hub, r)) return undefined;
  const node = (m: string) => nodeAccounts(hub, m);
  const wasKey = accounts(hub).threadAccountKey(r.machineId, r.threadId);
  const key = retry && wasKey ? { retry: wasKey } : wasKey;
  let on: ReturnType<typeof forLead>;
  if (!nodeCan(hub, r.machineId, CAP_TURN_ACCOUNT)) {
    // An older node runs every turn on the account its session started on: a lead's turn someone else pays for waits.
    if (!project) return undefined;
    on = forLead(hub.db, node, project, r.machineId, turnPayer(hub, project, input) ?? current(hub, r), key);
    if (isRefusal(on)) throw ExecutorError.failed(r.machineId, "send", on.message, on.fix);
    const was = accounts(hub).threadAccount(r.machineId, r.threadId);
    if ((on && accountKey(on)) !== (was && accountKey(was))) {
      throw ExecutorError.failed(r.machineId, "send", "fleetd on this computer is too old to run this turn on the account of who asked for it", "Update fleetd on it: the turn goes in once it runs the new one.");
    }
    return undefined;
  }
  if (project) {
    on = forLead(hub.db, node, project, r.machineId, turnPayer(hub, project, input) ?? current(hub, r), key);
  } else {
    const task = TaskRecords.byThread(hub.db.conn, r)?.task;
    if (!task) return undefined;
    on = forTask(hub.db, node, task.projectRef, task.workstreamId, r.machineId, key);
  }
  if (isRefusal(on)) throw ExecutorError.failed(r.machineId, "send", on.message, on.fix);
  if (on === undefined) return undefined;
  requireSlot(hub, r.machineId, "send", on);
  try {
    accounts(hub).setThreadAccount(r.machineId, r.threadId, on);
  } catch (error) {
    throw ExecutorError.failed(r.machineId, "send", `the thread's account was not recorded: ${(error as Error).message}`);
  }
  return on;
}

/** claude_accounts `node_accounts` for a provider beside Claude: whether the machine's node runs their accounts. */
const nodeModelAccounts = (hub: Hub, m: string): NodeAccounts =>
  link(hub).can(m, CAP_MODEL_ACCOUNTS) ? "runs" : link(hub).lacks(m, CAP_MODEL_ACCOUNTS) ? "too_old" : "offline";

/**
 * Why `payer`'s turn can't run when only members' sign-ins are set up and the thread runs on one (`key`), else undefined:
 * work no person asked for keeps the machine's own sign-in, never a member's.
 */
function noOwnAccount(hub: Hub, key: string | undefined, payer: Whose, provider: NonNullable<ReturnType<typeof providerOf>>): { message: string; fix: string } | undefined {
  const was = key === undefined ? undefined : fromThreadKey(key)?.account;
  if (was?.kind !== "person" || ("person" in payer && payer.person === was.personId)) return undefined;
  const words = provider.words;
  if ("person" in payer) {
    const name = getOn(hub.db.conn, payer.person)?.name ?? "the person who asked";
    return { message: words.refusal(name), fix: `Open ${words.place} and ${words.subscribe}.` };
  }
  return {
    message: `Waiting for ${words.account({ kind: "hub" }).replace(/^The/, "the")} or the owner's sign-in: no person asked for this turn, so it never runs on a member's.`,
    fix: `${words.connect({ kind: "hub" })}, or the owner can ${words.subscribe}.`,
  };
}

/** Why `payer`'s turn on lead thread `r` can't run now, no account of theirs to run it on, as its send would say; else undefined. */
export function turnRefusal(hub: Hub, r: ThreadRef, payer: Whose): { message: string; fix: string } | undefined {
  try {
    const model = threadModel(hub, r);
    const provider = providerOf(model);
    if (provider !== undefined) {
      const key = accounts(hub).threadAccountKey(r.machineId, r.threadId);
      // An offline machine is no payer's to wait for: the send waits in its queue, and is checked there when it goes.
      const node = (): NodeAccounts => (nodeModelAccounts(hub, r.machineId) === "offline" ? "runs" : nodeModelAccounts(hub, r.machineId));
      const on = forLaunch(hub.db, model, undefined, r.machineId, node, payer, key);
      if (on === undefined) return noOwnAccount(hub, key, payer, provider);
      return "message" in on ? { message: on.message, fix: on.fix } : undefined;
    }
    if (isConnectionModel(model)) return undefined;
    const on = accounts(hub).setup().runsOn(payer, r.machineId);
    return on.kind === "refused" ? { message: on.message, fix: on.fix } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The account a lead's turn on a provider beside Claude runs on (Codex's, Antigravity's): whoever asked for it
 * (leads/payer.ts), as a Claude lead's turn (`turnAccount`), recorded as the thread's before it goes. The node starts a
 * new conversation on it between turns (CAP_MODEL_TURN_ACCOUNT); an older one refuses a turn for another account than
 * the session runs on. Undefined: the account the thread runs on, or the machine's own sign-in. A payer with no account
 * to run on refuses the turn in plain words; work no person asked for never runs on a member's session.
 */
function modelTurnAccount(hub: Hub, r: ThreadRef, project: ProjectRef | undefined, input: LeadInput | undefined, retry: boolean): ModelAccount | undefined {
  if (!threadOffClaude(hub, r)) return undefined;
  const model = threadModel(hub, r);
  const provider = providerOf(model);
  if (provider === undefined) return undefined;
  const key = accounts(hub).threadAccountKey(r.machineId, r.threadId);
  const task = project === undefined ? TaskRecords.byThread(hub.db.conn, r)?.task : undefined;
  const asked = project && turnPayer(hub, project, input);
  if (!asked && (!key || fromThreadKey(key)?.account.kind !== "person")) return undefined;
  const payer = asked ?? current(hub, r);
  const on = forLaunch(hub.db, model, task?.workstreamId, r.machineId, () => nodeModelAccounts(hub, r.machineId), payer, retry && key ? { retry: key } : key);
  if (on !== undefined && "message" in on) throw ExecutorError.failed(r.machineId, "send", on.message, on.fix);
  if (on === undefined) {
    const why = noOwnAccount(hub, key, payer, provider);
    if (why) throw ExecutorError.failed(r.machineId, "send", why.message, why.fix);
    return undefined;
  }
  requireSlot(hub, r.machineId, "send", on.account);
  if (modelThreadKey(on) === key) return asked || task ? on : undefined;
  if (!nodeCan(hub, r.machineId, CAP_MODEL_TURN_ACCOUNT)) {
    throw ExecutorError.failed(r.machineId, "send", "fleetd on this computer is too old to run this turn on the account of who asked for it", "Update fleetd on it: the turn goes in once it runs the new one.");
  }
  try {
    accounts(hub).setThreadAccountKey(r.machineId, r.threadId, modelThreadKey(on));
  } catch (error) {
    throw ExecutorError.failed(r.machineId, "send", `the thread's account was not recorded: ${(error as Error).message}`);
  }
  return on;
}

/** A send, `patient`: again and again while a busy node doesn't answer (`callPatient`); else once, as `call`. */
async function sendWithin(
  hub: Hub,
  r: ThreadRef,
  message: string,
  runId: string,
  opts: SendOpts,
  patient: boolean,
  retry = false,
): Promise<SendOutcome> {
  // Every turn of every lead goes through here: an archived project's lead takes none (W79).
  if (message === "") throw ExecutorError.failed(r.machineId, "send", "the message is empty");
  const [mcp, mcpSent] = changedMcp(hub, r);
  const [skills, skillsNow] = changedSkills(hub, r);
  // Where the slot board placed a task's run: the node starts its claude there if none runs.
  let place: string | undefined;
  let size: { cpu: number; memGb: number } | undefined;
  try {
    place = slots(hub).placeOfThread(r);
    size = slots(hub).sizeOfThread(r);
  } catch {}
  // A busy node may take a while to take it: a patient send goes again until it answers (the node dedupes on runId).
  const ex = executors(hub);
  // A machine just linked has its orders' GitHub tokens renewed first: no agent is resumed or woken on an ended one.
  await ex.settled(r.machineId);
  const s = sent(hub);
  // Checked on the link the send goes out on, after every wait above.
  const project = leadProject(hub, r);
  const input = project && runInput(hub, project, r, runId);
  const group = project && leadGroup(hub, project, input);
  const sentGroup = project && nodeCan(hub, r.machineId, CAP_ROUTINE_JOINS) ? wireGroup(hub, project, input) : group;
  let mode = opts.mode;
  if (project && mode === "boundary" && !nodeCan(hub, r.machineId, CAP_LEAD_GROUP)) {
    const active = ex.synchronizedThread(r);
    if (active?.activeRunId && (!active.turnRunIds?.length || active.turnRunIds.some(id => leadGroup(hub, project, runInput(hub, project, r, id)) !== group))) mode = "plain";
  }
  if (![CAP_CODEX, CAP_XAI_KEY, CAP_OPENCODE].every((c) => nodeCan(hub, r.machineId, c))) requireRuntime(hub, r.machineId, "send", threadModel(hub, r));
  const claudeAccount = turnAccount(hub, r, project, input, retry);
  const modelAccount = modelTurnAccount(hub, r, project, input, retry);
  // The turn's own leave to go on on the workspace's key at its plan's limit: a session moving to it takes this one.
  const plan = claudeAccount ?? modelAccount?.account;
  const fallback = plan?.kind === "person" && nodeCan(hub, r.machineId, CAP_KEY_FALLBACK) && keyFallback(hub.db, threadModel(hub, r), plan.personId, r.machineId);
  const out = await (patient ? ex.callPatient.bind(ex) : ex.call.bind(ex))(
    r.machineId,
    "send",
    {
      op: "send",
      ...(opts.taskAttempt !== undefined ? { taskAttempt: opts.taskAttempt } : {}),
      sessionId: r.threadId,
      runId,
      text: message,
      ...(mode !== undefined && mode !== "plain" ? { mode } : {}),
      ...(sentGroup ? { leadGroup: sentGroup } : {}),
      ...(input?.kind === "unknown" && input.startRetry ? { startRetry: true } : {}),
      ...(claudeAccount !== undefined ? { claudeAccount } : {}),
      ...(modelAccount !== undefined ? { modelAccount } : {}),
      ...(retry && modelAccount?.provider === "google" ? { usageRetry: true as const } : {}),
      ...(fallback ? { keyFallback: true as const } : {}),
      ...(opts.steer !== undefined ? { steer: { id: opts.steer, ...(opts.riders?.length ? { riders: opts.riders } : {}) } } : {}),
      ...(mcp ? { mcp } : {}),
      ...(skills ? { skills } : {}),
      ...(place !== undefined ? { place } : {}),
      ...(size !== undefined ? { size } : {}),
    },
    READ_TIMEOUT_MS,
  );
  if (mcpSent) setBounded(s.mcp, threadKey(r), mcpSent);
  if (skillsNow) setBounded(s.skills, threadKey(r), skillsNow);
  return out.kind === "sent" ? { runId: out.runId, queued: out.queued, ...(out.differentText ? { differentText: true } : {}) } : { runId, queued: false };
}

export const send = (hub: Hub, r: ThreadRef, message: string, clientRequestId: string) => sendWith(hub, r, message, clientRequestId);

/** Withdraws a send the thread's claude still holds queued; false once it was taken in. */
export async function withdraw(hub: Hub, r: ThreadRef, runId: string): Promise<boolean> {
  const out = await executors(hub).call(r.machineId, "send", { op: "withdraw", sessionId: r.threadId, runId }, READ_TIMEOUT_MS);
  return out.kind === "withdrawn" && out.cancelled;
}

/** Answers the permission prompt the thread's run waits on. */
export async function answer(hub: Hub, r: ThreadRef, requestId: string, decision: PermissionDecision, by?: DecidedBy): Promise<void> {
  if (requestId === "") throw ExecutorError.failed(r.machineId, "answer", "the request id is empty");
  await executors(hub).call(
    r.machineId,
    "answer",
    { op: "answer", sessionId: r.threadId, requestId, decision, ...(by !== undefined ? { by } : {}) },
    READ_TIMEOUT_MS,
  );
}

/** Interrupts the thread's active run; known idle is nothing to interrupt, unknown is the node's to decide. */
export async function interrupt(hub: Hub, r: ThreadRef): Promise<void> {
  const tracked = executors(hub).tracked(r);
  if (tracked && tracked.activeRunId === undefined) return;
  await executors(hub).call(
    r.machineId,
    "interrupt",
    { op: "interrupt", sessionId: r.threadId, ...(tracked?.activeRunId !== undefined ? { runId: tracked.activeRunId } : {}), reason: "interrupted through fleetd" },
    READ_TIMEOUT_MS,
  );
}

/** The session's latest run as last seen; undefined for an unknown thread. */
export function latestRun(hub: Hub, r: ThreadRef): { runId?: string; running: boolean } | undefined {
  const t = executors(hub).tracked(r);
  if (!t) return undefined;
  const runId = t.activeRunId ?? t.runId ?? undefined;
  return { ...(runId ? { runId } : {}), running: t.summary.status === "running" };
}

/**
 * The run the session is on as last seen: its active run once it has started, else its latest run. Undefined while
 * the active run is still queued or starting, or for an unknown thread.
 */
export function startedRun(hub: Hub, r: ThreadRef): string | undefined {
  const t = executors(hub).tracked(r);
  if (!t) return undefined;
  if (t.activeRunId !== undefined) return t.activeRunStarting ? undefined : t.activeRunId;
  return t.runId ?? undefined;
}
