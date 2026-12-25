// The node link's frames, which the contracts don't render to TypeScript:
// typed here as far as the node's modules read and write them. One JSON object per WebSocket message, tagged by `t`.
import type { HubToNodeTag, NodeToHubTag } from "../shared/wire_tags.ts";
import * as link from "../shared/node_link.ts";
import type { HubFrame } from "../shared/node_link.ts";
export type { HubToNodeTag, NodeToHubTag };
export type {
  CmdCheck,
  CmdResult,
  GatedResult,
  GatedResume,
  Heartbeat,
  HubFrame,
  NodeAction,
  NodeActionKind,
  NodeActionResult,
  NodeBusy,
  NodeFrame,
  SecretResult,
} from "../shared/node_link.ts";
export { CLOSE, DELETED, HEARTBEAT_INTERVAL_SECS, HEARTBEAT_TIMEOUT_SECS, NOT_ENROLLED, protocolBehind, REMOVED } from "../shared/node_link.ts";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Obj = Record<string, unknown>;

/** The capabilities a node lists beyond the base set (src/shared/node_link.ts's CAP_*), by their Rust names. */
export const CAP = {
  SECRET_SINK_CHECK: link.CAP_SECRET_SINK_CHECK,
  USAGE_TAGS: link.CAP_USAGE_TAGS,
  REPOS: link.CAP_REPOS, DETACHED: link.CAP_DETACHED, LANDED_LOG: link.CAP_LANDED_LOG, COMMIT_DIFF: link.CAP_COMMIT_DIFF, PROJECT_SETTINGS: link.CAP_PROJECT_SETTINGS,
  PROJECT_ENV_COPY: link.CAP_PROJECT_ENV_COPY, MCP_SERVERS: link.CAP_MCP_SERVERS, SKILLS: link.CAP_SKILLS, HAS_FILE: link.CAP_HAS_FILE,
  ORDER_ENV: link.CAP_ORDER_ENV, WORKTREE_SETUP: link.CAP_WORKTREE_SETUP, COMPUTER_IMAGE: link.CAP_COMPUTER_IMAGE, ALLOWED_ONLY: link.CAP_ALLOWED_ONLY, ISOLATED: link.CAP_ISOLATED,
  BROWSER: link.CAP_BROWSER, SESSION_HOST: link.CAP_SESSION_HOST, SELF_UPDATE: link.CAP_SELF_UPDATE, CLAUDE_INSTALL: link.CAP_CLAUDE_INSTALL,
  CLAUDE_LOGIN: link.CAP_CLAUDE_LOGIN, ANTIGRAVITY_LOGIN: link.CAP_ANTIGRAVITY_LOGIN, UPDATE_FETCH: link.CAP_UPDATE_FETCH, UPDATE_HOLD: link.CAP_UPDATE_HOLD, UPDATE_BUILD: link.CAP_UPDATE_BUILD, ASSISTANT: link.CAP_ASSISTANT,
  FOLDER_MAKE: link.CAP_FOLDER_MAKE, SESSION_END: link.CAP_SESSION_END, SESSION_SEAL: link.CAP_SESSION_SEAL,
  CLAUDE_ACCOUNTS: link.CAP_CLAUDE_ACCOUNTS, CLAUDE_RESEAL: link.CAP_CLAUDE_RESEAL, CLAUDE_KEY_TRIAL: link.CAP_CLAUDE_KEY_TRIAL, CLAUDE_TOKEN_TRIAL: link.CAP_CLAUDE_TOKEN_TRIAL, SECRET_RESEAL: link.CAP_SECRET_RESEAL, BOT_SECRETS_RESEAL: link.CAP_BOT_SECRETS_RESEAL, ONEPASSWORD: link.CAP_ONEPASSWORD,
  ONEPASSWORD_CARDS: link.CAP_ONEPASSWORD_CARDS, CLAUDE_MODELS: link.CAP_CLAUDE_MODELS, PROVIDER_MODELS: link.CAP_PROVIDER_MODELS, MODEL_TEST: link.CAP_MODEL_TEST, MODEL_TEST_SIGNIN: link.CAP_MODEL_TEST_SIGNIN, GEMINI_KEY: link.CAP_GEMINI_KEY, GEMINI_KEY_TEST: link.CAP_GEMINI_KEY_TEST, MODEL_ACCOUNTS: link.CAP_MODEL_ACCOUNTS, MODEL_SIGNIN_RENEW: link.CAP_MODEL_SIGNIN_RENEW, OPENAI_KEY: link.CAP_OPENAI_KEY, OPENAI_KEY_TEST: link.CAP_OPENAI_KEY_TEST, CODEX: link.CAP_CODEX, XAI_KEY: link.CAP_XAI_KEY, XAI_KEY_TEST: link.CAP_XAI_KEY_TEST, CONNECTIONS: link.CAP_CONNECTIONS, TOOL_OPTIONS: link.CAP_TOOL_OPTIONS, OPENCODE: link.CAP_OPENCODE, PROFILE_NAMES: link.CAP_PROFILE_NAMES,
  SYSTEM_PROMPT: link.CAP_SYSTEM_PROMPT, EXACT_REVIEW: link.CAP_EXACT_REVIEW, EXACT_MODEL: link.CAP_EXACT_MODEL, EXACT_LEAD: link.CAP_EXACT_LEAD, LEAD_GROUP: link.CAP_LEAD_GROUP, ROUTINE_JOINS: link.CAP_ROUTINE_JOINS,
  PROJECT_ERASE: link.CAP_PROJECT_ERASE, NO_ASK_FILL: link.CAP_NO_ASK_FILL, PROJECT_SIGNINS: link.CAP_PROJECT_SIGNINS,
  ONE_LEAD_MODE: link.CAP_ONE_LEAD_MODE, LINK_DEFLATE: link.CAP_LINK_DEFLATE, GATED_RESUME: link.CAP_GATED_RESUME, GATED_SEALED: link.CAP_GATED_SEALED, GATED_TASK_RUN: link.CAP_GATED_TASK_RUN, LAUNCH_AHEAD: link.CAP_LAUNCH_AHEAD, CONFIRM_START: link.CAP_CONFIRM_START,
  SESSION_COPY: link.CAP_SESSION_COPY, SESSION_RESTORE: link.CAP_SESSION_RESTORE, FOLDER_COPY: link.CAP_FOLDER_COPY, FOLDER_RESTORE: link.CAP_FOLDER_RESTORE, KEY_FALLBACK: link.CAP_KEY_FALLBACK, CLAUDE_SIGNIN: link.CAP_CLAUDE_SIGNIN, TURN_ACCOUNT: link.CAP_TURN_ACCOUNT, MODEL_TURN_ACCOUNT: link.CAP_MODEL_TURN_ACCOUNT,
  ACCOUNT_SLOTS: link.CAP_ACCOUNT_SLOTS,
  GROK_SIGNIN: link.CAP_GROK_SIGNIN,
  MACHINE_RUN: link.CAP_MACHINE_RUN,
  BUILD_RUST: link.CAP_BUILD_RUST, BUILD_BUN: link.CAP_BUILD_BUN, VAULT: link.CAP_VAULT, REJOIN: link.CAP_REJOIN,
  MCP_TAILNET: link.CAP_MCP_TAILNET, BACKGROUND_UNTIL: link.CAP_BACKGROUND_UNTIL, GIT_IDENTITY: link.CAP_GIT_IDENTITY, GIT_HOSTS: link.CAP_GIT_HOSTS,
  REPO_ACCESS: link.CAP_REPO_ACCESS,
} as const;
export const HUB_CAP = {
  SESSION_ROUTE: link.HUB_CAP_SESSION_ROUTE,
  LINK_DEFLATE: link.HUB_CAP_LINK_DEFLATE,
  LINK_BULK: link.HUB_CAP_LINK_BULK,
  MACHINE_LEAVE: link.HUB_CAP_MACHINE_LEAVE,
  BROWSER_GONE: link.HUB_CAP_BROWSER_GONE,
} as const;

/** `secret_deliver` as the node reads it: its sink is a string (SecretSink). */
export type SecretDeliver = Omit<link.SecretDeliver, "sink"> & { sink: string };
/** `envName`: the order variable holding it, when its `order:` request named one. `sealed`: its value sent with this
 * one run (shared/gated_secret.ts), for a bot's Vault variable that no file here holds. */
export type SecretEnvEntry = { name: string; secretKey: string; envName?: string; sealed?: string };
/** `gated_run` as the node reads it: `secretEnv` names each variable and the secret it is read from; `projectId` and
 * `orderId` are the command's bot and order, whose variables on this node it may read. */
export type GatedRun = Omit<link.GatedRun, "secretEnv"> & { secretEnv?: SecretEnvEntry[]; projectId?: string; orderId?: string };

/** `text` held to `max` UTF-16 units from its start (a message), as the Rust `head_text`. */
export { headUtf16 as headText, tailUtf16 as tailText } from "./util.ts";

