// A session's launch on its machine and a message to it (the hub's hub/executor/sessions.ts `launch` and
// `sendWith`), from any instance: a task's thread (../launch.ts) and a lead's start both launch through it, and a
// task whose run died goes on by its send (../resume.ts). The launch's call is the hub's (`launchCall`, imported):
// the session and run ids derive from the request id, so a launch that is asked for again, by this instance or by
// another after this one died, names the same thread, and the node starts it once. A send's run id derives from its
// request id the same way.
//
// What the hub keeps in memory, and what does here:
// - The runner its node last reported (`cachedRunner`), so no session goes to a claude that is logged out. Here that
//   verdict is a column of the machine's row (`machine_links.runner`), written by the instance holding the link.
// - What each thread last got of its MCP servers and skills (`sent`), so a later message carries only what changed.
//   Not kept: a launch always carries both whole. A send to an agent's thread carries its bot's MCP servers whole
//   too (`agentMcp`), which its session keeps for its next start, so a connection or the bot's "Ask me before it
//   acts" changed since its launch holds from then. A send carries no skills, and none of either to any other thread:
//   those keep what their launch gave them.
//
// What a launch reads in other areas is `found`, as on the hub. The profile and the project's policy file are the
// projects area's and the MCP servers are theirs, and the order's variables are the vault's (../../vault/launch.ts).
import type { ClaudeAccount, ModelProvider, ProjectRef, ThreadRef, WorktreeBase } from "fleetd/contracts";
import { sendRunId } from "./run_id.ts";
import { accountKey, modelAccountKey } from "fleetd/hub/claude_accounts/setup";
import { type LaunchInput, type LaunchOptions, launchCall, oldNodeLaunch, type SessionRules } from "fleetd/hub/executor/launch_call";
import type { Chosen } from "fleetd/hub/projects/chosen";
import { noGrokBeta } from "fleetd/hub/projects/grok_models";
import { grokBetaAllowed } from "../../projects/models.ts";
import { isGrokBeta, type Speed, speedOf } from "fleetd/shared/ai_models";
import type { SessionConnection } from "fleetd/shared/connections";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { CAP_ACCOUNT_SLOTS, CAP_EXACT_MODEL, CAP_EXACT_REVIEW, CAP_KEY_FALLBACK, CAP_PROFILE_NAMES, CAP_SYSTEM_PROMPT, CAP_USAGE_TAGS } from "fleetd/shared/node_link";
import { lacking } from "../../machines/node_requires.ts";
import type { AskingServer, McpSessionConfig, SendMode, SkillBundle, SteerTag } from "fleetd/shared/sessions";
import { jsPrefix } from "fleetd/shared/text";
import { perInstance, type Service, type Tx } from "../../area.ts";
import { numberOf } from "../../auth.ts";
import { objects } from "../../artifacts/objects.ts";
import { type Carried, skillBundles, skillsToCarry } from "../../artifacts/skills.ts";
import { machineLink } from "../../link/rows.ts";
import { sessionConfig } from "../../mcp_servers/store.ts";
import { PolicyUnread, toolRules } from "../../projects/policy.ts";
import { offClaude, type OtherProvider, providerOfModel } from "../model_provider.ts";
import { endpointKey, launchConnection } from "../../projects/connections.ts";
import { profiles } from "../../projects/profiles.ts";
import { usageTagsEnabled } from "../../projects/settings.ts";
import { repos } from "../../projects/store.ts";
import { reserveThreadAccount, setThreadAccountKey } from "../../vault/thread_accounts.ts";
import { forLead, forTask, keyFallback } from "../../vault/model_accounts.ts";
import { directTurn } from "../../vault/turn_account.ts";
import { beforeLaunch, injected } from "../../vault/launch.ts";
import { placeOfThread, sizeOfThread } from "../slots.ts";
import { Waits } from "../tasks.ts";
import { ExecutorError, executors, LAUNCH_TIMEOUT_MS, READ_TIMEOUT_MS } from "./index.ts";

export type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";

