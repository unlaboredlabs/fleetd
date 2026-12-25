// The node link's frames and constants, as crates/fleetd-contracts/src/node_link.rs has them, for both ends: the
// hub's link (src/hub/link) and the node's (src/node). Its types are Rust-only (not rendered to contracts.ts). The
// session frames (session_call, session_reply, machine_event, thread_event, clone_progress) are src/shared/sessions.ts's.
// Fields are camelCase on the wire unless a type says otherwise.
import type { HubToNodeTag, NodeToHubTag } from "./wire_tags.ts";
import type { HubChannel, NodeSandboxTrouble, PhoneCheck, PhoneConnection, SleptSpan, Timestamp } from "./contracts.ts";

/** Any frame, by its tag: the JSON object as it travels. The typed frames below narrow the ones the link reads. */
export type NodeFrame<T extends NodeToHubTag = NodeToHubTag> = { t: T } & Record<string, unknown>;
export type HubFrame<T extends HubToNodeTag = HubToNodeTag> = { t: T } & Record<string, unknown>;

/** WebSocket close codes the hub ends a link with (`node_link::close`). */
export const CLOSE = {
  /** A frame that does not decode, or arrives out of order. */
  BAD_FRAME: 4000,
  /** Bad signature, unknown key, or an invalid, used or expired enroll token. Retrying will not help. */
  UNAUTHORIZED: 4001,
  /** The two sides speak different protocol versions. Retrying will not help. */
  PROTOCOL_MISMATCH: 4002,
  /** A newer link for the same machine took over. */
  REPLACED: 4003,
  /** No frame for 45 s. */
  HEARTBEAT_TIMEOUT: 4008,
  /**
   * WebSocket's "Service Restart": the hub is stopping (an update, a restart) and comes back within a moment, so the
   * node redials every 250 ms for a minute rather than back off.
   */
  RESTART: 1012,
} as const;
/** The longest close reason a WebSocket carries; the hub cuts a longer one short. */
export const REASON_MAX_BYTES = 123;

/** What an UNAUTHORIZED close says, and only says, for a machine the hub removed: its node stops as enrolled. A hub
 * that doesn't know a node for another reason (an import, which leaves keys behind) says it isn't enrolled. */
// Its words stay "hub": a node of any version matches the reason on them, and an older one would miss "workspace".
export const REMOVED = "was removed from this hub";
export const removedReason = (machineId: string) => `${machineId} ${REMOVED}: its node key is revoked`;
/** What an UNAUTHORIZED close says, and only says, for a deleted workspace (fleetd's cloud, once its person deleted it
 * or their account): its node stops as enrolled, so nothing dials an address that is gone (S10). */
export const DELETED = "This workspace was deleted";
/** What an UNAUTHORIZED close says for a node whose key the hub doesn't hold at all: the agents' Mac stops as enrolled
 * on it too, as only a new code joins it again. */
export const NOT_ENROLLED = "is not enrolled";
export const notEnrolledReason = (machineId: string) => `${machineId} ${NOT_ENROLLED}: run fleetd pair --worker ${machineId} on the workspace's machine`;

/** Both directions every 15 s. */
export const HEARTBEAT_INTERVAL_SECS = 15;
/** A link silent this long is offline. */
export const HEARTBEAT_TIMEOUT_SECS = 45;
/**
 * A frame this big (as JSON) may take seconds on a slow link: 2 s at 256 kbit/s. The hub sends a heartbeat with `bulk`
 * (its length) before one, so the node, which hears a frame only once it is whole, gives it the heartbeats' time to
 * arrive instead of taking the wait for a dead link.
 */
export const LINK_BULK_BYTES = 64 * 1024;

// What a node lists in its hello's `capabilities`: calls it understands beyond the protocol's base set.
export const CAP_REPOS = "repos";
export const CAP_DETACHED = "detached_worktree";
export const CAP_LANDED_LOG = "landed_log";
/** The node reads a whole diff between two commits from a checkout's git (`commit_diff`). */
export const CAP_COMMIT_DIFF = "commit_diff";
export const CAP_PROJECT_SETTINGS = "project_settings";
export const CAP_PROJECT_ENV_COPY = "project_env_copy";
export const CAP_MCP_SERVERS = "mcp_servers";
/** The node relays a tailnet MCP server through the hub's Tailscale route when its machine isn't on the tailnet, and
 * takes `node_action` tailnet for it. */
export const CAP_MCP_TAILNET = "mcp_tailnet";
/** The node's session summaries carry `backgroundUntil` (its agent's commands in the background whose exit may still
 * wake it), so one without it has none. */
export const CAP_BACKGROUND_UNTIL = "background_until";
/** The node takes `node_action` git_identity: the commit author the workspace took from its linked GitHub account, for
 * its agents' commits, where its own author was derived (FLEETD_GIT_IDENTITY_DERIVED) or is unset. */
