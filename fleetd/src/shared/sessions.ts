// Node sessions: how the hub drives the agent sessions `fleetd node` runs, over the node link. A typed mirror of
// crates/fleetd-contracts/src/sessions.rs and the session-side frames of node_link.rs (D346), with the same names
// and the same serde shapes: internally tagged enums are unions on their tag (`op`, `type`, `kind`), a newtype
// variant's fields sit beside its tag, `Option` fields are optional, and `#[serde(default)]` fields may be absent.
// Those Rust types aren't rendered to the TypeScript contracts, so this file is kept by hand: change it with
// sessions.rs, never apart from it. The hub's executor, the link and the node all import from here.
import type { ConnectionCall, ConnectionReply, SessionConnection } from "./connections.ts";
import type { ToolOptionsCall, ToolOptionsReply, ToolOptionsStart } from "./tool_options.ts";
import type { GitTools } from "./git_agent.ts";
import type {
  AiCompany,
  AttachmentMime,
  BoxPublicKey,
  BrowserSessionId,
  ClaudeAccount,
  ClaudeEndpoint,
  ClonePhase,
  DecidedBy,
  DeliveredHow,
  Effort,
  EnvValue,
  EnvVarName,
  EnvVarSet,
  McpRoles,
  McpServer,
  McpServerName,
  McpTestResult,
  McpTransport,
  McpValueName,
  OnePasswordCard,
  OpItemReference,
  PersonId,
  ProfileName,
  ProjectId,
  ProjectWorktrees,
  SealedSecret,
  SecretFingerprint,
  SkillName,
  SkillOrigin,
  StartFailed,
  StartStep,
  SteerId,
  SteerStage,
  ThreadId,
  Timestamp,
  VaultImportCandidate,
  VaultImportError,
  VaultKind,
  WorkstreamId,
  WorktreeSetup,
  ComputerImage,
} from "./contracts.ts";

// ---- Types sessions.rs uses from other contract modules that the rendered contracts don't carry. ----

/** model.rs `RuntimeMode`, kebab-case. */
export type RuntimeMode = "full-access" | "approval-required";

/** steer.rs `SteerTag`: the steer a send carries, and the ones riding along with it. */
export type SteerTag = { id: SteerId; riders?: SteerId[] };

/** steer.rs `SteerReceipt`: a steer's receipt moved. */
export type SteerReceipt = {
  sessionId: ThreadId;
  runId: string;
  steerId: SteerId;
  stage: SteerStage;
  /** Still queued on the node after host loss, to be carried by a recovery turn. Not a delivery. */
  heldForRecovery?: true;
  at: Timestamp;
  how?: DeliveredHow;
  stoppedTool?: string;
  seenAt?: Timestamp;
  messageId?: string;
  excerpt?: string;
  reason?: string;
};

/** mcp_servers.rs `McpAgentRole`. */
export type McpAgentRole = "lead" | "writer" | "reviewer";

/** mcp_servers.rs `McpField`. */
export type McpField = "env" | "header";

/** mcp_servers.rs `McpSecretScope`. */
export type McpSecretScope = { kind: "global" } | { kind: "project"; projectId: ProjectId };

/** mcp_servers.rs `McpSecretSet`. */
export type McpSecretSet = { field: McpField; name: McpValueName; sealed: SealedSecret };

/** mcp_servers.rs `McpSecretKey`. */
export type McpSecretKey = { field: McpField; name: McpValueName };

/** `bot_secrets_reseal`: `env` names the bot's variables, `mcp` its servers' typed keys (a workspace-wide server's,
 * `global`, or this bot's own); `deliveryId` is the workspace's, echoed and logged. */
export type BotSecretsReseal = {
  projectId: ProjectId;
  to: BoxPublicKey;
  deliveryId: string;
  env?: EnvVarName[];
  mcp?: McpSecretRef[];
};
/** One typed MCP key, by its server and name. */
export type McpSecretRef = { scope: McpSecretScope; server: McpServerName; field: McpField; name: McpValueName };
/** Each named item sealed to the box key, in the shapes `project_env` and `mcp_secrets` take on the box. */
export type BotSecretsResealed = {
  deliveryId: string;
  env: { name: EnvVarName; kind: "secret" | "plain"; sealed: SealedSecret; fingerprint: SecretFingerprint }[];
  mcp: (McpSecretRef & { sealed: SealedSecret; fingerprint: SecretFingerprint })[];
};

/** mcp_servers.rs `McpSecretSaved`. */
export type McpSecretSaved = { field: McpField; name: McpValueName; fingerprint: SecretFingerprint };

/** mcp_servers.rs `McpSessionValue`. */
export type McpSessionValue = { kind: "plain"; name: McpValueName; value: EnvValue } | { kind: "secret"; name: McpValueName };

/** mcp_servers.rs `McpSessionServer`. */
export type McpSessionServer = {
  name: McpServerName;
  secrets: McpSecretScope;
  roles: McpRoles;
  transport: McpTransport;
  env?: McpSessionValue[];
  headers?: McpSessionValue[];
  /** It signs in with OAuth: the session reaches it through `fleetd mcp-relay`, which takes its current token from
   * the node at each request, never from the session's `mcp.json`. */
  oauth?: boolean;
  /** The hub reaches it, not this machine: `fleetd mcp-relay` answers from fleetd's fixed tools for it and hands each
   * call to the hub (`google_tool`). */
  provider?: string;
  /** With `provider`: the address it is signed in with, which the relay's tools name, so an agent with several tells
   * them apart. */
  account?: string;
  /** Its URL is on the team's tailnet: a machine that isn't on it reaches it through `fleetd mcp-relay`, which dials
   * through the hub's Tailscale route (shared/tailnet.ts DIAL_PATH). A machine on the tailnet reaches it directly. */
  tailnet?: boolean;
};

/**
 * A lead's connection, as its calls are judged (hub/integrations/policy.ts `verdict`): its name, whether it is one of
 * fleetd's own (`provider`), and the reads its person marked (`integration`); one with neither is a custom
 * connection. A treg account is marked by its address at launch, without passing the address to the hook.
 */
export type AskingServer = Pick<McpServer, "name" | "provider" | "integration"> & { treg?: true };

/** mcp_servers.rs `McpSessionConfig`. `asking`: the names of `servers` that are custom connections, given only for a
 * bot whose "Ask me before it acts" is Every send or When unsure: what its writers and reviewers leave to its lead
 * (node/lead_only.ts). Absent on Never, and for a bot with no custom connection. */
export type McpSessionConfig = { userServers: boolean; servers?: McpSessionServer[]; asking?: McpServerName[] };