/** What a launch reads in other areas. */
export type Found = {
  /** The profile of that name as a launch runs it; undefined for one that is gone. Projects. */
  chosen?(tx: Tx, profile: string): Promise<Chosen | undefined>;
  /** The project's policy file's `tools.allow` and `tools.deny`, read on its machine with no transaction held. Projects. */
  toolRules?(service: Service, team: string, r: ProjectRef): Promise<SessionRules>;
  /** The MCP servers a session of the project gets; `on`, the machine it runs on when that isn't the bot's own (a spilled
   * agent's, on the hosted machine); `bot`, the bot whose "Ask me before it acts" they follow when `r` is its checkout
   * of another repo; `mail`, whether it works on what a new mail started. MCP servers. */
  mcp?(tx: Tx, r: ProjectRef, on?: string, bot?: ProjectRef, mail?: boolean): Promise<McpSessionConfig | undefined>;
  /** Brings the order's variables on the machine up to date before its session starts, with no transaction held. Vault. */
  beforeLaunch?(service: Service, team: string, r: ProjectRef, orderId: string | undefined): Promise<boolean | void>;
  /** Notes the vault variables the launched session starts with. Vault. */
  injected?(tx: Tx, r: ProjectRef, orderId: string | undefined, threadId: string, on: string): Promise<void>;
};

export const found = perInstance(
  (service): Found => ({
    chosen: (tx, profile) => profiles.chosen(tx, service.clock, profile),
    toolRules,
    mcp: sessionConfig,
    // The pass's transactions are its own: what it delivered stays on record whatever the launch comes to.
    beforeLaunch: (_service, team, r, order) => beforeLaunch({ team, clock: service.clock, service }, r, order),
    injected: (tx, r, orderId, threadId, on) => injected({ tx, clock: service.clock }, r, orderId, threadId, on),
  }),
);

type Read = { runner: { problem?: string } | null; capabilities: readonly string[]; chosen?: Chosen; skills: Carried[]; mcp?: McpSessionConfig; model?: ModelAccount | Refused; connection?: SessionConnection; keyFallback?: true; usage?: { botId: string; linkId: number } };
/** A session on another provider's model than Claude's, and the account it runs on. */
type ModelAccount = { provider: ModelProvider; account: ClaudeAccount };
/** Why the work's chosen account can't run it on the machine, and what to do. */
type Refused = { message: string; fix: string };

/** One of a launch's reads, on its own: a failed one is logged and the launch goes on without it, as on the hub. */
export async function readOr<T>(tx: Tx, what: string, work: () => Promise<T>, without: T): Promise<T> {
  await tx`savepoint launch_read`;
  try {
    const got = await work();
    await tx`release savepoint launch_read`;
    return got;
  } catch (error) {
    await tx`rollback to savepoint launch_read`;
    console.warn(`${what}: ${(error as Error).message}`);
    return without;
  }
}

/**
 * Launches a session and its first run; its thread, and where its worktree's branch started when it has one. No
 * session goes to a runner the node says can't run it. Waits on the machine, so the caller holds no transaction.
 * Throws an ExecutorError: `not_connected` when the machine is offline.
 */