export const CAP_GIT_IDENTITY = "git_identity";
/** The node's git signs in to GitCafe and Origin with the order's `FLEETD_GIT_TOKEN` (shared/git_login.ts), offered to
 * that host's address alone, and clones a repo there with a token sent along. A node without it gets no such token:
 * its fleetd is updated first. */
export const CAP_GIT_HOSTS = "git_hosts";
export const CAP_SKILLS = "skills";
export const CAP_HAS_FILE = "has_file";
export const CAP_ORDER_ENV = "order_env";
/** The node keeps an order's read tokens apart from its writer's and takes `SessionLaunch.repoAccess`
 * (./repo_access.ts). One without it holds one token an order, which every session of the order reads. */
export const CAP_REPO_ACCESS = "repo_access";
export const CAP_SECRET_SINK_CHECK = "secret_sink_check";
export const CAP_WORKTREE_SETUP = "worktree_setup";
/** The node builds its bots' computer images, and answers `project_image`. */
export const CAP_COMPUTER_IMAGE = "computer_image";
export const CAP_ALLOWED_ONLY = "allowed_only";
export const CAP_ISOLATED = "isolated";
export const CAP_BROWSER = "browser";
/** The node answers `browser_rtc` offers: a screen's frames and input peer to peer (src/node/rtc). */
export const CAP_BROWSER_RTC = "browser_rtc";
export const CAP_SESSION_ANDROID = "session_android";
export const CAP_SESSION_IOS = "session_ios";
export const CAP_SESSION_DESKTOP = "session_linux_desktop";
export const CAP_SELF_UPDATE = "self_update";
export const CAP_CLAUDE_INSTALL = "claude_install";
export const CAP_CLAUDE_LOGIN = "claude_login";
/** `antigravity_login`: the node signs Antigravity in from the app (`agy acp --login`), and says whether it is; then
 * `antigravity_status` says whether it is and starts nothing (an older node answers that it doesn't know it). */
export const CAP_ANTIGRAVITY_LOGIN = "antigravity_login";
export const CAP_UPDATE_FETCH = "update_fetch";
export const CAP_UPDATE_HOLD = "update_hold";
/** The node takes a build the hub names by its number and checksums (`NodeUpdate.build`), not only the newest (D701). */
export const CAP_UPDATE_BUILD = "update_build";
export const CAP_SESSION_HOST = "session_host";
export const CAP_ASSISTANT = "assistant";
/** `node_action` `rejoin`: the node moves to another hub with a code from it (Move to the cloud). */
export const CAP_REJOIN = "rejoin";
export const CAP_FOLDER_MAKE = "folder_make";
export const CAP_SESSION_END = "session_end";
export const CAP_SESSION_SEAL = "session_seal";
export const CAP_CLAUDE_ACCOUNTS = "claude_accounts";
/** `claude_account_reseal`: the node seals a Claude account it holds to another machine's box key (the hub's runner). */
export const CAP_CLAUDE_RESEAL = "claude_reseal";
/** `claude_account_test` with `trial`: the node tries a sealed key it doesn't keep, so the workspace refuses a key Claude
 * refuses before saving it. */
export const CAP_CLAUDE_KEY_TRIAL = "claude_key_trial";
/** `claude_account_test` with `trial` on a person's subscription: the node tries a sealed token it doesn't keep, so the
 * workspace refuses a token Claude refuses before saving it. */
export const CAP_CLAUDE_TOKEN_TRIAL = "claude_token_trial";
/** `gemini_key_reseal` and `onepassword_token_reseal`: the same for the team's Gemini key and a person's 1Password token. */
export const CAP_SECRET_RESEAL = "secret_reseal";
/** `bot_secrets_reseal`: the node seals a bot's variables and typed MCP keys it holds (sealed to its own key) to a
 * hosted box's key, for that bot's agent running on fleetd's computers. */