/** `config` for a session its launch keeps to the tools `only` (a review's screen check): the servers the list names,
 * by a tool (`mcp__acme__search`) or whole (`mcp__acme`), and none of the machine's own or the folder's
 * (`userServers`). Keep the exact sources of a watcher's reads: a name can itself contain `__`. */
export function keptTo(config: McpSessionConfig, only: readonly string[], sources?: readonly { name: string }[]): McpSessionConfig {
  const named = (name: string) => (!sources || sources.some((s) => s.name === name)) &&
    only.some((tool) => tool === `mcp__${name}` || tool.startsWith(`mcp__${name}__`));
  const servers = (config.servers ?? []).filter((s) => named(s.name));
  const asking = config.asking?.filter(named);
  return { userServers: false, servers, ...(asking?.length ? { asking } : {}) };
}

/** skills.rs `SkillFile`. */
export type SkillFile = { path: string; text: string };

/** skills.rs `SkillBundle`. */
export type SkillBundle = { name: SkillName; origin: SkillOrigin; files: SkillFile[] };

/** skills.rs `RepoSkill`. */
export type RepoSkill = { name: SkillName; origin: SkillOrigin; description: string; path: string };

/** claude_accounts.rs `ClaudeSecretSet`. */
export type ClaudeSecretSet = { sealed?: SealedSecret; endpoint?: ClaudeEndpoint };

/** project_settings.rs `EnvSecretSaved`. */
export type EnvSecretSaved = { name: EnvVarName; fingerprint: SecretFingerprint };

// ---- sessions.rs ----

/** Which agent runtime runs a session. */
export type RunnerKind = "claude";

/** Where a session works. */
export type SessionWorkspace =
  /** The project's workspace root (leads). */
  | { type: "root" }
  /** A new git worktree on a new branch, one per writer. `fromSession`: a session of the same branch this one takes over. */
  | { type: "worktree"; baseRef: string; branch: string; fromSession?: ThreadId; stopAutoPush?: boolean }
  /** A detached worktree of its own, for a read or review task: at a fresh fetch of `baseRef`, or `pr`'s head. */
  | { type: "detached"; baseRef: string; pr?: string; head?: string };

/** A session's place among fleetd's agents, which decides the MCP tools it gets. */
export type SessionRole = "plain" | "lead" | "worker" | "assistant";

/** Hub -> node: start a session and its first run. Idempotent on `sessionId`. */
export type SessionLaunch = {
  gitTools?: GitTools;
  leadGroup?: string;
  sessionId: ThreadId;
  projectId: ProjectId;
  usageBotId?: ProjectId;
  title?: string;
  runner?: RunnerKind;
  profile?: ProfileName;
  model?: string;
  effort?: Effort;
  /** CAP_EXACT_REVIEW: require this model and effort on every start and resume. */
  exactReview?: true;
  exactModel?: true;
  /** Fast: Claude Code's fast mode, OpenAI's Fast service tier. Also set with `ultrafast`, for nodes from before it. */
  fast?: boolean;
  /** OpenAI's Ultrafast service tier; `fast` is set too. */
  ultrafast?: boolean;
  /** Older nodes read this for ANTHROPIC_DEFAULT_HAIKU_MODEL; newer nodes follow `model` directly. */
  helperModel?: string;
  runtimeMode: RuntimeMode;
  workspace: SessionWorkspace;
  /** The first user message. */
  prompt: string;
  /** Starts claude now with no run: `prompt` goes in ahead of the session's first send (a new bot's lead, started as
   * the bot is made so its first message finds it ready). Only nodes listing CAP_LAUNCH_AHEAD get it. */
  ahead?: boolean;
  /** With `ahead`: answers once claude's process started, and refuses when it can't (a switch keeps the old lead until
   * then). Only nodes listing CAP_CONFIRM_START get it. */
  confirmStart?: true;
  /** The session's standing rules; only nodes listing CAP_SYSTEM_PROMPT get it. */
  systemPrompt?: string;
  /** The first run's id. */
  runId: string;
  /** A fresh worker's handoff includes messages held for this run. */
  steer?: SteerTag;
  allowedTools?: string[];
  disallowedTools?: string[];
  allowedOnly?: boolean;
  /**
   * A lead of a bot whose "Ask me before it acts" is Every send or When unsure: every connection it has. Its claude is
   * told to ask for each one's tools above whatever allows them, a settings file in its folder included
   * (integrations/policy.ts `askRules`), and its own computer answers the calls that don't ask where they are asked
   * for (`runsUnasked`). Absent on Never, for a lead with no connection, and for every other session: a node from
   * before it starts the lead as it always did.
   */
  asking?: AskingServer[];
  role?: SessionRole;
  mcpRole?: McpAgentRole;
  mcp?: McpSessionConfig;
  skills?: SkillBundle[];
  orderId?: WorkstreamId;
  /**
   * A session of an order's task that only reads or reviews: its `GH_TOKEN` and `FLEETD_GIT_TOKEN` are the order's
   * read tokens, never its writer's (./repo_access.ts). Only for nodes listing CAP_REPO_ACCESS; absent: the order's
   * variables as a writer reads them.
   */
  repoAccess?: "read";
  setup?: WorktreeSetup;
  claudeAccount?: ClaudeAccount;
  /** The account a session on another provider's model (Antigravity's) runs on, as the hub chose it for whose work it
   * is (hub/model_accounts); absent: the node's own way (the bot's key, the team's key, the machine's sign-in). Only
   * nodes listing CAP_MODEL_ACCOUNTS get it. */
  modelAccount?: ModelAccount;
  /** The endpoint and model the session runs on when `model` names an added endpoint's (`@<connection id>/…`). Only
   * nodes listing CAP_CONNECTIONS and CAP_OPENCODE get such a launch. */
  connection?: SessionConnection;
  /** The session runs on a person's own plan (`claudeAccount` or `modelAccount` a person's) and the workspace's key is
   * theirs to use on this machine: a turn that hits the plan's usage limit goes on on the key, in the same session.
   * Only nodes listing CAP_KEY_FALLBACK get it. */
  keyFallback?: true;
  onepassword?: PersonId;
  isolated?: boolean;
  /** Where the hub's slot board placed it: "local", or the hosted provider whose box it runs in (node/place). */
  place?: string;
  /** Resumes the copy of a lead's session staged for this id (`session_restore`) rather than start a conversation:
   * the moved lead carries on mid-conversation. Refused when none is staged. Only nodes listing CAP_SESSION_RESTORE
   * get it. */
  restore?: true;
  size?: { cpu: number; memGb: number };
  fresh?: boolean;
  /** A command this machine runs in the session's worktree, on the Linux desktop the session's agent opens, as the
   * desktop opens: the app a screen check tries (hub/reviews/screens.ts), shown to an agent that has no shell. A node
   * before it ignores it, and its agent finds no app there. */
  desktopStart?: string;
};

