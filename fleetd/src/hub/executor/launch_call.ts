// A session's launch as the node gets it, without the hub (sessions.ts reads what goes in it and sends it): the
// launch's input and options, a project's tool rules, a profile as an older node reads it, and the call itself.
import type { Whose } from "../claude_accounts/setup.ts";
import { companyOf } from "../../shared/ai_models.ts";
import type { ClaudeAccount, Effort, MachineId, ModelChip, PersonId, ProjectRef, WorktreeSetup } from "../../shared/contracts.ts";
import type {
  AskingServer,
  McpAgentRole,
  McpSessionConfig,
  ModelAccount,
  RuntimeMode,
  SessionLaunch,
  SessionRole,
  SessionWorkspace,
  SkillBundle,
} from "../../shared/sessions.ts";
import type { SessionConnection } from "../../shared/connections.ts";
import { nearestBelow } from "../../shared/efforts.ts";
import type { Chosen } from "../projects/chosen.ts";
import { uuidFrom } from "./ids.ts";

export type LaunchInput = {
  leadGroup?: string;
  projectId: string;
  prompt: string;
  /** The session's standing rules, kept out of `prompt` so a compaction never summarizes them. */
  systemPrompt?: string;
  /** The profile's name; one gone since runs on the default. */
  profile: string;
  runtimeMode: RuntimeMode;
  title?: string;
  /** The session and run ids derive from it, so a retried launch returns the same thread. */
  clientRequestId: string;
  beforeDispatch?: () => () => void;
  /** Starts the session with no run: `prompt` goes in with its first send (SessionLaunch.ahead). */
  ahead?: boolean;
  /** Replaces a lead that stays until this one's process started (SessionLaunch.confirmStart). */
  switching?: boolean;
  /** Resumes the copy of a lead's session staged on the node for this launch's session (SessionLaunch.restore): a lead
   * moved to another computer, or back, carries on mid-conversation. */
  restore?: boolean;
};

export type LaunchOptions = {
  chip?: ModelChip;
  /** A lead launch takes its model and speed from the same snapshot as its prompt, even across a profile edit. */
  leadChoice?: Chosen;
  /** The receipt tag for held messages in a fresh worker's prompt. */
  steer?: SessionLaunch["steer"];
  /** Default: the project root. */
  workspace?: SessionWorkspace;
  role?: SessionRole;
  mcpRole?: McpAgentRole;
  gitTools?: SessionLaunch["gitTools"];
  orderId?: string;
  /** SessionLaunch.repoAccess. */
  repoAccess?: "read";
  setup?: WorktreeSetup;
  /** These tools and no other, in place of the project's own allow rules. */
  onlyTools?: string[];
  /** These MCP servers instead of `mcpRole`'s, kept for the thread's life. */
  mcp?: McpSessionConfig;
  claudeAccount?: ClaudeAccount;
  /** The account a session on a provider beside Claude runs on (model_accounts): Google's, for Antigravity. */
  modelAccount?: ModelAccount;
  /** Whose a lead's first turn is (leads/payer.ts): on a provider beside Claude, its account is theirs. */
  payer?: Whose;
  /** SessionLaunch.keyFallback. */
  keyFallback?: boolean;
  onepassword?: PersonId;
  isolated?: boolean;
  /** Where the slot board placed it: its machine's own slots ("local"), or a hosted provider's box. */
  place?: string;
  computer?: SessionLaunch["computer"];
  size?: { cpu: number; memGb: number };
  fresh?: boolean;
  /** This model and effort in place of the profile's. */
  model?: [string, Effort];
  /** Never substitute the model or effort for a train-assigned review. */
  exactReview?: true;
  /** Canonical bot ProjectRef when the session runs on a different machine than `projectRef.machineId`. */
  projectRef?: ProjectRef;
  usageProjectRef?: ProjectRef;
  /** SessionLaunch.desktopStart. */
  desktopStart?: string;
};

/** What a project's policy file says about its sessions' claude: `tools.allow` and `tools.deny`. `asking`: a lead's
 * connections, on a bot whose "Ask me before it acts" asks (integrations/policy.ts `leadAsking`); none otherwise. */
export type SessionRules = { allow: string[]; deny: string[]; asking?: AskingServer[] };

/** What a node from before named profiles reads: `high` or `medium`, an effort it knows, no fast mode. */
export const oldNodeLaunch = ({ ultrafast: _, ...c }: Chosen): Chosen => ({
  ...c,
  profile: c.profile === "medium" ? "medium" : "high",
  effort: c.effort === "xhigh" ? "high" : c.effort,
  fast: false,
});