export const CAP_BOT_SECRETS_RESEAL = "bot_secrets_reseal";
export const CAP_ONEPASSWORD = "onepassword";
export const CAP_ONEPASSWORD_CARDS = "onepassword_cards";
/** `vault_adopt`, `vault_import_read`, `vault_import_search`, and fills from the vault (node_link.rs CAP_VAULT). */
export const CAP_VAULT = "vault";
/** Fills from `vault_fill` and a purchase claim's `sealedCard` (node_link.rs CAP_VAULT_FILL). */
export const CAP_VAULT_FILL = "vault_fill";
export const CAP_CLAUDE_MODELS = "claude_models";
/** `claude_models` with `provider` ("google" | "openai"): the node lists what the workspace's Gemini or OpenAI key's endpoint serves. */
export const CAP_PROVIDER_MODELS = "provider_models";
/** `model_test`: one tiny call on a model ID (Add a model ID), on the workspace's key for its company or Claude's own login. */
export const CAP_MODEL_TEST = "model_test";
/** `model_test` with `personId` for OpenAI: the call goes on that person's ChatGPT sign-in held on the node. */
export const CAP_MODEL_TEST_SIGNIN = "model_test_signin";
/** `gemini_key`: the node keeps the team's Gemini API key, which its agents on Google run on without a bot's own. */
export const CAP_GEMINI_KEY = "gemini_key";
/** `gemini_key_test`: the node asks Google whether the team's Gemini key it holds works (one model list, no model run). */
export const CAP_GEMINI_KEY_TEST = "gemini_key_test";
/** `model_signin`, `model_signin_secret`, `model_signin_reseal` and a launch's `modelAccount`: the node keeps each person's
 * own sign-in to a provider beside Claude (Google's, for Antigravity) and runs their agents on it. */
export const CAP_MODEL_ACCOUNTS = "model_accounts";
/** The node renews a person's ChatGPT sign-in when the workspace asks (`model_signin_renew`) and never trades a newer
 * copy for an older one: only such nodes are brought the sign-in, so it can be on every machine. */
export const CAP_MODEL_SIGNIN_RENEW = "model_signin_renew";
/** `openai_key`: the node keeps the workspace's OpenAI API key, which its agents on OpenAI run on without a bot's own. */
export const CAP_OPENAI_KEY = "openai_key";
/** `openai_key_test`: the node asks the key's endpoint whether the workspace's OpenAI key it holds works (one model list). */
export const CAP_OPENAI_KEY_TEST = "openai_key_test";
export const CAP_XAI_KEY = "xai_key";
export const CAP_GROK_SIGNIN = "grok_signin";
export const CAP_XAI_KEY_TEST = "xai_key_test";
/** `connection_key`, `connection_key_reseal`, `connection_probe`: the node keeps added endpoints' keys and tests them. */
export const CAP_CONNECTIONS = "connections";
/** `tool_options`, `tool_variable`, `tool_variable_reseal`, `tool_try`: the node starts each coding tool with the flags and
 * variables an admin gave it. */
export const CAP_TOOL_OPTIONS = "tool_options";
/** The node runs a launch with `connection` on OpenCode, its calls kept to `connection.reach`. */
export const CAP_OPENCODE = "opencode";
/** OpenAI sessions run on the pinned Codex app-server. */
export const CAP_CODEX = "codex";
export const CAP_USAGE_TAGS = "usage_tags";
/** Assigned review sessions refuse an unavailable model or effort rather than substituting another. */
export const CAP_EXACT_REVIEW = "exact_review";
export const CAP_EXACT_MODEL = "exact_model";
/** Lead and assistant sessions fail rather than substituting a different model. */
export const CAP_EXACT_LEAD = "exact_lead";
export const CAP_LEAD_GROUP = "lead_group";
/** A lead's background sends say whose work they are (./lead_groups.ts), so a person's message joins their turn. */
export const CAP_ROUTINE_JOINS = "routine_joins";
export const CAP_PROFILE_NAMES = "profile_names";
export const CAP_SYSTEM_PROMPT = "system_prompt";
export const CAP_PROJECT_ERASE = "project_erase";
export const CAP_NO_ASK_FILL = "no_ask_fill";
export const CAP_PROJECT_SIGNINS = "project_signins";
export const CAP_ONE_LEAD_MODE = "one_lead_mode";
export const CAP_MAC_TOOL = "mac_tool";
export const CAP_AGENTS_MAC = "agents_mac";
export const CAP_OWN_MAC = "own_mac";
export const CAP_LINK_DEFLATE = "link_deflate";
export const CAP_GATED_TASK_RUN = "gated_task_run";
export const CAP_MACHINE_RUN = "machine_run";
export const CAP_GATED_RESUME = "gated_resume";
/** Takes a `gated_run` entry's `sealed` value (gated_secret.ts): a Vault variable no file on the node holds. */
export const CAP_GATED_SEALED = "gated_sealed";
/** Takes `SessionLaunch.ahead`: claude starts with no run, and the launch's prompt goes in with the first send. */
export const CAP_LAUNCH_AHEAD = "launch_ahead";
/** Takes `SessionLaunch.confirmStart`: a launch ahead answers only once its session's process runs, else is refused. A
 * hub switches no lead on a machine whose node doesn't list it. */
export const CAP_CONFIRM_START = "confirm_start";
/** Answers `session_copy`: a lead's Claude session, masked, in pieces, for the workspace to keep a copy of
 * (shared/session_copy.ts). A workspace moves no lead off a machine whose node doesn't list it. */