/** A launch's account on a provider beside Claude (`google`: Antigravity): `hub` the workspace's key for it (Google: the
 * team's Gemini key), `person` that person's own sign-in, kept on the node by `model_signin`. */
export type ModelAccount = { provider: string; account: ClaudeAccount };

/** SessionSummary.keyFallback. `why`: `signed_out` when the person's sign-in was removed rather than their plan at its
 * limit; absent: the limit. */
export type KeyFallback = { provider: string; personId: PersonId; at: Timestamp; why?: "signed_out" };

/** A person's or policy's answer to a tool permission prompt. */
export type PermissionDecision = { behavior: "allow"; updatedInput?: unknown } | { behavior: "deny"; message: string };

/** How a send reaches a session whose turn is running. */
export type SendMode = "plain" | "boundary" | "now";

export type GrokSignin = { personId: string; fingerprint: string };
export type GrokBeta = { access: boolean; expiresAtMs: number };

/** Hub -> node operations (sessions.rs `SessionCall`), tagged by `op`. */
export type SessionCall =
  | { op: "project_upsert"; projectId: ProjectId; title: string; workspaceRoot: string }
  | { op: "project_remove"; projectId: ProjectId; removeWorktrees?: boolean; erase?: boolean; removeFolder?: boolean }
  | { op: "project_env"; projectId: ProjectId; set: EnvVarSet[]; remove: EnvVarName[] }
  | { op: "project_env_copy"; from: ProjectId; to: ProjectId }
  | { op: "mcp_secrets"; scope: McpSecretScope; server: McpServerName; set?: McpSecretSet[]; keep?: McpSecretKey[] }
  | { op: "mcp_test"; projectId?: ProjectId; server: McpSessionServer }
  | { op: "order_env_drop"; projectId: ProjectId; orderId: WorkstreamId; name?: EnvVarName; fingerprint?: SecretFingerprint }
  | { op: "claude_account_secret"; account: ClaudeAccount; set?: ClaudeSecretSet }
  /** The team's Gemini API key (and endpoint) for agents on Google: kept with `set`, forgotten without. */
  | { op: "gemini_key"; set?: ClaudeSecretSet }
  /** The account's secret sealed to `to`, another machine's box key: how the hub's runner gets it (hub/claude_accounts). */
  | { op: "claude_account_reseal"; account: ClaudeAccount; to: BoxPublicKey }
  /** The team's Gemini key, and a person's 1Password token, sealed to `to` the same way (hub/claude_accounts/spread.ts). */
  | { op: "gemini_key_reseal"; to: BoxPublicKey }
  /** The team's Gemini key this node holds, tried once against its endpoint's model list: answers `claude_account_tested`. */
  | { op: "gemini_key_test" }
  /** The workspace's OpenAI API key (and endpoint) for agents on OpenAI: kept with `set`, forgotten without. */
  | { op: "openai_key"; set?: ClaudeSecretSet }
  | { op: "xai_key"; set?: ClaudeSecretSet }
  /** An added endpoint's key and test (shared/connections.ts). */
  | ConnectionCall
  | ToolOptionsCall
  /** That key sealed to `to`, another machine's box key (hub/claude_accounts/spread.ts). */
  | { op: "openai_key_reseal"; to: BoxPublicKey }
  | { op: "xai_key_reseal"; to: BoxPublicKey }
  /** That key, tried once against its endpoint's model list: answers `claude_account_tested`. */
  | { op: "openai_key_test" }
  | { op: "xai_key_test" }
  | { op: "onepassword_token_reseal"; personId: PersonId; to: BoxPublicKey }
  /** A person's own sign-in to a provider (node/actions/model_signin.ts): starts it anew (answers `loginUrl`; an older node
   * answered `signedIn` when one was held already), or with `code` finishes it. Answers `model_signin`. */
  | { op: "model_signin"; provider: string; personId: PersonId; code?: string }
  /** Sign in with Claude (node/actions/claude_signin.ts): starts `claude setup-token` for the person (answers
   * `loginUrl`), or with `code` finishes it and keeps the token it prints as their subscription (answers its
   * `fingerprint`). Answers `claude_signin`. */
  | { op: "claude_signin"; personId: PersonId; code?: string }
  /** That sign-in, sealed by another machine (`set.sealed`), kept; forgotten without `set`. Answers `model_signin_saved`. */
  | { op: "model_signin_secret"; provider: string; personId: PersonId; set?: { sealed: SealedSecret } }
  /** That sign-in sealed to `to`, another machine's box key (hub/claude_accounts/spread.ts). Answers `secret_resealed`. */
  | { op: "model_signin_reseal"; provider: string; personId: PersonId; to: BoxPublicKey }
  /** The person's ChatGPT sign-in held here, its fingerprint and when its access ends; with `renew`, renewed first, as
   * only the workspace renews it (hub/model_accounts/renew.ts). Answers `model_signin_renewed`. */
  | { op: "model_signin_renew"; provider: string; personId: PersonId; renew?: true }
  /** A bot's variables and typed MCP keys this node holds, sealed to `to`, a hosted box's key, for its agent there
   * (actions/bot_reseal.ts): all named or none. */
  | ({ op: "bot_secrets_reseal" } & BotSecretsReseal)
  /** `trial`: a sealed key (with its endpoint) tried on its own, kept nowhere, rather than the account the node holds. */
  | { op: "claude_account_test"; account: ClaudeAccount; trial?: ClaudeSecretSet }
  | { op: "onepassword_token"; personId: PersonId; sealed?: SealedSecret }
  | { op: "onepassword_test"; personId: PersonId }
  | { op: "onepassword_cards"; personId: PersonId; projectId?: ProjectId }
  | { op: "vault_adopt"; to: BoxPublicKey }
  | { op: "vault_import_read"; personId: PersonId; refs: OpItemReference[]; to: BoxPublicKey }
  | { op: "vault_import_search"; personId: PersonId; query: string; kinds?: VaultKind[] }
  /** The workspace key's models, or beta access on a Grok sign-in (CAP_GROK_MODELS). */
  | { op: "claude_models"; provider?: AiCompany; grokSignin?: GrokSignin }
  /** One tiny call on `model` (Add a model ID): on the workspace's key for `provider`, else Claude's own login; OpenAI's
   * with `personId` on that person's ChatGPT sign-in held there (CAP_MODEL_TEST_SIGNIN). */
  | { op: "model_test"; provider: AiCompany; model: string; personId?: PersonId }
  | { op: "project_worktrees"; projectId: ProjectId }
  /** The checkout's computer image for `setup` (its repo's): one due starts building, `rebuild` builds it again. */
  | { op: "project_image"; projectId: ProjectId; setup: WorktreeSetup; rebuild?: boolean; base?: string }
  | ({ op: "launch" } & SessionLaunch)
  | {
      op: "send";
      sessionId: ThreadId;
      runId: string;
      text: string;
      mode?: SendMode;
      leadGroup?: string;
      startRetry?: true;
      /** The Claude account this turn runs on, whoever asked for it (CAP_TURN_ACCOUNT): the session's process starts
       * again on it between turns when it runs on another. Absent: the one it runs on. */
      claudeAccount?: ClaudeAccount;
      /** The same on a provider beside Claude (CAP_MODEL_TURN_ACCOUNT): a session on another account starts a new
       * conversation on this one between turns. Absent: the one it runs on. */
      modelAccount?: ModelAccount;
      usageRetry?: true;
      /** With a person's `claudeAccount` or `modelAccount`: the workspace's key is theirs to use here, so a turn at that
       * plan's usage limit goes on on it (SessionLaunch.keyFallback). A session moving to the turn's account takes this
       * with it; absent, the account it moves to has no such leave (CAP_KEY_FALLBACK). */
      keyFallback?: true;
      steer?: SteerTag;
      mcp?: McpSessionConfig;
      skills?: SkillBundle[];
      /** Where the hub's slot board placed the run, for a session whose claude isn't running (SessionLaunch.place). */
      place?: string;
      size?: { cpu: number; memGb: number };
    }
  | { op: "withdraw"; sessionId: ThreadId; runId: string }
  | { op: "interrupt"; sessionId: ThreadId; runId?: string; reason?: string }
  /** The session's start, waiting between tries, tries again now; not_found when none waits. */
  | { op: "start_now"; sessionId: ThreadId }
  | { op: "stop"; sessionId: ThreadId; removeWorktree?: boolean; idle?: boolean; superseded?: boolean }
  | { op: "answer"; sessionId: ThreadId; requestId: string; decision: PermissionDecision; by?: DecidedBy }
  /**
   * `receiptsAfter`, with no `after`: the hub's cursor, when it asks for a snapshot (its first stream since it started).
   * The node sends the steer receipts it stored past it before the snapshot, which carries none: a turn that took a
   * steer while the hub was down is told. An older node ignores it.
   */
  | { op: "subscribe"; after?: number; spansAfter?: number; caughtUp?: boolean; receiptsAfter?: number }
  /**
   * `since`: a follow again after a dropped link, from the hub's copy of the thread: only the messages, items and runs
   * of the window changed at or after it (the node's own times), every running item, the active run and its messages
   * besides. A node before it sends the whole window.
   */
  | { op: "follow"; sessionId: ThreadId; since?: Timestamp }
  | { op: "release"; sessionId: ThreadId }
  | { op: "window"; sessionId: ThreadId; itemId: string; before: number; after: number }
  | { op: "read_item"; sessionId: ThreadId; itemId: string }
  | { op: "read_file"; projectId: ProjectId; path: string }
  | { op: "default_branch"; projectId: ProjectId }
  | { op: "changes"; sessionId: ThreadId; pushed?: boolean; resumeAutoPush?: string }
  | { op: "runner_info" }
  | { op: "list_files"; projectId: ProjectId; query?: string; limit: number }
  | { op: "repo_scan" }
  | { op: "repo_inspect"; path: string }
  /** `token`: the workspace's GitHub App token for a GitHub repo the App reaches, sealed to the node's box key
   * (base64): the clone reads a private repo with it, so a joined machine needs no `gh auth login` of its own.
   * `needsCommit`: a clone with no commit checked out is refused and leaves no folder; a node from before it keeps it. */
  | { op: "repo_clone"; addId: string; url: string; dest: string; token?: string; needsCommit?: boolean }
  | { op: "folder_make"; path: string; gitInit?: boolean; dryRun?: boolean }
  | { op: "gh_repo_list" }
  | { op: "landed_log"; projectId: ProjectId; branch: string; sinceMs: number; stopAt?: string }
  /** The whole diff of commit `sha` from the checkout's git, against its merge base with `from`, or its first parent
   * without one. Fetches a commit the checkout lacks. An error, never a part of it. */
  | { op: "commit_diff"; projectId: ProjectId; sha: string; from?: string; token?: string }
  | { op: "skills_list"; projectId: ProjectId }
  | { op: "put_file"; projectId: ProjectId; relPath: string; dataB64: string }
  | { op: "has_file"; projectId: ProjectId; relPath: string; sha256: string }
  /**
   * A shared port's server (node/share/serve.ts): whether `port` answers for session `thread` (a person's link: none, only checked), and with `start`, when it
   * doesn't, `command` started by fleetd in `cwd` (the session's worktree when absent), kept until `untilMs`. Only
   * nodes listing CAP_PREVIEW_SERVE take it.
   */
  | { op: "preview_serve"; thread?: ThreadId; port: number; start: boolean; command?: string; cwd?: string; untilMs?: number }
  | { op: "read_image"; sessionId: ThreadId; path: string; offset?: number; file?: boolean }
  /** A piece of a file a screen's browser downloaded (node/browser/downloads.ts), by its name in the session's list. */
  | { op: "read_download"; sessionId: BrowserSessionId; name: string; offset?: number }
  /**
   * A lead's Claude session as the workspace keeps a copy of it (shared/session_copy.ts): `offset` and `sha256` are the
   * end and hash of the copy it holds, and the answer goes on from there while the session's masked text still starts
   * with it. Only nodes listing CAP_SESSION_COPY take it; a lead's or the assistant's session only.
   */
  | { op: "session_copy"; sessionId: ThreadId; offset?: number; sha256?: string }
  /**
   * A piece of the workspace's copy of a lead's session, staged on the node for the launch of `sessionId` with
   * `restore`: `offset` 0 starts the staged copy over, any other goes on at the staged copy's end, and a piece the
   * node already holds is nothing to do (a call sent twice). Answers `done`. Only nodes listing CAP_SESSION_RESTORE
   * take it.
   */
  | { op: "session_restore"; sessionId: ThreadId; offset: number; dataB64: string }
  /**
   * A no-repo bot's folder as deterministic POSIX tar bytes (shared/folder_copy.ts): `sha256` matching the folder's
   * current archive returns empty bytes (`more: false`) so unchanged folders skip transfer. Only nodes listing
   * CAP_FOLDER_COPY take it.
   */
  | { op: "folder_copy"; projectId: ProjectId; offset?: number; sha256?: string }
  /**
   * Restores a no-repo bot's folder archive in pieces into `path`: `offset` 0 starts fresh, subsequent pieces append;
   * when `more` is false, verifies `sha256` and extracts safely into `path` (stripping `stripPrefix` when given).
   * Answers `done`. Only nodes listing CAP_FOLDER_RESTORE take it.
   */
  | { op: "folder_restore"; projectId: ProjectId; path: string; offset: number; sha256: string; dataB64: string; more: boolean; stripPrefix?: string }
  /**
   * A bot's repo with its whole Git history as one Git bundle (shared/history_copy.ts), in pieces: every branch, tag,
   * stash and worktree's commit. The first call names no `sha256`: the node packs it, at most `maxBytes`, and answers
   * its first piece, or none when `tips` says the caller has it all. A later one goes on at `offset` of that `sha256`.
   * Only nodes listing CAP_GIT_HISTORY take it.
   */
  | { op: "history_copy"; projectId: ProjectId; maxBytes: number; tips?: string; offset?: number; sha256?: string }
  /**
   * Puts such a bundle back as the `.git` of the folder at `path`, whose files are there already, in pieces as
   * `folder_restore`, or into the repo that folder has. Answers whether its repo has this history: nothing more is to be
   * sent then. A call with no bytes and `more` only asks. Only nodes listing CAP_GIT_HISTORY take it.
   */
  | { op: "history_restore"; projectId: ProjectId; path: string; offset: number; sha256: string; dataB64: string; more: boolean };