/** What a launch read before it builds its call: the title, runner, profile, tool rules, skills, MCP servers and prompts. */
export type LaunchGot = {
  title: string;
  runner: SessionLaunch["runner"];
  chosen?: Chosen;
  rules: SessionRules;
  skills: SkillBundle[];
  mcp?: McpSessionConfig;
  prompt: string;
  systemPrompt?: string;
  /** The added endpoint the model is on. */
  connection?: SessionConnection;
};

/** The first run of this launch; subsequent sends use `sendRunId`. */
export const launchRunId = (machine: MachineId, request: string) => uuidFrom(`run\n${machine}\n${request}`);

/** Shared with the task handoff so its tags are bound before a fast node can send a receipt. */
export function launchIds(machineId: MachineId, clientRequestId: string) {
  return { sessionId: uuidFrom(`session\n${machineId}\n${clientRequestId}`), runId: launchRunId(machineId, clientRequestId) };
}

/** The node's `launch` call (`session_start`) for `input` on `m`, from what the launch read (`got`). */
export function launchCall(m: MachineId, input: LaunchInput, options: LaunchOptions, got: LaunchGot): SessionLaunch {
  const { title, runner, chosen, rules, skills, mcp, prompt, systemPrompt } = got;
  const { sessionId, runId } = launchIds(m, input.clientRequestId);
  const model = options.model?.[0] ?? chosen?.model;
  const asked = options.model?.[1] ?? chosen?.effort;
  // An added endpoint's model takes the levels it has now, which a pick from before may not name.
  const effort = asked !== undefined && got.connection ? nearestBelow(got.connection.model.levels, asked) : asked;
  // A speed is the pick's: a launch on a model of its own (the approval checker's) runs at Standard, never at a paid
  // speed the bot's pick chose for another model.
  const speed = options.model === undefined || (options.exactReview && model === chosen?.model && asked === chosen?.effort) ? chosen : undefined;
  // Kept on the wire for older nodes that still read launch.helperModel for ANTHROPIC_DEFAULT_HAIKU_MODEL.
  const helperModel = model !== undefined && companyOf(model) === "claude" ? model : undefined;
  const call: SessionLaunch = {
    sessionId,
    ...(input.leadGroup ? { leadGroup: input.leadGroup } : {}),
    projectId: input.projectId,
    title,
    runner,
    profile: chosen?.profile ?? input.profile,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(options.exactReview ? { exactReview: true as const } : {}),
    ...(options.chip && !options.exactReview ? { exactModel: true as const } : {}),
    // An Ultrafast launch carries `fast` too, so a node from before speeds runs it in Fast; on a person's ChatGPT
    // sign-in it runs in Fast (Codex sends Ultrafast only on an OpenAI API key).
    ...(speed?.fast || speed?.ultrafast ? { fast: true } : {}),
    ...(speed?.ultrafast && options.modelAccount?.account.kind !== "person" ? { ultrafast: true } : {}),
    ...(helperModel !== undefined ? { helperModel } : {}),
    runtimeMode: input.runtimeMode,
    workspace: options.workspace ?? { type: "root" },
    prompt,
    ...(input.ahead ? { ahead: true, ...(input.switching ? { confirmStart: true as const } : {}) } : {}),
    ...(input.restore ? { restore: true as const } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    runId,
    ...(options.steer ? { steer: options.steer } : {}),
    allowedTools: options.onlyTools ?? rules.allow,
    disallowedTools: rules.deny,
    ...(options.onlyTools !== undefined ? { allowedOnly: true } : {}),
    ...(options.onlyTools === undefined && rules.asking?.length ? { asking: rules.asking } : {}),
    role: options.role ?? "plain",
    ...(options.gitTools ? { gitTools: options.gitTools } : {}),
    ...(options.mcpRole !== undefined ? { mcpRole: options.mcpRole } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(options.orderId !== undefined ? { orderId: options.orderId } : {}),
    ...(options.orderId !== undefined && options.repoAccess === "read" ? { repoAccess: "read" as const } : {}),
    ...(options.setup !== undefined ? { setup: options.setup } : {}),
    ...(options.claudeAccount !== undefined ? { claudeAccount: options.claudeAccount } : {}),
    ...(options.modelAccount !== undefined ? { modelAccount: options.modelAccount } : {}),
    ...(got.connection !== undefined ? { connection: got.connection } : {}),
    ...(options.keyFallback ? { keyFallback: true as const } : {}),
    ...(options.onepassword !== undefined ? { onepassword: options.onepassword } : {}),
    ...(options.place !== undefined ? { place: options.place } : {}),
    ...(options.computer !== undefined ? { computer: options.computer } : {}),
    ...(options.size !== undefined ? { size: options.size } : {}),
    ...(options.fresh ? { fresh: true } : {}),
    ...(options.isolated ? { isolated: true } : {}),
    ...(options.desktopStart !== undefined ? { desktopStart: options.desktopStart } : {}),
  };
  return call;
}