export const CAP_SESSION_COPY = "session_copy";
/** Takes `session_restore` and `SessionLaunch.restore`: a lead started from the workspace's copy of its session resumes
 * it mid-conversation. A workspace moves no lead onto a machine whose node doesn't list it. */
export const CAP_SESSION_RESTORE = "session_restore";
/** Answers `folder_copy`: a no-repo bot's folder packed as deterministic tar bytes in pieces (shared/folder_copy.ts). */
export const CAP_FOLDER_COPY = "folder_copy";
/** Takes `folder_restore`: restores a no-repo bot's folder tar archive into a target folder on the node. */
export const CAP_FOLDER_RESTORE = "folder_restore";
/** Takes `SessionLaunch.keyFallback`: a turn on a person's own plan that hits the plan's usage limit goes on on the
 * workspace's key, in the same session, and the session's summary says so (`SessionSummary.keyFallback`). */
export const CAP_KEY_FALLBACK = "key_fallback";
/** Takes `claude_signin`: Sign in with Claude, `claude setup-token` run on the machine for a person, its token kept as
 * their subscription. */
export const CAP_CLAUDE_SIGNIN = "claude_signin";
export const CAP_ACCOUNT_SLOTS = "claude_account_slots";
/** Takes `send.claudeAccount`: the turn runs on that Claude account (whoever asked for it), the session's process
 * started again on it between turns when it ran on another. */
export const CAP_TURN_ACCOUNT = "claude_turn_account";
/** The node takes each send's account on a provider beside Claude (`send.modelAccount`): a session on another one
 * starts a new conversation on it between turns, opened with a note and the brief. */
export const CAP_MODEL_TURN_ACCOUNT = "model_turn_account";
/** The node runs the Rust build of its `nodeVersion`, or the Bun one, and takes `NodeUpdate.flavour`. A node listing
 * neither is older and says nothing of its flavour. */
export const CAP_BUILD_RUST = "build_rust";
export const CAP_BUILD_BUN = "build_bun";

/** What the hub lists in its welcome. */
export const HUB_CAP_SESSION_ROUTE = "session_route";
export const HUB_CAP_LINK_DEFLATE = "link_deflate";
/** The hub sends a heartbeat with `bulk` before each frame of LINK_BULK_BYTES or more: the node may give a quiet link up
 * at QUIET_DEAD (12 s). A hub or cloud that doesn't list it gets the heartbeats' bound (30 s), so a big frame it sends
 * unannounced over a slow link never reads as a dead link. */
export const HUB_CAP_LINK_BULK = "link_bulk";
/** The hub takes a `leave` frame from the agents' Mac: it removes that machine, as Stop being the agents' Mac asks. */
export const HUB_CAP_MACHINE_LEAVE = "machine_leave";
/** The hub takes a `browser_gone` frame: a node says a screen the hub sent a frame for is no longer there. */
export const HUB_CAP_BROWSER_GONE = "browser_gone";
export const HUB_CAP_TASK_PLACEMENT = "task_placement";
export const HUB_CAP_TASK_SIZE = "task_size";

/** A node's first frame (`NodeHello`). */
export type NodeHello = {
  machineId: string;
  name: string;
  tags?: string[];
  nodeVersion: string;
  protocol: number;
  /** ed25519 public key, base64. */
  pubKey: string;
  /** Signature over the hub's challenge nonce (its UTF-8 bytes), base64. */
  sig: string;
  enrollToken?: string;
  boxPubKey?: string;
  capabilities?: string[];
  machineFingerprint?: string;
};

/** The hub's first frame: the node signs `nonce`. */
export type HubChallenge = { nonce: string };

/** `machineId`: the id the hub links the node as, which a code minted for no machine settles (a hub before it sends
 * none). */
/** A model company whose agent program a machine runs: Claude Code, Google's Antigravity, OpenAI's Codex. */
export type ModelCompany = "claude" | "google" | "openai" | "xai" | (string & {});
/** What a machine joining the workspace sets up (hub/link/join_uses.ts): the agent program of each company the
 * workspace connected, and gh when a bot's repo is on GitHub. A hub from before it sends none: the join sets up Claude
 * Code and gh, as it always did. */
export type JoinUses = {
  models: ModelCompany[];
  gh: boolean;
  /** Claude runs on each machine's own `claude` login: the workspace holds no Claude key or subscription to seal to it. */
  claudeLogin?: boolean;
};
/** What a joining machine set up before the welcome said, and still does with a hub that says nothing: Claude Code,
 * its login, and gh. */
export const JOIN_USES_ALL: JoinUses = { models: ["claude"], gh: true, claudeLogin: true };
/** Where `node join --enroll-only` keeps the welcome's JoinUses in its node home, for the fleetd init --join that ran it. */
export const JOIN_USES_FILE = "join-uses.json";