export type SessionCallOp = SessionCall["op"];

/** vault.rs `VaultAdoptVar`: one variable a node holds, its value sealed to the hub, in `vault_adopt`'s answer. */
export type VaultAdoptVar = {
  scope: "project" | "order";
  projectId: ProjectId;
  orderId?: WorkstreamId;
  name: EnvVarName;
  secret: boolean;
  sealed: SealedSecret;
  fingerprint: SecretFingerprint;
  bytes: number;
};

/** vault.rs `VaultAdoptSink`: one `env:` or `file:` sink a node holds, its value read from the sink and sealed. */
export type VaultAdoptSink = {
  secretKey: string;
  kind: "env" | "file";
  path: string;
  envName?: EnvVarName;
  sealed: SealedSecret;
  fingerprint: SecretFingerprint;
};

/** vault.rs `VaultImportRead`: one 1Password item read for import; `sealed` opens to `VaultImportedFields`. */
export type VaultImportRead = { ref: OpItemReference; kind: VaultKind; sealed: SealedSecret };

/** The most of an image one `read_image` reply carries, decoded. */
export const IMAGE_PIECE_BYTES = 8 * 1024 * 1024;

/** node_link.rs `HubToNode::SessionCall`'s body. */
export type SessionCallFrame = { id: string; call: SessionCall };