export async function launch(
  service: Service,
  team: string,
  m: string,
  input: LaunchInput & { leadGroup?: string },
  options: LaunchOptions & { isTask?: true; usageTags?: boolean; asking?: AskingServer[]; reviewSpeed?: Speed; beforeDispatch?: (account?: ClaudeAccount) => Promise<void | { text: string; steer?: SteerTag }>; switchProfile?: { name: string; model?: string; effort?: string; fast?: boolean; ultrafast?: boolean }; took?: (part: string, ms: number) => void } = {},
): Promise<{ threadId: string; base?: WorktreeBase }> {
  const seams = found(service);
  // How long each of its waits took, for the caller's log line: the time since the one before, and its settings and
  // variables, asked at once, each from the start.
  const began = performance.now();
  let since = began;
  const took = options.took;
  const part = (what: string) => {
    const now = performance.now();
    took?.(what, now - since);
    since = now;
  };
  const r = { machineId: m, projectId: input.projectId };
  // The bot's identity (`projectRef`) may live under a different machineId than `m` (where the session runs).
  const bot = options.projectRef ?? r;
  // The bot the session is of when `r` is its checkout of another repo: its usage is that bot's, and so is the "Ask me
  // before it acts" its servers are read with (`seams.mcp`), never the checkout's.
  const usageBot = options.usageProjectRef ?? bot;
  // A new order's first sessions start with its person's variables: delivered now, not at the next sweep, while its
  // settings are read (neither needs the other). An isolated check gets no bot or order variables.
  const preparing = options.isolated
    ? undefined
    : seams.beforeLaunch?.(service, team, r, options.orderId)
        .catch((error: unknown) => {
          console.warn(`vault: variables not brought up to date before a launch: ${(error as Error).message}`);
        })
        .finally(() => took?.("variables", performance.now() - began));
  const reading = service.db.transaction(team, async (tx): Promise<Read> => {
    const [link] = await tx<{ runner: { problem?: string } | null; capabilities: string[]; link_id: string; connected: boolean }[]>`
      select runner, capabilities, link_id, connection_id is not null as connected from machine_links where machine_id = ${m}`;
    let usage: Read["usage"];
    if (options.usageTags ?? await usageTagsEnabled(tx, usageBot)) {
      if (!link?.connected) throw ExecutorError.notConnected(m);
      if (lacking(CAP_USAGE_TAGS, link)) throw ExecutorError.failed(m, "launch", "Update fleetd on this computer before starting a session with model usage tags.");
      usage = { botId: usageBot.projectId, linkId: Number(link.link_id) };
    }
    const missing = options.exactReview || options.chip ? "assigned model cannot start" : "the runner's own runs";
    const expected = options.switchProfile;
    const chosen = expected ? await seams.chosen?.(tx, input.profile) : await readOr(tx, `the profiles were not read; ${missing} (${input.profile})`, async () => seams.chosen?.(tx, input.profile), undefined);
    if (options.chip && (!chosen || chosen.model !== options.chip.model || chosen.effort !== options.chip.effort || speedOf(chosen) !== options.chip.speed)) {
      throw ExecutorError.failed(m, "launch", "The selected profile no longer matches the person's model chip.");
    }
    if (options.chip && !options.exactReview && lacking(CAP_EXACT_MODEL, link ?? { capabilities: [] })) {
      throw ExecutorError.failed(m, "launch", "Update the node before starting an agent with a model chip.");
    }
    if (options.exactReview) {
      if (!options.model || chosen?.model !== options.model[0] || chosen.effort !== options.model[1] || speedOf(chosen) !== options.reviewSpeed) {
        throw ExecutorError.failed(m, "launch", "The assigned review model or effort is no longer available at the selected speed on this computer.");
      }
      if (lacking(CAP_EXACT_REVIEW, link ?? { capabilities: [] })) throw ExecutorError.failed(m, "launch", "Update the node before starting an assigned review.");
    }
    // Never launch the runner default for an unread, deleted, edited or refused lead profile.
    if (expected && (!chosen?.model || chosen.profile !== expected.name || chosen.model !== expected.model || chosen.effort !== expected.effort || chosen.fast !== expected.fast || chosen.ultrafast !== expected.ultrafast)) {
      throw ExecutorError.failed(m, "launch", "The selected lead model changed or was refused. Check Settings › AI & models and choose an available model.");
    }
    const mcp = options.mcp ?? (options.mcpRole !== undefined ? await readOr(tx, `MCP servers of ${bot.projectId} not read`, async () => seams.mcp?.(tx, bot, m, usageBot, await mailOrder(tx, options.orderId)), undefined) : undefined);
    // The hub skills a launch in the node project carries: the checkout's holders' first, then its own. Their
    // rows here, their files from the store below. An isolated check uses no skills or bot folder files.
    const skills = options.isolated
      ? []
      : await readOr(tx, `skills of ${bot.projectId} not read`, async () => skillsToCarry(tx, [...(await repos.holders(tx, bot)).map((h) => h.project), bot]), []);
    // On Antigravity's or OpenAI's model, that provider's account it runs on (the hub's rule): its order's
    // starter's choice, else the workspace's. Read in the launch's transaction, so a failed read fails the launch. One
    // with none set up launches with none: the machine's own sign-in on a computer of the team's.
    // A reviewer or checker can override the profile. Choose the account for the model launchCall actually sends.
    const requested = options.model?.[0] ?? chosen?.model;
    const provider = requested !== undefined ? providerOfModel(requested) : undefined;
    // On a model of an endpoint the team added: what its launch carries of it, and no one's account. One that is gone,
    // or whose key isn't on the machine, launches on nothing else.
    const connection = await launchConnection(tx, requested, m);
    if (connection !== undefined && "message" in connection) throw ExecutorError.failed(m, "launch", connection.message, connection.fix);
    const model = provider !== undefined ? await providerAccount(tx, provider, options.orderId, m, options.payer) : undefined;
    // Refused only because the machine's link went since the start's check: whoever asked waits for it.
    if (model !== undefined && "message" in model && !(await machineLink(tx, m))?.linked) throw ExecutorError.notConnected(m);
    // Work on a person's own plan goes on on the workspace's key once the plan hits its limit, where the key is theirs
    // and held on the machine, and its node takes the switch (the hub's launch): read here, as the account is. Unread,
    // the session stops at the limit as before.
    const plan = model !== undefined && !("message" in model) ? model.account : provider || connection ? undefined : options.claudeAccount;
    if (plan?.kind === "person" && plan.accountId && !link?.capabilities.includes(CAP_ACCOUNT_SLOTS)) {
      throw new Waits("Update fleetd on this computer to run work on this account.");
    }
    const fallback =
      plan?.kind === "person" && !isGrokBeta(requested ?? "") && (link?.capabilities ?? []).includes(CAP_KEY_FALLBACK)
        ? await readOr(tx, "whether the workspace's key takes over at the plan's limit was not read", () => keyFallback(tx, provider, plan.personId, m), false)
        : false;
    return {
      runner: link?.runner ?? null,
      capabilities: link?.capabilities ?? [],
      usage,
      ...(chosen ? { chosen } : {}),
      skills,
      ...(mcp ? { mcp } : {}),
      ...(model ? { model } : {}),
      ...(connection ? { connection } : {}),
      ...(fallback ? { keyFallback: true as const } : {}),
    };
  }).finally(() => took?.("settings", performance.now() - began));
  // Both end before a refused launch answers: nothing of it goes on behind the next try.
  await Promise.allSettled([reading, preparing]);
  const got = await reading;
  since = performance.now();
  if (got.model !== undefined && "message" in got.model) throw ExecutorError.failed(m, "launch", got.model.message, got.model.fix);
  const modelAccount = got.model !== undefined && !("message" in got.model) ? got.model : undefined;
  const selected = options.model?.[0] ?? got.chosen?.model;
  if (selected && isGrokBeta(selected) && (!modelAccount || !await grokBetaAllowed(service, team, modelAccount.account))) {
    throw ExecutorError.failed(m, "launch", noGrokBeta(modelAccount?.account));
  }
  if (offClaude(selected)) options = { ...options, claudeAccount: undefined, modelAccount };
  else if (modelAccount) options = { ...options, modelAccount };
  if (got.keyFallback) options = { ...options, keyFallback: true };
  const problem = got.runner?.problem;
  if (problem !== undefined && got.connection === undefined && options.claudeAccount === undefined && options.modelAccount === undefined) throw ExecutorError.failed(m, "launch", problem);
  // The skills' files, from the store with no transaction open: the pooler's connections never wait on it.
  let skills: SkillBundle[] = [];
  if (!options.isolated && got.skills.length > 0) {
    try {
      skills = await skillBundles(objects(service, team), got.skills);
    } catch (error) {
      console.warn(`skills of ${r.projectId} not read: ${(error as Error).message}`);
    }
  }
  const can = (cap: string) => got.capabilities.includes(cap);
  const title = input.title?.trim() ? input.title.trim() : jsPrefix(input.prompt.trim().split("\n")[0] ?? "", 80);
  let rules: SessionRules = { allow: [], deny: [] };
  // An isolated check runs apart from the bot's folder with no tools at all: never read the bot's policy file.
  if (seams.toolRules && !options.isolated) {
    try {
      rules = await seams.toolRules(service, team, r);
    } catch (error) {
      // The hub refuses an offline machine's launch before it reads the file; here the read is what finds it out.
      if (error instanceof ToolError && error.code === "machine_offline") throw ExecutorError.notConnected(m);
      // The node said why it can't read the file and what to do: that, as it said it, is why the launch is refused.
      if (error instanceof PolicyUnread) throw new ExecutorError("node_failed", m, error.message, { operation: "launch", nodeMessage: error.message, ...(error.fix === undefined ? {} : { fix: error.fix }) });
      throw ExecutorError.failed(m, "launch", `the bot's policy file was not read: ${(error as Error).message}`);
    }
  }
  part("skills and rules");
  // A lead of a bot that asks: its connections go with its launch (`SessionLaunch.asking`; the hub's launch reads them
  // here, this service with the lead's row, ../../leads/start.ts), never with one held to its own tools (`launchCall`).
  if (options.asking?.length) rules = { ...rules, asking: options.asking };
  const chosen = got.chosen && !options.switchProfile && !options.exactReview && !options.chip && !can(CAP_PROFILE_NAMES) ? oldNodeLaunch(got.chosen) : got.chosen;
  const system = input.systemPrompt?.trimEnd();
  let systemPrompt: string | undefined;
  let prompt = input.prompt;
  if (system) {
    if (can(CAP_SYSTEM_PROMPT)) systemPrompt = system;
    else prompt = `${system}\n\n${input.prompt}`;
  }
  if (prompt === "") throw ExecutorError.failed(m, "launch", "the prompt is empty");
  const prepared = await preparing;
  if (prepared === false && m !== RUNNER_ID) throw new Waits("Waiting for the checkout's vault variables to finish updating");
  // For a bot running away from its home machine on fleetd's computers, `beforeLaunch` may have just sealed its MCP
  // server secrets onto `hosted` (`toHosted`): re-read `mcp` so `forSession` includes them on the first launch.
  const mcp =
    m === RUNNER_ID && bot.machineId !== m && options.mcp === undefined && options.mcpRole !== undefined
      ? await service.db.transaction(team, (tx) => readOr(tx, `MCP servers of ${bot.projectId} not read`, async () => seams.mcp?.(tx, bot, m, usageBot, await mailOrder(tx, options.orderId)), got.mcp))
      : got.mcp;
  const call = launchCall(m, input, options, { title, runner: "claude", chosen, rules, skills, mcp, prompt, systemPrompt, ...(got.connection ? { connection: got.connection } : {}) });
  if (got.usage) call.usageBotId = got.usage.botId;
  // Recorded before the session runs, so its first limit already counts against its account: another provider's
  // (`google:…`) for a session on its model, which runs on no Claude account, or the added endpoint's (`@…:local`).
  const account = call.connection ? endpointKey(call.model) : call.modelAccount ? modelAccountKey(call.modelAccount.provider, call.modelAccount.account) : call.claudeAccount && accountKey(call.claudeAccount);
  const linkedTask = options.isTask === true && m !== RUNNER_ID;
  if (linkedTask || account !== undefined) {
    try {
      await service.db.transaction(team, async (tx) => {
        if (linkedTask) {
          if (!await reserveThreadAccount(tx, m, call.sessionId, account)) throw new ToolError("forbidden", "This session was already requested on a different account.");
        } else if (account !== undefined) await setThreadAccountKey(tx, m, call.sessionId, account);
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw ExecutorError.failed(m, "launch", `the thread's Claude account was not recorded: ${(error as Error).message}`);
    }
  }
  const held = await options.beforeDispatch?.(call.modelAccount?.account ?? call.claudeAccount);
  if (held) {
    call.prompt += `\n\n${held.text}`;
    if (held.steer) call.steer = { ...held.steer, text: held.text };
  }
  part("account");
  const out = await executors(service).callPatient(team, m, "launch", { op: "launch", ...call, ...(input.leadGroup ? { leadGroup: input.leadGroup } : {}) }, LAUNCH_TIMEOUT_MS, { linkId: got.usage?.linkId });
  part("computer");
  if (options.exactReview && (out.kind !== "launched" || out.summary.model !== call.model || out.summary.effort !== call.effort)) {
    throw ExecutorError.failed(m, "launch", "The reviewer did not confirm the assigned model and effort.");
  }
  if (options.chip && (out.kind !== "launched" || out.summary.model !== call.model || out.summary.effort !== call.effort || out.summary.modelRefused)) {
    throw ExecutorError.failed(m, "launch", "The agent did not confirm the assigned model and effort.");
  }
  if (options.switchProfile && (out.kind !== "launched" || out.summary.sessionId !== call.sessionId || out.summary.model !== call.model || (out.summary.leadModel !== undefined && out.summary.leadModel !== call.model) || out.summary.modelRefused || out.summary.effort !== call.effort || out.summary.status === "failed")) {
    await executors(service).call(team, m, "stop", { op: "stop", sessionId: call.sessionId, removeWorktree: false }, READ_TIMEOUT_MS);
    throw ExecutorError.failed(m, "launch", "The computer did not start the selected lead model. Check its provider or choose another model.");
  }
  if (!options.isolated) {
    try {
      await service.db.transaction(team, async (tx) => seams.injected?.(tx, bot, options.orderId, call.sessionId, m));
    } catch (error) {
      console.warn(`vault: a launch's inject row not written: ${(error as Error).message}`);
    }
    part("record");
  }
  return { threadId: call.sessionId, ...(out.kind === "launched" && out.base ? { base: out.base } : {}) };
}

/** The bot whose agent's thread this is, when it is on fleetd's computers for a bot on a computer of the team's: its
 * task's thread, a task not ended (its slot there, held again to go on, has no thread yet). */
async function spilledOn(tx: Tx, r: ThreadRef): Promise<string | undefined> {
  if (r.machineId !== RUNNER_ID) return undefined;
  const [row] = await tx<{ project_id: string }[]>`select project_id from tasks where thread_id = ${r.threadId} and machine_id <> ${RUNNER_ID}
    and data #>> '{threadRef,machineId}' = ${RUNNER_ID} and state not in ('done', 'failed', 'cancelled') limit 1`;
  return row?.project_id;
}

/** Whether a new mail started the order: its agents get no connection but fleetd's own Google one. */
async function mailOrder(tx: Tx, orderId: string | undefined): Promise<boolean> {
  if (orderId === undefined) return false;
  return (await tx`select 1 from workstreams where n = ${numberOf("W", orderId) ?? 0} and from_mail`).length > 0;
}

/** The MCP servers an agent's thread gets now, for a task's thread: those its launch read (`found().mcp`), as they
 * are by now. Its bot's on the machine it runs on when that is fleetd's computers for a bot elsewhere, else its
 * checkout's there, its bot's own or its other repo's (../launch.ts `checkoutOf`). Its session keeps them for its
 * next start (the node's `#refreshMcp`, or hosted session sends). What they ask for is
 * its bot's setting wherever it works, as at its launch. None for a lead's or any other thread. */
async function agentMcp(service: Service, tx: Tx, r: ThreadRef): Promise<McpSessionConfig | undefined> {
  const [task] = await tx<{ machine_id: string; project_id: string; order_id: string; repo: string | null }[]>`select machine_id, project_id, workstream_id as order_id, data ->> 'repoId' as repo from tasks
    where thread_id = ${r.threadId} and data #>> '{threadRef,machineId}' = ${r.machineId} limit 1`;
  if (!task) return undefined;
  const bot = { machineId: task.machine_id, projectId: task.project_id };
  const mail = await mailOrder(tx, task.order_id);
  if (bot.machineId !== r.machineId) return found(service).mcp?.(tx, bot, r.machineId, bot, mail);
  const checkout = task.repo === null ? undefined : (await repos.get(tx, task.repo))?.repo.checkout;
  return found(service).mcp?.(tx, { machineId: r.machineId, projectId: (checkout ?? bot).projectId }, r.machineId, bot, mail);
}

export { sendRunId };

/** `steer`: sent as that steer's run, with its riders. `patient` false: one try of READ_TIMEOUT_MS, never PATIENCE_MS. */
export type SendOptions = { mode?: SendMode; steer?: string; riders?: string[]; patient?: boolean; monitorRunId?: string };

/**
 * Sends `message` to the thread as a run of its own; that run, and whether it waits behind the one under way. Waits
 * on the machine, so the caller holds no transaction. Throws an ExecutorError: `not_connected` when the machine is
 * offline.
 */
export async function send(service: Service, team: string, r: ThreadRef, message: string, clientRequestId: string, options: SendOptions = {}): Promise<{ runId: string; queued: boolean }> {
  if (message === "") throw ExecutorError.failed(r.machineId, "send", "the message is empty");
  const runId = options.monitorRunId ?? sendRunId(r, clientRequestId);
  const turn = await service.db.transaction(team, tx => directTurn(tx, r, clientRequestId.startsWith("fleetd-usage:")));
  if (turn.wait) throw new Waits(turn.wait);
  // Where the slot board placed a task's run, and at what size: the node starts its claude there if none runs.
  const [place, size, spilled] = await service.db
    .transaction(team, (tx) => Promise.all([placeOfThread(tx, r.machineId, r.threadId), sizeOfThread(tx, r.machineId, r.threadId), spilledOn(tx, r)]))
    .catch(() => [undefined, undefined, undefined] as const);
  // An agent that spilled onto fleetd's computers goes on there with its bot's variables brought there first, as at
  // its launch: they went back once its bot had no work there.
  if (spilled !== undefined) {
    try {
      await found(service).beforeLaunch?.(service, team, { machineId: r.machineId, projectId: spilled }, undefined);
    } catch (error) {
      console.warn(`vault: variables not brought up to date before a spilled agent's run: ${(error as Error).message}`);
    }
  }
  // Not read: the session goes on with the servers it has.
  const mcp = await service.db.transaction(team, (tx) => agentMcp(service, tx, r)).catch((error: unknown) => {
    console.warn(`MCP servers of the agent's thread ${r.threadId} not read: ${(error as Error).message}`);
    return undefined;
  });
  const ex = executors(service);
  // A busy node may take a while to take it: a patient send goes again until it answers (the node dedupes on runId).
  const out = await (options.patient === false ? ex.call.bind(ex) : ex.callPatient.bind(ex))(
    team,
    r.machineId,
    "send",
    {
      op: "send",
      ...turn.send,
      sessionId: r.threadId,
      runId,
      text: message,
      ...(options.mode !== undefined && options.mode !== "plain" ? { mode: options.mode } : {}),
      ...(options.steer !== undefined ? { steer: { id: options.steer, ...(options.riders?.length ? { riders: options.riders } : {}) } } : {}),
      ...(place !== undefined ? { place } : {}),
      ...(r.machineId === RUNNER_ID && size !== undefined ? { size } : {}),
      ...(mcp ? { mcp } : {}),
    },
    READ_TIMEOUT_MS,
  );
  return out.kind === "sent" ? { runId: out.runId, queued: out.queued } : { runId, queued: false };
}

/** The provider's account a session of `order` (none: a lead's, or work nobody started) runs on, on `m`: none when
 * none is set up, why not when its account can't run it there. */
async function providerAccount(tx: Tx, provider: OtherProvider, order: string | undefined, m: string, payer?: LaunchOptions["payer"]): Promise<ModelAccount | Refused | undefined> {
  const got = order !== undefined ? await forTask(tx, provider, order, m) : await forLead(tx, provider, m, payer);
  return got === undefined || "message" in got ? got : { provider, account: got };
}