/** The welcome's `uses`, when it reads as JoinUses. */
export function joinUsesOf(v: unknown): JoinUses | undefined {
  if (v === null || typeof v !== "object") return undefined;
  const { models, gh, claudeLogin } = v as { models?: unknown; gh?: unknown; claudeLogin?: unknown };
  if (!Array.isArray(models) || !models.every((m) => typeof m === "string") || typeof gh !== "boolean") return undefined;
  return { models: models as string[], gh, ...(claudeLogin === true ? { claudeLogin } : {}) };
}
export type HubWelcome = {
  hubId: string;
  protocol: number;
  nonce?: string;
  capabilities?: string[];
  machineId?: string;
  /** In the welcome of a link that carried an enroll code: what the joining machine sets up. */
  uses?: JoinUses;
  /** True when anyone in the workspace has a personal computer, switched on or off again, so leads see `personal_computer`. */
  personalComputers?: boolean;
};

/** Both directions every 15 s; `load`, `steps` and `busy` are node -> hub only, `bulk` hub -> node only, right before
 * a frame of that many bytes (LINK_BULK_BYTES). */
export type Heartbeat = { at: Timestamp; load?: NodeLoad; steps?: unknown[]; busy?: NodeBusy; bulk?: number };

/** What keeps a machine busy, as its node counts it at each heartbeat. */
export type NodeBusy = { threads: number; screens: number; uploads: number; hosted: number };

/** How long an ended recording that hasn't reached the hub keeps its machine busy. */
export const UPLOAD_BUSY_SECS = 30 * 60;

/** Space on the volume holding a node's worktrees and build cache. */
type DiskSpace = { freeBytes: number; totalBytes: number; minFreeBytes: number; volume?: "worktrees" | "home" };
/** `undeletable`: folders the node is done with, holding another user's files, so only a person can delete them. */
export type NodeDisk = DiskSpace & { other?: DiskSpace; undeletable?: string[] };

/** What the hub leaves a new agent on disk, above the machine's floor. */
export const DISK_PER_AGENT = 5_000_000_000;
/** The free space a machine that ran under its floor takes new agents at again: 10% clear of it, so a reading at the
 * edge doesn't flap. */
export const resumeBytes = (disk: Pick<DiskSpace, "minFreeBytes">): number => disk.minFreeBytes + Math.ceil(disk.minFreeBytes * 0.1);

/**
 * The machine's IPv4, as its node reads its network interfaces: only those of its own hardware count, not loopback,
 * tunnels (Tailscale), bridges or containers' veths.
 */
export type NodeNetwork = {
  /** One of them holds a routable IPv4 address: not 169.254.x link-local, what's left when DHCP times out. */
  ipv4: boolean;
  /** While `ipv4` is false, the interface to bring back: the one holding a link-local address, else the first. */
  iface?: string;
};

/** One claude.ai usage window, as claude's `rate_limit_event` last reported it. */
export type LoginLimit = {
  account?: string;
  limitType: string;
  utilization?: number;
  resetsAt?: Timestamp;
  status: string;
  observedAt?: Timestamp;
};

/** One session host's check (`machine_roles::HostCheck`). */
export type HostCheck = { host: string; ready: boolean; off?: string } & Record<string, unknown>;

/** A health report of one kind of screen (`AndroidHealth`, `IosHealth`, `DesktopHealth`). */
export type ScreenHealth = { state: string; message: string; fix?: string; backend?: string };

/** The agents' Mac's setup checks. */
export type MacHealth = {
  user: string;
  checks: { id: string; state: "ok" | "warn" | "fail" | "unknown"; message: string; fix?: string; command?: string }[];
};

/** A hosted provider in trouble on a node (shared/contracts.ts NodeSandboxTrouble), its kind narrowed. */
export type SandboxTrouble = Omit<NodeSandboxTrouble, "what"> & { what: "start" | "keep_alive" };