/** How a SessionError's message starts when the node won't resume the session. */
export const RESUME_REFUSED = "the session can't resume: ";
/** What a node's refusal says when the person's own sign-in a session ran on was removed and it may not go on on the
 * workspace's key (`signed_out`): the hub then waits for a sign-in or the key rather than fail the task. */
export const SIGNED_OUT_MARK = "sign-in this agent ran on was removed";
/** What a node's refusal says when work on the workspace's Gemini key starts on a machine that holds none (it was
 * removed, or never came): `signed_out` too, so the hub waits for the key there rather than fail the task. */
export const KEY_GONE_MARK = "holds no team Gemini key";
/** Whether a refused start was refused as signed out (SIGNED_OUT_MARK, KEY_GONE_MARK). */
export const signedOutRefusal = (message: string) => message.includes(SIGNED_OUT_MARK) || message.includes(KEY_GONE_MARK);
/** How a relative `project_upsert`'s refusal starts when the folder is another project's. */
export const FOLDER_TAKEN = "folder taken: ";
/** How a `folder_make`'s refusal starts when the folder holds something. */
export const FOLDER_NOT_EMPTY = "folder not empty: ";

/** Why a move doesn't take a clone with no commit checked out. */
export const NOTHING_PUSHED = "nothing was pushed to its repo's default branch yet";

/** Why a call failed. */
export type SessionErrorCode = "not_found" | "invalid" | "runner_unavailable" | "git" | "internal";

export type SessionError = { code: SessionErrorCode; message: string; fix?: string };

/** claude's answer to a `send_now` interrupt. */
export type SendNow = "stopped" | "delivering" | "nothing_waiting";

export type SendAccepted = {
  runId: string;
  queued: boolean;
  sendNow?: SendNow;
  /** A retry of a known run with different text: the node kept the original. */
  differentText?: true;
};

export type SessionChanges = {
  pushed?: { branch: string; head: string };
  branch?: string;
  worktreePath?: string;
  /** Where its branch began, from a machine that knows it only once the launch is answered. */
  base?: WorktreeBase;
  paths: string[];
};

/** One session's bounded window: what `thread_tail` and `actions_list` read. */
export type ThreadSnapshot = {
  summary: SessionSummary;
  messages: ThreadMessage[];
  items: ThreadItem[];
  runs: RunInfo[];
  truncated: boolean;
  /** The follow's `since`, when the snapshot holds only what changed since then: it goes onto the copy it came from. */
  since?: Timestamp;
};

export type LoginStatus = "logged_in" | "logged_out" | "unknown";

export type RunnerInfo = {
  runner: RunnerKind;
  version?: string;
  supported: string;
  versionOk: boolean;
  login: LoginStatus;
  loginKind?: string;
  conformanceOk?: boolean;
  problem?: string;
  loginLabel?: string;
  proxy?: string;
  proxySource?: string;
  configDir?: string;
  selfUpdate?: boolean;
  accountOverrides?: string[];
  /** The file the machine's own Claude key comes from (`~/.fleetd/claude.env`), when one sets it: a refused key is
   * fixed there, not with `claude auth login`. */
  loginFile?: string;
  /** Claude Code isn't on the machine, and its node installs it at the first Claude session (runner/claude_first.ts),
   * which then runs on the Claude account the workspace sealed to it: nothing holds the machine back. */
  installsOnUse?: boolean;
};

export type BaseErrorKind = "offline" | "auth" | "no_access" | "no_ssh" | "no_default_branch" | "no_remote" | "failed";
export type BaseError = { kind: BaseErrorKind; message: string };

/** Where a writer's worktree branch started. `ref` is Rust's `base_ref`. */
export type WorktreeBase = { ref: string; sha: string; fetchedAt?: Timestamp; error?: BaseError; forkBehind?: number };

/**
 * One model a key's models list names. `chat` when the list itself says it answers a chat turn (Gemini's
 * `supportedGenerationMethods` has `generateContent`; Anthropic's own Models API lists only Messages models), so Add a
 * model ID may add it with no test call; absent when the list doesn't say (OpenAI's, a proxy's, an older node's).
 */
export type ApiModel = { id: string; displayName?: string; chat?: true };

/** One commit on the default branch's own line. */
export type GitCommit = {
  sha: string;
  parents: string[];
  atMs: number;
  authorName: string;
  subject: string;
  changes?: string[];
  tasks?: string[];
  mergedTasks?: string[];
};

/** The default branch's first-parent line, newest first, at most LANDED_LOG_MAX commits. */
export type LandedLog = { read: string; fetchFailed?: string; commits: GitCommit[] };
export const LANDED_LOG_MAX = 5000;
/** The largest diff `commit_diff` answers with: it goes to the hub as one frame. */
export const COMMIT_DIFF_MAX_BYTES = 8 * 1024 * 1024;

export type ScannedRepo = { path: string; remote?: string };
/** `remote`: where git fetches from; `origin`: the same as configured, before git's `insteadOf` rewrites it. `checkedOut`:
 * whether HEAD is a commit; a node from before it says neither of the two. */
export type RepoFacts = { exists: boolean; isGit: boolean; remote?: string; origin?: string; checkedOut?: boolean; defaultBranch?: string; workflowFiles?: string[] };
export type GhRepo = { nameWithOwner: string; url: string; isPrivate?: boolean; description?: string; pushedAt?: string };
export type GhRepos = { owners: string[]; repos: GhRepo[]; problem?: string };

/** What a call answers (sessions.rs `SessionOutput`), tagged by `kind`. */
export type SessionOutput =
  | { kind: "done" }
  | { kind: "folder"; path: string }
  | { kind: "launched"; summary: SessionSummary; base?: WorktreeBase }
  | ({ kind: "sent" } & SendAccepted)
  | ({ kind: "snapshot" } & ThreadSnapshot)
  | { kind: "item"; item: ThreadItem }
  | { kind: "file"; contents?: string }
  | { kind: "default_branch"; branch?: string }
  | ({ kind: "changes" } & SessionChanges)
  | ({ kind: "runner_info" } & RunnerInfo)
  | { kind: "window"; entries: WindowEntry[]; focus?: number }
  | { kind: "withdrawn"; cancelled: boolean }
  | { kind: "has_file"; has: boolean }
  /** `preview_serve`'s answer: whether the port answers now, whether fleetd started it, its log, why it doesn't
   * answer, and the folder a start runs in. */
  | { kind: "preview_serve"; answering: boolean; started?: boolean; log?: string; why?: string; cwd?: string }
  | { kind: "files"; paths: string[]; truncated: boolean }
  | { kind: "repos"; cloneRoot: string; repos: ScannedRepo[]; projectsRoot?: string }
  | ({ kind: "repo_facts" } & RepoFacts)
  | ({ kind: "gh_repos" } & GhRepos)
  | ({ kind: "landed_log" } & LandedLog)
  | { kind: "commit_diff"; diff: string }
  | { kind: "project_env"; secrets: EnvSecretSaved[] }
  | ({ kind: "project_worktrees" } & ProjectWorktrees)
  | { kind: "project_image"; image: ComputerImage }
  | { kind: "mcp_secrets"; secrets: McpSecretSaved[] }
  | ({ kind: "mcp_tested" } & McpTestResult)
  | { kind: "claude_account_saved"; fingerprint?: SecretFingerprint }
  | { kind: "gemini_key_saved"; fingerprint?: SecretFingerprint }
  | { kind: "model_signin"; loginUrl?: string; signedIn?: string; fingerprint?: SecretFingerprint }
  | { kind: "claude_signin"; loginUrl?: string; fingerprint?: SecretFingerprint }
  | { kind: "model_signin_saved"; fingerprint?: SecretFingerprint; signedIn?: string }
  | { kind: "model_signin_renewed"; fingerprint?: SecretFingerprint; expiresAtMs?: number; renewed?: true }
  | { kind: "openai_key_saved"; fingerprint?: SecretFingerprint }
  | { kind: "xai_key_saved"; fingerprint?: SecretFingerprint }
  | ConnectionReply
  | ToolOptionsReply
  | { kind: "claude_account_resealed"; sealed?: SealedSecret }
  | { kind: "secret_resealed"; sealed?: SealedSecret }
  | ({ kind: "bot_secrets_resealed" } & BotSecretsResealed)
  /** `refused`: the endpoint refused the key itself (HTTP 401 or 403), not just failed to answer. */
  | { kind: "claude_account_tested"; ok: boolean; error?: string; refused?: boolean }
  | { kind: "onepassword_saved"; fingerprint?: SecretFingerprint }
  | { kind: "onepassword_tested"; vaults?: string[]; error?: string }
  | { kind: "onepassword_carded"; cards?: OnePasswordCard[]; error?: string }
  | { kind: "vault_adopted"; vars: VaultAdoptVar[]; sinks: VaultAdoptSink[] }
  | { kind: "vault_import_read"; items: VaultImportRead[]; errors: VaultImportError[] }
  | { kind: "vault_import_found"; items: VaultImportCandidate[]; error?: string }
  | { kind: "claude_models"; models: ApiModel[]; grokBeta?: GrokBeta; error?: string }
  | { kind: "model_test"; ok: boolean; error?: string }
  | { kind: "skills"; skills: RepoSkill[] }
  | { kind: "image"; name: string; mime: AttachmentMime; bytes: number; dataB64: string }
  | ({ kind: "session_copy" } & SessionCopy)
  | ({ kind: "folder_copy" } & FolderCopy)
  | ({ kind: "history_copy" } & HistoryCopy)
  | { kind: "history_restore"; hasGit: boolean };

/**
 * `history_copy`'s answer: a piece of the bundle from `offset`, with the whole's `size` and `sha256`. `size` 0: there is
 * nothing to bring (no repo there, or no commit in it). `tips` is the hash of every ref it holds: the caller's own means
 * it has them all, and no bytes come. `left`: what of the repo the bundle can't hold, in words.
 */
export type HistoryCopy = {
  projectId: ProjectId;
  tips: string;
  offset: number;
  size: number;
  sha256: string;
  dataB64: string;
  more: boolean;
  left?: string;
};