/** What a machine reports about itself with each heartbeat. */
export type NodeLoad = {
  cpus: number;
  load1: number;
  memUsedPct?: number;
  memTotalBytes?: number;
  memPerAgentBytes?: number;
  diskPerAgentBytes?: number;
  /** The hosted providers whose boxes the node can make (it holds their keys): the slot board may place agents there
   * once its own slots are full, each up to the team's limit (hub/slots/board.ts). Absent for none. */
  sandboxes?: string[];
  /** What is wrong with a connected provider now, one each at most: the hub shows it on the provider's row and in
   * queued agents' reasons. Absent while all is well. */
  sandboxTrouble?: SandboxTrouble[];
  /** Where each of the node's live sessions runs (thread id → "local" or a hosted provider): a hosted box from its
   * making until it is destroyed, a claude on the machine while it lives. The slot board counts a box against its
   * provider by it, held or idle. Absent for none. */
  places?: Record<string, string>;
  limits?: LoginLimit[];
  disk?: NodeDisk;
  /** Absent off Linux, on a machine with no network hardware of its own (a container), and from older nodes. */
  network?: NodeNetwork;
  hosts?: HostCheck[];
  android?: ScreenHealth;
  ios?: ScreenHealth;
  desktop?: ScreenHealth;
  /** No node of this fleetd sends it (agents run on their machine, W760): fleetd cloud reads it until its pin move.
   * Where the machine's agents ran: in a VM of their own each, or as plain processes and why. */
  sandbox?: { kind: "microvm"; why?: string; fix?: string; accountsOnly?: true } | { kind: "process"; why: string; fix?: string; expected?: true; detail?: string };
  mac?: MacHealth;
  /** A Mac whose real iPhone agents may borrow (its machine page's switch is on): what it sees of it, and who has it. */
  phone?: PhoneReport;
};

/** Who holds a Mac's real iPhone or waits for it, as the Mac names them: an agent as it names its folder (its task, else
 * its session) with its project, or a person (`person`, their name) by the key the hub gave them. */
export type PhoneParty = { agent: string; projectId?: string; machineId?: string; person?: string };

/** A Mac's real iPhone, with each heartbeat while its switch is on (node/device/ios/phone.ts `report`). */
export type PhoneReport = {
  phone?: { name: string; udid: string; model?: string; os?: string };
  connection: PhoneConnection;
  locked?: boolean;
  lastSeen?: string;
  /** Why it can't be lent now; absent while it can. */
  problem?: string;
  checks: PhoneCheck[];
  holder?: PhoneParty & { since: string; app?: string; sessionId?: string; paused?: boolean };
  line: PhoneParty[];
};

/** Hub -> node: run a `cmd` check. argv only, never through a shell. `token`: the workspace's own token for the git
 * host its `git` talks to, sealed to the node's `boxPubKey`; only `git` itself is ever given one. */
export type CmdCheck = { id: string; cwd: string; argv: string[]; timeoutSec: number; token?: string };

/** Node -> hub, one per `cmd_check`. `exitCode` is null when the process didn't exit on its own. */
export type CmdResult = { id: string; exitCode: number | null; outputTail: string; timedOut: boolean };

/** Hub -> node: a secret sealed to this node's `boxPubKey`; the hub never sees the plaintext. */
export type SecretDeliver = {
  id: string;
  sink: unknown;
  sealed: string;
  secretKey: string;
  envName?: string;
  projectId?: string;
  requestId?: string;
  /** A sign-in form's: the workspace reads a `held` answer (SecretResult). Without it the node answers what it could
   * not type in as an `error`, the form left open for the person, as it did before it held anything: a workspace that
   * knows no `held` would read the fingerprint beside it as "filled". */
  hold?: boolean;
};

/** Node -> hub, one per `secret_deliver`: exactly one of `fingerprint` and `error`. `held`, beside a fingerprint and
 * only to a `hold` delivery: a sign-in form's fields, or the last of them, were taken but not typed in, why; the node
 * keeps them, sealed, for the agent's next request_sign_in there (browser/sign_in.ts). */
export type SecretResult = { id: string; fingerprint?: string; error?: string; held?: string };

/** How long a node keeps a sign-in form's fields it could not type in, for its agent's next request_sign_in: a texted
 * code's own life, and time for the agent to be woken and open the page again. */
export const SIGN_IN_HELD_MINUTES = 10;

export type MachineRun = { id: string; command: string; cwd?: string; timeoutSec: number };
export type MachineResult = {
  id: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  error?: string;
};

/** Hub -> node: run an approved request's stored command, confined like a `cmd_check`. */
export type GatedRun = {
  id: string;
  argv: string[];
  cwd: string;
  timeoutSec: number;
  secretEnv?: unknown;
  requestId?: string;
  projectId?: string;
  orderId?: string;
};

/** A separate probe and command tag: a pre-target node must never run this as a plain gated_run. */
export type GatedTaskTarget = { id: string; machineId: string; projectId: string; threadId: string; orderId: string };
export type GatedTaskRun = GatedTaskTarget & CmdCheck & { binding: string; requestId: string };

/** Hub -> node, only to nodes listing CAP_GATED_RESUME: the result of the command it ran for `requestId`. */
export type GatedResume = { id: string; requestId: string; timeoutSec: number };

/** Node -> hub, one per `gated_run` or `gated_resume`. */
export type GatedResult = {
  /** Only a successful gated_task_target probe returns these. */
  cwd?: string;
  binding?: string;
  id: string;
  exitCode: number | null;
  outputTail: string;
  timedOut: boolean;
  error?: string;
  unknown?: string;
};