/**
 * `session_copy`'s answer: the masked bytes of the session's transcript from `offset` (0 when the copy held is no longer
 * its start: replace it) to `offset` plus the piece's length, `size` the masked text's length now, `sha256` the hash of
 * its first `offset` plus piece bytes, which the next call sends back. `more`: call again from the piece's end. `cwd`:
 * where the session ran, which names claude's folder for it (sessionFileAt).
 */
export type SessionCopy = {
  sessionId: ThreadId;
  projectId: ProjectId;
  cwd: string;
  offset: number;
  size: number;
  sha256: string;
  dataB64: string;
  more: boolean;
};

/**
 * `folder_copy`'s answer: root-relative deterministic POSIX tar bytes of a no-repo bot's folder from `offset`, with
 * whole-archive `size` and `sha256`. When the caller's `sha256` matches, `offset === size`, `dataB64 === ""`, and
 * `more === false`.
 */
export type FolderCopy = {
  projectId: ProjectId;
  offset: number;
  size: number;
  sha256: string;
  dataB64: string;
  more: boolean;
};

/** Node -> hub while a `repo_clone` runs: git's progress for one clone. */
export type CloneProgressFrame = { addId: string; phase: ClonePhase; percent?: number; detail?: string };

/**
 * `window`'s entries. Rust's `WindowEntry` is tagged by `kind`, and `WindowEntry::Item(ThreadItem)` puts that tag
 * beside the item's own `kind` field, so serde writes both: `{"kind":"item",…,"kind":{"type":"command",…}}`.
 * `JSON.parse` keeps the last, so an item entry arrives as a plain ThreadItem whose `kind` is its ItemKind object;
 * a message entry's `kind` is the string "message". Tell them apart with `isWindowItem`.
 */
export type WindowEntry = ThreadItem | ({ kind: "message" } & ThreadMessage);

/** sessions.rs `SessionResult`, externally tagged. */
export type SessionResult = { ok: SessionOutput } | { err: SessionError };

/** node_link.rs `NodeToHub::SessionReply`'s body: the answer to the call with the same `id`. */
export type SessionReplyFrame = { id: string; result: SessionResult };

/** fleetd's failure taxonomy for a run. */
export type FailureClass =
  | "usage_limit"
  | "rate_limit"
  | "pool_exhausted"
  | "auth"
  | "overloaded"
  /** fleetd failed to save a managed step or forward its model call. */
  | "managed"
  | "network"
  | "invalid_request"
  | "process_exited"
  /** The agent's hosted sandbox didn't come up, so its claude never started. */
  | "sandbox"
  /** The model declined to answer the turn (the API's stop reason `refusal`): the node drops that turn from the
   * session's conversation before its next turn, which the same request would be refused again in. */
  | "refused"
  /** OpenAI's content filter flagged the turn: the task can retry once. */
  | "content_safety"
  /** The person's own sign-in the session ran on is no longer on its machine, and the workspace's key isn't theirs to
   * go on on there (SessionLaunch.keyFallback): it goes on once a sign-in or the key is back. */
  | "signed_out"
  | "other";

// A driver can outlive a host release. Send "overloaded" with this marker so older hosts retry
// instead of treating an unknown class as fatal. Updated hosts recognize it even with a Codex prefix.
export const MANAGED_STEP = "Could not save this step or reach the model.";
export const managedFailure = (message: unknown, klass?: unknown) =>
  klass === "managed" || (typeof message === "string" && message.includes(MANAGED_STEP));

/** What a node retry sends, with `--resume`, so the agent picks the turn back up. */
export const RETRY_MESSAGE = "Continue where you left off.";

export type RunFailure = {
  /** Codex retained this flagged input; a recovery note must not repeat the user's message. */
  keptTurn?: boolean;
  class: FailureClass;
  message: string;
  apiStatus?: number;
  resetAt?: Timestamp;
  retries?: number;
  model?: string;
};

export type RunStatus = "queued" | "starting" | "running" | "waiting" | "completed" | "failed" | "interrupted";

/** `RunStatus::is_active`. */
export const runActive = (s: RunStatus) => s === "queued" || s === "starting" || s === "running" || s === "waiting";

/** Why a run ended; a cause this build doesn't know reads as any other string (Rust's `Unknown`). */
export type RunEnd =
  | "completed"
  | "requested"
  | "superseded"
  | "node_stopping"
  | "node_restarted"
  | "machine_slept"
  | "exited"
  | "limited"
  | "context_full"
  | "failed"
  | "stalled"
  | (string & {});

/** A run's tokens; the cache fields keep the first runner's wire names. */
export type RunUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUsd?: number;
};

export type RunInfo = {
  id: string;
  status: RunStatus;
  /** 1-based position in the session. */
  ordinal: number;
  queuedAt?: Timestamp;
  startedAt?: Timestamp;
  endedAt?: Timestamp;
  failure?: RunFailure;
  usage?: RunUsage;
  /** Earlier queued messages prepended to this run on recovery. Null when their identity was lost. */
  carriedRunIds?: string[] | null;
  joinedTo?: string;
  supersededBy?: string;
  /** The successor stopped this turn rather than steering within it. */
  supersededByStop?: true;
  end?: RunEnd;
  endedBy?: string;
  /** Stopped as the session's turn before its program took it in: still the session's latest turn. */
  stopped?: true;
  /** Number of tool calls made during this run, when reported by the runner. */
  toolCalls?: number;
};

export type SessionStatus = "idle" | "running" | "waiting" | "failed" | "interrupted";

export type PendingPermission = { requestId: string; toolName: string; summary: string; input?: unknown };

/** The most a PendingPermission's input carries, in bytes of JSON. */
export const PENDING_INPUT_MAX = 64 * 1024;

/** Where a lost worktree came back from; one this build doesn't know reads as any other string. */
export type WorktreeSource = "local" | "remote" | "base" | (string & {});

/** One session's row on the machine stream: what the hub's shell mapper turns into a ThreadSummary. */
/** What a lead's start changed of the MCP servers it left out (node/mcp_reach.ts `startChange`): the ones newly down,
 * and the ones back. */
export type McpStartChange = { down: string[]; back: string[] };