export type NodeActionKind =
  | "probe"
  | "secret_sink_check"
  | "update"
  | "fetch"
  | "claude"
  | "claude_login"
  | "claude_login_code"
  | "antigravity_login"
  | "antigravity_login_code"
  | "antigravity_status"
  | "hold"
  | "sandbox_check"
  | "sandbox_limits"
  | "github_tokens"
  | "tailnet"
  | "rejoin"
  | "mac_ended"
  | "mac_sims"
  | "mac_phone"
  | "git_identity"
  | "personal_computers";

/** The build a node updates to. With `build` and `sha256`, the build's own release and its checksums (the rollout's
 * pick, D701), which a node from before rollouts ignores, taking the channel's newest. Edge goes out as `nightly`, its name before D203. `flavour` is the hub's own: a node on
 * the other one switches to it; one from before ignores it and installs its own flavour of `version`. */
export type NodeUpdate = { version: string; channel: HubChannel | "nightly"; flavour?: string; build?: string; sha256?: Record<string, string> };

/** Hub -> node: the doctor's probe and the hub's update of its nodes. Its fields are single words. */
export type NodeAction = {
  id: string;
  action: NodeActionKind;
  sink?: string;
  update?: NodeUpdate;
  claude?: string;
  code?: string;
  /** `sandbox_check`: `{"provider","key","domain"?}` sealed to this node's box key (base64), for Settings' Test (hub/sandbox). */
  sandbox?: string;
  /** `sandbox_limits`: the team's connected hosted providers and each one's limit, in the order agents go to them. */
  limits?: { provider: string; max: number }[];
  /** `sandbox_limits`: each connected provider's `{"provider","key","domain"?}` sealed to this node's box key (base64),
   * for the node to make agents' boxes with. Never given to a session. */
  keys?: Record<string, string>;
  /** `github_tokens`, to the hub's runner only: an installation token of the hub's GitHub App for each `owner/name` of
   * its bots' repos, sealed to its box key (base64), for its own clones and fetches (node/repos/github.ts). */
  tokens?: Record<string, string>;
  /** `tailnet`, to the machines that make hosted boxes: the team's Tailscale gateway is on, with its MagicDNS suffix
   * (hub/tailnet), or off (null). Their boxes send tailnet connections and lookups through the hub while it is on. */
  tailnet?: { suffix: string } | null;
  /** `mac_sims`, to a Mac that lends iOS simulators: how many it runs at once, as its screens settings say (null: its
   * own default), when they change and as it links. */
  sims?: number | null;
  /** `mac_sims`, too: whether agents may borrow the iPhone plugged into the Mac (its machine page's switch). An older hub
   * sends none: off. */
  phone?: boolean;
  /** `mac_phone`: what a person does with the Mac's real iPhone (the Phone tab), and who (`key` names them to the Mac,
   * `name` as people read it, `projectId` the project they act from). */
  act?: { act: "use" | "hand_back" | "end"; key: string; name: string; projectId: string };
  /**
   * `hold` only: when the node's sessions carry on through its restart (its answer's `hosted`), hold nothing, and count
   * only the sessions mid-step that aren't hosted (a project's); else hold every one, as without it. An older node ignores
   * it and holds every one, answering no `hosted`.
   */
  unhosted?: boolean;
  /**
   * `rejoin`, to a node that lists CAP_REJOIN: its hub moved to `hub` (Move to the cloud), and `code` enrols this
   * machine there under its id. The node enrols, then links to that hub from its next start; it answers ok once enrolled.
   */
  rejoin?: { hub: string; code: string };
  /** `mac_ended`, to the agents' Mac: tasks that ended (done, failed or cancelled). */
  tasks?: string[];
  ciBuilds?: string[];
  /** The hub excluded tasks still waiting. Older hubs send unchecked lists, which the Mac ignores. */
  waitsChecked?: true;
  /** `mac_ended`: the hub rechecked this single task after the Mac returned `readyTasks`. */
  confirmed?: true;
  /** `git_identity`: the commit author for the node's agents, from the workspace's linked GitHub account
   * (`login <id+login@users.noreply.github.com>`), as it links and when it changes. */
  identity?: { name: string; email: string };
  /** `personal_computers`: whether anyone in this workspace has a personal computer, switched on or off again. */
  enabled?: boolean;
};

/** How long a `hold` lasts unless the hub asks again. */
export const HOLD_LEASE_SECS = 60;

/**
 * Whether systemd starts the user's service manager, which runs the hub and the node, again by itself: linger starts it
 * at boot and keeps it after a logout, and `Restart=always` on `user@<uid>.service` starts it again after it stops.
 */