export type SessionSummary = {
  sessionId: ThreadId;
  projectId: ProjectId;
  title: string;
  status: SessionStatus;
  model: string;
  effort: Effort;
  modelRefused?: string;
  /** The lead's model after runner initialization, not the model requested at launch. */
  leadModel?: string;
  /** The session moved from a person's own plan to the workspace's key when the plan hit its usage limit
   * (SessionLaunch.keyFallback): the provider (`claude`, `google`, `openai`), whose plan it was, and when. It runs on
   * the key from then on. */
  keyFallback?: KeyFallback;
  usageAccount?: string;
  runtimeMode: RuntimeMode;
  latestRun?: RunInfo;
  activeRunId?: string;
  /** The active run's own status when `activeRunId` differs from `latestRun.id` (e.g. another run is queued behind it). */
  activeRunStatus?: RunStatus;
  /** Inputs delivered into the current turn, including same-turn steers but excluding anything still queued. */
  turnRunIds?: string[];
  /** Includes recovered inputs and provider continuations, even when only one run is still active. */
  turnInputsComplete?: true;
  pendingPermission?: PendingPermission;
  /** The last assistant text, cut to its last 2000 characters, the first of them "…" when cut. */
  latestAssistantTail?: string;
  branch?: string;
  worktreePath?: string;
  recreatedFrom?: WorktreeSource;
  recreatedAt?: Timestamp;
  /** A lead's: the MCP servers its latest start left out because they didn't answer (node/mcp_reach.ts), none
   * included; what changed from the start before it (`mcpChange`), which its chat says in a line of fleetd's own; and
   * when. Absent: not looked at. */
  mcpSkipped?: string[];
  mcpChange?: McpStartChange;
  mcpSkippedAt?: Timestamp;
  /** What its latest start left out of the flags and variables an admin gave its coding tool, nothing included. Absent:
   * that tool has none. */
  toolOptions?: ToolOptionsStart;
  /** Until when a Monitor the agent armed may still wake the session: the latest of their deadlines; absent with none. */
  watchingUntil?: Timestamp;
  /** What those Monitors watch: each one's description (`a Monitor` for one with none); absent with none. */
  watching?: string[];
  /** Until when a command the agent runs in the background may still wake it with its exit: the latest of the
   * deadlines of those still running or whose exit the agent hasn't been told yet; absent with none (a node that lists
   * CAP_BACKGROUND_UNTIL says so). */
  backgroundUntil?: Timestamp;
  /** Its computer is off with no start under way (a hosted session): the next run starts it first. Absent: awake. */
  asleep?: true;
  createdAt: Timestamp;
  updatedAt: Timestamp;
};

export type ProjectInfo = { projectId: ProjectId; title: string; workspaceRoot: string; updatedAt: Timestamp };

/** The machine stream (sessions.rs `MachineEvent`), tagged by `type`. */
export type MachineEvent =
  /** Everything current: replaces the hub's view of this machine. */
  | { type: "snapshot"; projects: ProjectInfo[]; sessions: SessionSummary[] }
  | ({ type: "project_upserted" } & ProjectInfo)
  | { type: "project_removed"; projectId: ProjectId }
  | ({ type: "session_updated" } & SessionSummary)
  | ({ type: "runner_info" } & RunnerInfo)
  | ({ type: "steer" } & SteerReceipt)
  /** A checkout's computer image changed: a build started, ended or failed. */
  | { type: "image"; projectId: ProjectId; image: ComputerImage }
  /** A hosted box's work didn't come back to the machine (node/place/hosted.ts): after a turn (`not_back`, tried
   * again after the next), as the box ended (`kept`: the box is kept and tried again until `untilMs`), or for good
   * (`given_up`: the box was deleted without it). `text` is the lead's line, after the task's id. Only a runner of
   * fleetd's cloud runs hosted boxes, and the cloud routes it; a self-hosted hub never gets one. */
  | { type: "box_work"; sessionId: string; state: "not_back" | "kept" | "given_up"; text: string; untilMs?: number }
  /** Everything before it on this subscription is out. */
  | { type: "caught_up" };

export type MachineEventFrame = { seq: number; at: Timestamp; event: MachineEvent };

export type MessageRole = "user" | "assistant";

export type ThreadMessage = { id: string; runId?: string; role: MessageRole; text: string; createdAt: Timestamp };

export type ItemStatus = "running" | "completed" | "failed" | "cancelled";

/** What a tool call does, in fleetd's words, tagged by `type`. */
export type ToolClass =
  | { type: "read"; path?: string }
  | { type: "search"; pattern?: string }
  | { type: "web"; url?: string; query?: string }
  | { type: "plan" }
  | { type: "mcp"; server: string; tool: string };

/** What a run did, one tool call or event per item, tagged by `type`. */
export type ItemKind =
  /** `background`: the command is still running. `waitForExit`: the host is keeping a wake for it like a Monitor. */
  | { type: "command"; command: string; timeoutMs?: number; output?: string; outputOmitted?: boolean; exitCode?: number; background?: boolean; waitForExit?: true }
  | { type: "file_change"; toolName: string; path: string }
  | { type: "tool"; toolName: string; input: unknown; output?: string; outputOmitted?: boolean; class?: ToolClass }
  | { type: "permission"; requestId: string; toolName: string; summary: string; decision?: PermissionDecision }
  | { type: "compaction"; trigger: string; preTokens?: number; postTokens?: number }
  | { type: "api_retry"; attempt: number; maxRetries: number; errorStatus?: number; error: string; retryDelayMs?: number }
  /** `retryAt`: when the retry goes, unless a message to the session sends it sooner; absent from older nodes. */
  | { type: "node_retry"; attempt: number; of: number; delayMs: number; retryAt?: Timestamp; reason: RunFailure }
  /**
   * A hosted session's start while its computer comes up, in plain words (node/place/hosted_steps.ts), and what the apps
   * draw it from: its step, when the whole start began, and a failed try's plain reason and when it goes again.
   * `usualMs`: how long such a start usually takes, only as measured from ones that went through.
   */
  | { type: "starting"; text: string; step?: StartStep; startedAt?: Timestamp; usualMs?: number; failed?: StartFailed }
  | { type: "error"; failure: RunFailure };

export type ThreadItem = {
  /** The tool_use id, or a node-minted id for non-tool items. */
  id: string;
  runId?: string;
  status: ItemStatus;
  title: string;
  startedAt: Timestamp;
  completedAt?: Timestamp;
  updatedAt: Timestamp;
  kind: ItemKind;
};

/** One followed session's stream (sessions.rs `ThreadEvent`), tagged by `type`. */
export type ThreadEvent =
  | ({ type: "snapshot" } & ThreadSnapshot)
  | ({ type: "message" } & ThreadMessage)
  | ({ type: "item" } & ThreadItem)
  | ({ type: "run" } & RunInfo)
  /** Live assistant text, coalesced; not stored, not replayed. */
  | { type: "delta"; messageId: string; runId?: string; append: string }
  /** The active run's usage so far, cumulative; not stored, not replayed. */
  | { type: "usage"; runId: string; usage: RunUsage };

export type ThreadEventFrame = { sessionId: ThreadId; at: Timestamp; event: ThreadEvent };