export type NodeManager = { user: string; uid: number; linger: boolean; restarts: boolean };

/** A node that runs as root, where Claude Code won't run agents; `systemd`: the machine was booted with it. Absent on
 * fleetd's own computers (IS_SANDBOX), for a node that doesn't run as root, and from older nodes. */
export type NodeRoot = { systemd: boolean };

/** `manager`: absent off Linux, from a node that isn't a systemd user service, and from older nodes. */
export type NodeProbe = { gitEmail?: string; gitEmailFrom?: "env" | "git_config"; manager?: NodeManager; root?: NodeRoot };

/** Node -> hub, one per `node_action`. Not camelCase: its sign-in URL is `login_url` on the wire. */
export type NodeActionResult = {
  id: string;
  ok: boolean;
  message: string;
  /** `mac_ended`: quiet folders ready for individual confirmation, not yet removed. */
  readyTasks?: string[];
  probe?: NodeProbe;
  stage?: string;
  login_url?: string;
  /** `antigravity_login`, `antigravity_login_code`, `antigravity_status`: the machine's Antigravity is signed in, on this plan ("Google AI Pro"). */
  signed_in?: string;
  /** `sandbox_check` that failed: why, as SandboxCheck's `reason`. */
  reason?: string;
  /** `hold`: the sessions still mid-step, a tool call of theirs running; with `unhosted` and `hosted`, only those not hosted. */
  steps?: number;
  hosts?: HostCheck[];
  /**
   * `hold` with `unhosted`: the host protocol of the node's session hosts, when each runs in a systemd scope of its own
   * that outlives the node, so its agent carries on through the restart. Absent without scopes (their hosts die with
   * the node), and from an older node.
   */
  hosted?: number;
};

/** Node -> hub: time spans from the node's outbox rows `fromRid..=toRid`, oldest first. */
export type SpansFrame = { fromRid: number; toRid: number; spans: unknown[] };

/** Hub -> node: rows up to `upto` are stored; with `rewind`, send again from `upto`. */
export type SpansAck = { upto: number; rewind?: boolean };

/** Hub -> node: the screen `sessionId` of the ended agent session `threadId` ends too. */
export type SessionEndFrame = { threadId: string; sessionId: string };

/** The frames this file types, by tag; the rest are `NodeFrame`/`HubFrame`. */
export type NodeToHubFrames = {
  hello: NodeHello;
  hb: Heartbeat;
  cmd_result: CmdResult;
  machine_result: MachineResult;
  secret_result: SecretResult;
  gated_result: GatedResult;
  node_action_result: NodeActionResult;
  slept: SleptSpan;
  spans: SpansFrame;
};
export type HubToNodeFrames = {
  challenge: HubChallenge;
  welcome: HubWelcome;
  hb: Heartbeat;
  cmd_check: CmdCheck;
  machine_run: MachineRun;
  secret_deliver: SecretDeliver;
  gated_run: GatedRun;
  gated_task_target: GatedTaskTarget;
  gated_task_run: GatedTaskRun;
  gated_resume: GatedResume;
  node_action: NodeAction;
  spans_ack: SpansAck;
  session_end: SessionEndFrame;
};

/** The reply each request frame expects, by the request's tag. */
export const REPLY_OF = {
  cmd_check: "cmd_result",
  machine_run: "machine_result",
  secret_deliver: "secret_result",
  gated_run: "gated_result",
  gated_task_target: "gated_result",
  gated_task_run: "gated_result",
  gated_resume: "gated_result",
  node_action: "node_action_result",
  session_call: "session_reply",
  session_host: "session_host_result",
  mac_call: "mac_result",
  screen_control: "screen_control_result",
} as const satisfies Partial<Record<HubToNodeTag, NodeToHubTag>>;
export type RequestTag = keyof typeof REPLY_OF;
export type ReplyTag = (typeof REPLY_OF)[RequestTag];
export const REPLY_TAGS: ReadonlySet<string> = new Set(Object.values(REPLY_OF));

/** `crate::protocol_behind`: the close reason for a node on another protocol, its fix in it. */
export function protocolBehind(hub: number, node: number): string {
  return hub < node
    ? "the workspace runs an older fleetd than this machine. Fix: update the workspace (Updates in the app on your main machine, or fleetd update on the workspace's machine)"
    : "this machine runs an older fleetd than the workspace. Fix: update this machine (fleetd update on it)";
}

/** WebSocket close reasons are capped at 123 bytes: a longer one is cut at a character, with "...". */
export function closeReason(reason: string): string {
  const bytes = Buffer.from(reason);
  if (bytes.length <= REASON_MAX_BYTES) return reason;
  let end = REASON_MAX_BYTES - 4;
  // Back up off a UTF-8 continuation byte.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString()}...`;
}
